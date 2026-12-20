// Pure minimum-discount policy for MartLLM requests.
//
// This module has no Pi runtime dependency, so its rules are pinned by unit
// tests. `src/index.ts` owns the settings read, the command and the hook.
//
// MartLLM reads a per-request floor as `provider.min_discount_pct`: a whole
// number 0-99 meaning only sellers at least that far below the model's
// official price may serve the call. It works like the key's own "Minimum
// discount" setting and can only make it stricter — with both, the higher one
// applies, and a lower number here never loosens the key's. The feature was
// added at the extension's request (v0.5.0) and is read on
// /v1/chat/completions, /v1/responses and /v1/messages.

/** MartLLM accepts a whole number from 0 to 99, inclusive. */
export const MAX_DISCOUNT_PCT = 99;

/** A floor of 0 means "no floor": nothing is sent and the key decides. */
export const DISABLED_PCT = 0;

/** Settings section this extension reads from settings.json. */
export const SETTINGS_KEY = "martllm";

export interface DiscountConfig {
  /** Floor applied to every model without an entry of its own. */
  defaultPct?: number;
  /** Exact model id to floor; 0 turns the floor off for that model. */
  byModel: Record<string, number>;
}

function validPct(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
  if (value < DISABLED_PCT || value > MAX_DISCOUNT_PCT) return undefined;
  return value;
}

/**
 * Reads the `martllm` settings section.
 *
 * Anything that is not a whole number from 0 to 99 is dropped rather than
 * sent: MartLLM answers an out-of-range value with HTTP 400
 * `unsupported_routing_option`, so a typo in settings.json would otherwise
 * break every request for a model instead of just being ignored.
 */
export function parseDiscountConfig(raw: unknown): DiscountConfig {
  if (typeof raw !== "object" || raw === null) return { byModel: {} };
  const section = raw as Record<string, unknown>;
  const config: DiscountConfig = { byModel: {} };

  const defaultPct = validPct(section.minDiscountPct);
  if (defaultPct !== undefined) config.defaultPct = defaultPct;

  const entries = section.minDiscountPctByModel;
  if (typeof entries === "object" && entries !== null) {
    for (const [modelId, value] of Object.entries(entries as Record<string, unknown>)) {
      const pct = validPct(value);
      if (pct !== undefined) config.byModel[modelId] = pct;
    }
  }

  return config;
}

/**
 * Floor to send for `modelId`, or undefined when nothing should be sent.
 *
 * An exact model entry wins over the default, and 0 at either level means the
 * floor is off — a per-model 0 is how a single model opts out of a default.
 */
export function resolveMinDiscountPct(config: DiscountConfig, modelId: string): number | undefined {
  const pct = config.byModel[modelId] ?? config.defaultPct;
  if (pct === undefined || pct <= DISABLED_PCT) return undefined;
  return pct;
}

/**
 * Returns a copy of the request payload carrying `provider.min_discount_pct`.
 *
 * The provider object is merged, never replaced, so options the payload
 * already carries survive. Returns undefined when there is nothing to do, so
 * the caller can keep the original payload untouched.
 */
export function withMinDiscountPct(payload: unknown, pct: number | undefined): unknown {
  if (pct === undefined || pct <= DISABLED_PCT) return undefined;
  if (typeof payload !== "object" || payload === null) return undefined;

  const body = payload as Record<string, unknown>;
  const provider =
    typeof body.provider === "object" && body.provider !== null
      ? (body.provider as Record<string, unknown>)
      : {};

  return { ...body, provider: { ...provider, min_discount_pct: pct } };
}

/** Parsed `/discount-martllm` arguments. */
export type DiscountArgs =
  | { kind: "status" }
  | { kind: "off" }
  | { kind: "set"; pct: number }
  | { kind: "invalid"; raw: string };

/**
 * Parses what follows `/discount-martllm`.
 *
 * No argument asks for the status; `off` (and `0`) clears the floor for the
 * selected model; a whole number 1-99 sets it. Anything else is invalid and
 * is reported back instead of guessing.
 */
export function parseDiscountArgs(raw: string): DiscountArgs {
  const text = raw.trim();
  const word = text.toLowerCase();
  if (text === "" || word === "status") return { kind: "status" };
  if (word === "off") return { kind: "off" };
  if (!/^\d+$/.test(text)) return { kind: "invalid", raw: text };

  const pct = Number(text);
  if (!Number.isInteger(pct) || pct < DISABLED_PCT || pct > MAX_DISCOUNT_PCT) {
    return { kind: "invalid", raw: text };
  }
  return pct === DISABLED_PCT ? { kind: "off" } : { kind: "set", pct };
}
