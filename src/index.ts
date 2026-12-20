// MartLLM provider extension for Pi (@earendil-works/pi-coding-agent).
//
// MartLLM was called UberLLM until November 2026; the name, the package and the
// `UBERLLM_API_KEY` variable keep the old spelling because existing installs
// already set it. The provider ids are `martllm-uber` and
// `martllm-uber-anthropic`: both spellings appear in each id, so `/model`
// search finds the providers under either name. Renamed in 0.4.0 (they were
// `uberllm`/`uberllm-anthropic`); sessions and defaults saved under the old
// ids need their model re-picked once after updating.
//
// Registers MartLLM's live chat catalog as two Pi providers, read from
// `GET https://api.martllm.com/v1/models` (public, no key required):
//
//   martllm-uber            OpenAI-compatible surface    https://api.martllm.com/v1
//   martllm-uber-anthropic  Anthropic-compatible surface https://api.martllm.com
//
// The split is not cosmetic. Anthropic-style prompt caching needs
// `cache_control` markers on the request; Pi emits those itself on the
// anthropic-messages API and does not on the OpenAI-compatible one. Routing
// Claude through /v1/messages keeps caching in Pi's hands instead of trusting
// the aggregator to inject it. MartLLM bills cache reads and writes at its own
// published rates, and src/catalog.ts maps both into the model cost.

import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  buildCatalog,
  discountEstimatePct,
  hasOfficialPrice,
  type MartLLMCatalog,
  type MartLLMModel,
  type ModelPriceGuide,
} from "./catalog";
import {
  parseDiscountArgs,
  parseDiscountConfig,
  resolveMinDiscountPct,
  SETTINGS_KEY,
  withMinDiscountPct,
} from "./discount";
import { DEFAULT_MAX_RETRIES, isBusyMessage, retryDelayMs, retryMessage, shouldRetry } from "./retry";

const API_ROOT = "https://api.martllm.com";
const OPENAI_BASE_URL = `${API_ROOT}/v1`;
const ANTHROPIC_BASE_URL = API_ROOT;
const MODELS_URL = `${API_ROOT}/v1/models`;

/**
 * `UBERLLM_API_KEY` is the name every existing install already set, so it is
 * tried first; `MARTLLM_API_KEY` is the name MartLLM documents today. Pi takes
 * one literal or env expression, not a fallback chain, so the first non-empty
 * value is chosen here.
 */
const KEY_ENV_LEGACY = "UBERLLM_API_KEY";
const KEY_ENV_CURRENT = "MARTLLM_API_KEY";
const OPENAI_PROVIDER_ID = "martllm-uber";
const ANTHROPIC_PROVIDER_ID = "martllm-uber-anthropic";
const MANAGED_PROVIDERS = [OPENAI_PROVIDER_ID, ANTHROPIC_PROVIDER_ID] as const;

const REQUEST_TIMEOUT_MS = 15_000;
const CATALOG_TTL_MS = 60_000;
const MAX_RETRIES = DEFAULT_MAX_RETRIES;

interface FetchedCatalog extends MartLLMCatalog {
  fetchedAt: number;
}

/** Minimal shape of the assistant message fields this extension reads. */
interface AssistantLike {
  role?: string;
  stopReason?: string;
  errorMessage?: string;
}

let cachedCatalog: FetchedCatalog | undefined;

function apiKeyExpression(): string {
  if (process.env[KEY_ENV_CURRENT]?.trim()) return `$${KEY_ENV_CURRENT}`;
  if (process.env[KEY_ENV_LEGACY]?.trim()) return `$${KEY_ENV_LEGACY}`;
  return `$${KEY_ENV_CURRENT}`;
}

async function fetchCatalog(signal: AbortSignal): Promise<FetchedCatalog> {
  const response = await fetch(MODELS_URL, { signal, headers: { accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`MartLLM ${MODELS_URL} answered HTTP ${response.status}`);
  }
  const body = (await response.json()) as { data?: MartLLMModel[] };
  return { ...buildCatalog(body.data ?? []), fetchedAt: Date.now() };
}

/**
 * Shared catalog loader. Both providers reuse one network call within the TTL,
 * so a model-list refresh does not hit the public endpoint twice.
 */
async function loadCatalog(signal: AbortSignal, force = false): Promise<FetchedCatalog> {
  if (!force && cachedCatalog && Date.now() - cachedCatalog.fetchedAt < CATALOG_TTL_MS) {
    return cachedCatalog;
  }

  try {
    cachedCatalog = await fetchCatalog(signal);
    return cachedCatalog;
  } catch (error) {
    // A transient failure must not drop a catalog we already have. Pi aborts
    // a model-catalog refresh after 15 seconds, and one slow provider can take
    // that abort out on the others, so serving the last good catalog keeps this
    // provider usable instead of empty.
    if (cachedCatalog) {
      console.warn(`[uberllm] catalog refresh failed, serving cached catalog: ${String(error)}`);
      return cachedCatalog;
    }
    throw error;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Trace writer, enabled with MARTLLM_DEBUG=1.
 *
 * Guessing at why a failed run is not retried cost several wrong fixes, so the
 * extension can record what Pi actually reports. It writes to MARTLLM_DEBUG_FILE
 * (default: a file in the OS temp directory) and never to stdout, which Pi owns.
 */
function trace(event: string, data?: Record<string, unknown>): void {
  if (process.env.MARTLLM_DEBUG !== "1") return;
  const file =
    process.env.MARTLLM_DEBUG_FILE ??
    `${process.env.TEMP ?? process.env.TMPDIR ?? "/tmp"}/martllm-debug.log`;
  const line = `${new Date().toISOString()} ${event} ${data ? JSON.stringify(data) : ""}
`;
  try {
    appendFileSync(file, line);
  } catch {
    /* diagnostics must never break a request */
  }
}

/**
 * The last assistant message in the preview, which carries the failure.
 *
 * `agent_before_settle` exposes `context.contextMessages`; the failed turn is
 * the last assistant message in it.
 */
function lastAssistant(messages: unknown): AssistantLike | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as AssistantLike | undefined;
    if (message?.role === "assistant") return message;
  }
  return undefined;
}

/**
 * Reads the `martllm` section of the global settings file.
 *
 * Read straight from disk rather than through `pi.getSettings()`: that last one
 * is a snapshot loaded at session start, so a floor written by
 * `/discount-martllm` would not be seen until the next session.
 */
function discountSettingsPath(): string {
  return join(getAgentDir(), "settings.json");
}

function readDiscountConfig() {
  try {
    const raw = readFileSync(discountSettingsPath(), "utf-8").replace(/^\uFEFF/, "");
    const root = JSON.parse(raw) as Record<string, unknown>;
    return parseDiscountConfig(root?.[SETTINGS_KEY]);
  } catch {
    // A missing or unreadable settings file means no floors, never a broken request.
    return parseDiscountConfig(undefined);
  }
}

/**
 * Writes one model's floor into settings.json, or removes it when `pct` is
 * undefined. Refuses to touch a file it cannot read: overwriting a broken
 * settings.json would take every other setting with it.
 */
function saveModelDiscount(modelId: string, pct: number | undefined): void {
  const path = discountSettingsPath();
  let root: Record<string, unknown> = {};
  try {
    root = JSON.parse(readFileSync(path, "utf-8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const current = root[SETTINGS_KEY];
  const section =
    typeof current === "object" && current !== null ? { ...(current as Record<string, unknown>) } : {};
  const currentModels = section.minDiscountPctByModel;
  const byModel =
    typeof currentModels === "object" && currentModels !== null
      ? { ...(currentModels as Record<string, unknown>) }
      : {};

  if (pct === undefined) delete byModel[modelId];
  else byModel[modelId] = pct;
  section.minDiscountPctByModel = byModel;
  root[SETTINGS_KEY] = section;

  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(root, null, 2), "utf-8");
  renameSync(tmp, path);
}

function formatUsd(value: number | undefined): string {
  if (value === undefined) return "?";
  return value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
}

/**
 * Text shown by `/discount-martllm`. The catalog figure is labelled as a
 * guide on purpose: sellers list and delist offers faster than the catalog
 * refreshes, and MartLLM's own refusal messages have been seen quoting a
 * different "best right now" than the catalog. The marketplace decides at
 * request time; this only describes what the extension will ask for.
 */
function discountStatusText(
  modelId: string,
  config: ReturnType<typeof readDiscountConfig>,
  guide: ModelPriceGuide | undefined,
): string {
  const pct = resolveMinDiscountPct(config, modelId);
  const fromModel = config.byModel[modelId] !== undefined;
  const lines = [`MartLLM · ${modelId}`];

  if (pct === undefined) {
    lines.push("  minimum discount: not set — the key's own setting applies");
  } else {
    lines.push(`  minimum discount: ${pct}% (${fromModel ? "this model" : "default"})`);
  }

  const estimate = discountEstimatePct(guide);
  if (guide === undefined) {
    lines.push("  catalog: no pricing for this model in the last catalog read");
  } else if (!hasOfficialPrice(guide)) {
    lines.push("  catalog: no official price — MartLLM refuses a minimum discount for it, so no floor is sent");
  } else if (estimate !== undefined) {
    lines.push(`  catalog guide: about ${Math.round(estimate)}% below the official price`);
    lines.push(
      `    official ${formatUsd(guide.officialInputUsd)} in / ${formatUsd(guide.officialOutputUsd)} out ·` +
        ` now ${formatUsd(guide.guideInputUsd)} / ${formatUsd(guide.guideOutputUsd)}` +
        (guide.basis ? ` (${guide.basis})` : ""),
    );
  }

  lines.push("  the marketplace decides per request; the catalog figure can be stale");
  return lines.join("\n");
}

export default async function martllm(pi: ExtensionAPI): Promise<void> {
  // Fetch once at load time so the catalog is available to startup model
  // selection and to `pi --list-models`, matching the documented pattern.
  let initial: FetchedCatalog | undefined;
  try {
    initial = await loadCatalog(AbortSignal.timeout(REQUEST_TIMEOUT_MS), true);
  } catch (error) {
    // A failed startup fetch must not break Pi: the providers still register
    // with an empty list and recover on the next refresh.
    console.warn(`[uberllm] startup catalog fetch failed: ${String(error)}`);
  }

  const register = (catalog: FetchedCatalog | undefined): void => {
    const apiKey = apiKeyExpression();

    pi.registerProvider(OPENAI_PROVIDER_ID, {
      name: "MartLLM (ex-UberLLM)",
      baseUrl: OPENAI_BASE_URL,
      api: "openai-completions",
      apiKey,
      models: catalog?.openAi ?? [],
      refreshModels: async (context) => (await loadCatalog(context.signal)).openAi,
    });

    pi.registerProvider(ANTHROPIC_PROVIDER_ID, {
      name: "MartLLM Anthropic (ex-UberLLM)",
      baseUrl: ANTHROPIC_BASE_URL,
      api: "anthropic-messages",
      apiKey,
      models: catalog?.anthropic ?? [],
      refreshModels: async (context) => (await loadCatalog(context.signal)).anthropic,
    });
  };

  register(initial);

  // Re-read the catalog on every session start, so a newly listed model shows
  // up without restarting Pi. `registerProvider` after init applies at once.
  pi.on("session_start", async (_event, ctx) => {
    try {
      const catalog = await loadCatalog(AbortSignal.timeout(REQUEST_TIMEOUT_MS), true);
      register(catalog);
    } catch (error) {
      if (initial) return; // Keep the startup catalog; nothing to report.
      ctx.ui.notify(`MartLLM: model catalog unavailable (${String(error)})`, "warning");
    }
  });

  // Retry a busy marketplace instead of leaving the user stuck.
  //
  // MartLLM answers `503 no_available_provider` when every seller of a model is
  // busy. A run that ends in error stops, so an interactive session is left
  // waiting for the user to send the prompt again by hand. `agent_before_settle`
  // is the last actionable boundary: a bounded continuation there resumes the
  // same request on the same model.
  //
  // The failure is read from the assistant message text, not from the HTTP
  // status: `after_provider_response` does not fire on every transport, and a
  // status-only check left the retry silently inactive.
  let lastStatus: number | undefined;
  let attemptsThisRun = 0;

  pi.on("after_provider_response", (event) => {
    lastStatus = event.status;
    trace("provider_response", { status: event.status });
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const assistant = lastAssistant((event.context as { contextMessages?: unknown })?.contextMessages);
    const errorText = assistant?.errorMessage;
    const provider = (ctx as { model?: { provider?: string } }).model?.provider;

    trace("boundary", {
      outcome: event.outcome,
      provider,
      lastStatus,
      attempts: attemptsThisRun,
      canContinue: (event.context as { canContinue?: boolean })?.canContinue,
      stopReason: assistant?.stopReason,
      hasError: errorText !== undefined,
      errorHead: typeof errorText === "string" ? errorText.slice(0, 120) : undefined,
      busyByText: isBusyMessage(errorText),
    });

    const busyByText = isBusyMessage(errorText);
    const busyByStatus = shouldRetry({
      outcome: event.outcome,
      lastStatus,
      provider,
      managedProviders: MANAGED_PROVIDERS,
      attempts: attemptsThisRun,
      maxRetries: MAX_RETRIES,
    });

    const managed = provider !== undefined && MANAGED_PROVIDERS.includes(provider as never);
    const failed = event.outcome === "error" || assistant?.stopReason === "error";
    const retry = managed && failed && attemptsThisRun < MAX_RETRIES && (busyByText || busyByStatus);

    trace("decision", { retry, managed, failed, busyByText, busyByStatus });

    if (!retry) {
      if (!failed || attemptsThisRun >= MAX_RETRIES) {
        attemptsThisRun = 0;
        lastStatus = undefined;
      }
      return;
    }

    attemptsThisRun += 1;
    const attempt = attemptsThisRun;

    // Wait before continuing: a retry sent into the same empty window fails
    // again, and MartLLM asks for roughly ten seconds.
    trace("sleeping", { attempt, delayMs: retryDelayMs(attempt) });
    await sleep(retryDelayMs(attempt));
    trace("continuing", { attempt });

    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message" as const,
          customType: "martllm-busy-retry",
          content: retryMessage(attempt, MAX_RETRIES),
          display: false,
        },
      ],
      continue: true,
    };
  });

  // Minimum discount per request.
  //
  // MartLLM reads `provider.min_discount_pct` (0-99) on /v1/chat/completions,
  // /v1/responses and /v1/messages: only sellers at least that far below the
  // model's official price serve the call, and it can only make the key's own
  // "Minimum discount" setting stricter, never looser. The payload is built by
  // Pi right before the request, so this hook is where the field goes in.
  pi.on("before_provider_request", (event, ctx) => {
    const provider = (ctx as { model?: { provider?: string } }).model?.provider;
    if (provider === undefined || !MANAGED_PROVIDERS.includes(provider as never)) return;

    const payload = event.payload as { model?: unknown } | null | undefined;
    const modelId =
      typeof payload?.model === "string" ? payload.model : (ctx as { model?: { id?: string } }).model?.id;
    if (modelId === undefined) return;

    const pct = resolveMinDiscountPct(readDiscountConfig(), modelId);
    if (pct === undefined) return;

    // A model with no official price is refused by MartLLM whenever a floor is
    // sent ("the discount cannot be measured"), so sending it would only turn a
    // working model into a 400. Skip it and say so in the trace.
    const guide = cachedCatalog?.priceGuide[modelId];
    if (guide !== undefined && !hasOfficialPrice(guide)) {
      trace("discount_skipped_no_official_price", { modelId, pct });
      return;
    }

    trace("discount", { modelId, pct });
    return withMinDiscountPct(event.payload, pct);
  });

  // The one knob a user needs: the floor of the model selected right now.
  pi.registerCommand("discount-martllm", {
    description: "MartLLM: set, clear or show the minimum discount for the selected model",
    getArgumentCompletions: (prefix) => {
      const items = ["status", "off"]
        .filter((value) => value.startsWith(prefix.trim().toLowerCase()))
        .map((value) => ({ value, label: value }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      const model = ctx.model;
      if (!model || !MANAGED_PROVIDERS.includes(model.provider as never)) {
        ctx.ui.notify(
          "MartLLM: select a MartLLM model first (martllm-uber or martllm-uber-anthropic).",
          "warning",
        );
        return;
      }

      const parsed = parseDiscountArgs(args);
      if (parsed.kind === "invalid") {
        ctx.ui.notify(
          `MartLLM: "${parsed.raw}" is not a discount. Use /discount-martllm 70, /discount-martllm off or /discount-martllm.`,
          "warning",
        );
        return;
      }

      if (parsed.kind === "set" || parsed.kind === "off") {
        try {
          saveModelDiscount(model.id, parsed.kind === "set" ? parsed.pct : undefined);
        } catch (error) {
          ctx.ui.notify(`MartLLM: could not update settings.json (${String(error)})`, "error");
          return;
        }
      }

      ctx.ui.notify(
        discountStatusText(model.id, readDiscountConfig(), cachedCatalog?.priceGuide[model.id]),
        "info",
      );
    },
  });
}