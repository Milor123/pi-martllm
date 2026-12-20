// Pure catalog mapping: UberLLM /v1/models entries -> Pi model configs.
//
// This module has no network access and no Pi runtime dependency, so its
// behaviour can be pinned by unit tests. `src/index.ts` owns the I/O.

import type { ProviderChatModelConfig } from "@earendil-works/pi-coding-agent";

/** UberLLM serves Claude on the Anthropic-compatible surface. */
export const ANTHROPIC_MODEL_PREFIX = "anthropic/";

/** Which of UberLLM's two wire surfaces a model is registered on. */
export type Surface = "openai" | "anthropic";

/** Only the fields this extension reads from an UberLLM /v1/models entry. */
export interface MartLLMModel {
  id: string;
  display_name?: string;
  type?: string;
  available?: boolean;
  nsfw?: boolean;
  context_length?: number;
  max_output_tokens?: number;
  input_modalities?: string[];
  supports_reasoning?: boolean;
  supported_parameters?: string[];
  pricing?: {
    input_usd?: number;
    output_usd?: number;
    cache_read_usd?: number | null;
    cache_write_usd?: number | null;
    /** Official (list) price per 1M tokens; present for about half the catalog. */
    list_input_usd?: number;
    list_output_usd?: number;
    /** `offers_now` = guide is the cheapest offer now; `paid_7d` = 7-day average. */
    price_basis?: string;
  };
}

/**
 * Per-model price guide, kept apart from Pi's model config.
 *
 * The minimum-discount feature needs to know whether a model has an official
 * price at all: MartLLM refuses any minimum discount on a model without one
 * ("the discount cannot be measured"), so the extension must not send a floor
 * there. The same guide powers the `/discount-martllm` status line.
 */
export interface ModelPriceGuide {
  officialInputUsd?: number;
  officialOutputUsd?: number;
  guideInputUsd?: number;
  guideOutputUsd?: number;
  basis?: string;
}

/** The catalog split by the surface each model is registered on. */
export interface MartLLMCatalog {
  openAi: ProviderChatModelConfig[];
  anthropic: ProviderChatModelConfig[];
  /** Price guide keyed by model id, for the minimum-discount feature. */
  priceGuide: Record<string, ModelPriceGuide>;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function surfaceOf(entry: MartLLMModel): Surface {
  return entry.id.startsWith(ANTHROPIC_MODEL_PREFIX) ? "anthropic" : "openai";
}

/** Reads the price guide of one catalog entry, if it carries any prices. */
export function priceGuideOf(entry: MartLLMModel): ModelPriceGuide | undefined {
  const pricing = entry.pricing;
  if (pricing === undefined) return undefined;
  return {
    officialInputUsd: finiteNumber(pricing.list_input_usd),
    officialOutputUsd: finiteNumber(pricing.list_output_usd),
    guideInputUsd: finiteNumber(pricing.input_usd),
    guideOutputUsd: finiteNumber(pricing.output_usd),
    basis: typeof pricing.price_basis === "string" ? pricing.price_basis : undefined,
  };
}

/**
 * How far the guide price sits below the official price, in percent.
 *
 * MartLLM measures the discount on input and output each, so the smaller of
 * the two is the number a floor is compared against. Returns undefined when
 * the model has no official price — the discount cannot be measured.
 */
export function discountEstimatePct(guide: ModelPriceGuide | undefined): number | undefined {
  if (guide === undefined) return undefined;
  const pairs: Array<[number | undefined, number | undefined]> = [
    [guide.guideInputUsd, guide.officialInputUsd],
    [guide.guideOutputUsd, guide.officialOutputUsd],
  ];
  let min: number | undefined;
  for (const [guidePrice, official] of pairs) {
    if (guidePrice === undefined || official === undefined || official <= 0) continue;
    const pct = 100 * (1 - guidePrice / official);
    min = min === undefined ? pct : Math.min(min, pct);
  }
  return min;
}

/** True when a model can be measured against an official price at all. */
export function hasOfficialPrice(guide: ModelPriceGuide | undefined): boolean {
  return guide !== undefined && guide.officialInputUsd !== undefined && guide.officialOutputUsd !== undefined;
}

/**
 * Compatibility flags for the OpenAI-compatible surface.
 *
 * `supportsDeveloperRole: false` is required, not optional. UberLLM rejects
 * OpenAI's `developer` role with
 *   "developer is not one of ['system', 'assistant', 'user', 'tool', 'function']"
 * and Pi auto-detects that flag as enabled for a base URL it does not know.
 */
export function openAiCompat(entry: MartLLMModel): ProviderChatModelConfig["compat"] {
  // UberLLM documents its catalog as OpenRouter-shaped ("tools built for
  // OpenRouter's list read ours as is") and its supported_parameters use
  // OpenRouter's names, so reasoning travels in the OpenRouter wire format.
  //
  // Verified against the live service on every Pi thinking level:
  //   off     -> reasoning:{effort:"none"}      200, 0 reasoning characters
  //   minimal -> reasoning:{effort:"minimal"}   200 (no level error; UberLLM
  //   low/medium/high/xhigh/max                   snaps to the nearest level the
  //                                               model does offer)
  // UberLLM rejects effort:"off" and effort:"disabled" with HTTP 400, but Pi
  // sends "none" for a disabled level, so no thinkingLevelMap is needed: every
  // Pi level maps 1:1. Do not switch this to "openai", which sends
  // reasoning_effort and has no equivalent for a cleanly disabled level.
  const usesOpenRouterReasoning = (entry.supported_parameters ?? []).includes("reasoning");
  const compat: Record<string, unknown> = { supportsDeveloperRole: false };

  if (entry.supports_reasoning && usesOpenRouterReasoning) {
    compat.thinkingFormat = "openrouter";
  }

  return compat as ProviderChatModelConfig["compat"];
}

/** Pi's thinking levels, in the order Pi clamps them. */
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * Which Pi thinking levels a model exposes in the picker.
 *
 * Pi hides `xhigh` and `max` unless the model carries a `thinkingLevelMap` entry
 * for them (see `getSupportedThinkingLevels` in @earendil-works/pi-ai: the two
 * extended levels are offered only when mapped, every other level is offered
 * whenever the model reasons). Leaving the map unset is therefore what capped
 * every MartLLM model at `high`.
 *
 * MartLLM accepts `reasoning: {effort}` with all seven values and honours
 * them: measured reasoning tokens on z-ai/glm-5.3 for the same prompt were 167
 * (low), 227 (high), 1031 (xhigh) and 3352 (max); deepseek-v4.1-flash-1214
 * went 573 / 690 / 653 (high / xhigh / max). The levels travel in the
 * OpenRouter wire format and MartLLM snaps an unknown level to the nearest one
 * the model offers, so exposing them cannot 400.
 *
 * The two extended levels are mapped to themselves, which is what makes Pi
 * offer them. Every other level stays unmapped: Pi accepts an undefined entry
 * and sends the level name as-is, which is exactly the value MartLLM expects.
 */
export function thinkingLevelMap(entry: MartLLMModel): { xhigh: string; max: string } | undefined {
  // OpenAI surface only. The Anthropic surface sends `thinking.budget_tokens`
  // instead of an effort level, and Pi clamps `xhigh`/`max` onto the `high`
  // budget there, so offering them would be a level that does nothing.
  if (surfaceOf(entry) !== "openai") return undefined;
  const usesOpenRouterReasoning = (entry.supported_parameters ?? []).includes("reasoning");
  if (!entry.supports_reasoning || !usesOpenRouterReasoning) return undefined;
  return { xhigh: "xhigh", max: "max" };
}

/** Maps one UberLLM chat entry to a Pi chat model config. */
export function toPiChatModel(entry: MartLLMModel): ProviderChatModelConfig {
  const pricing = entry.pricing ?? {};
  const readsImages = (entry.input_modalities ?? ["text"]).includes("image");

  const model: ProviderChatModelConfig = {
    id: entry.id,
    name: entry.display_name ?? entry.id,
    reasoning: Boolean(entry.supports_reasoning),
    input: readsImages ? ["text", "image"] : ["text"],
    // UberLLM bills cache reads and writes at their own published rates, so
    // Pi's session cost matches the UberLLM bill instead of over-reporting
    // cached tokens at the input rate.
    cost: {
      input: finiteNumber(pricing.input_usd) ?? 0,
      output: finiteNumber(pricing.output_usd) ?? 0,
      cacheRead: finiteNumber(pricing.cache_read_usd) ?? 0,
      cacheWrite: finiteNumber(pricing.cache_write_usd) ?? 0,
    },
    contextWindow: finiteNumber(entry.context_length) ?? 128_000,
    maxTokens: finiteNumber(entry.max_output_tokens) ?? 16_384,
  };

  // `compat` is set per model: the extension provider API exposes it only on a
  // model, and each surface needs its own compatibility shape. The Anthropic
  // surface gets none, so OpenAI-specific flags cannot leak onto it.
  if (surfaceOf(entry) === "openai") {
    model.compat = openAiCompat(entry);
  }

  // The extended thinking levels need an explicit map, or Pi hides them.
  const levels = thinkingLevelMap(entry);
  if (levels !== undefined) {
    model.thinkingLevelMap = levels;
  }

  return model;
}

/** Filters UberLLM's catalog down to chat models Pi can actually call. */
export function buildCatalog(entries: MartLLMModel[]): MartLLMCatalog {
  const included = entries
    // Chat models only: image, video, music, speech and transcription models
    // are served on their own routes and cannot answer /chat/completions.
    .filter((entry) => (entry.type ?? "chat") === "chat")
    // `available: false` means nobody serves it right now (503 on request).
    .filter((entry) => entry.available !== false);

  // nsfw/uncensored models ship by default: they are MartLLM's selling
  // point, and every uncensored model id carries the "-uncensored" label,
  // so users can spot (and avoid) them without any configuration.
  const models = included.map(toPiChatModel).sort((a, b) => a.id.localeCompare(b.id));

  const priceGuide: Record<string, ModelPriceGuide> = {};
  for (const entry of included) {
    const guide = priceGuideOf(entry);
    if (guide !== undefined) priceGuide[entry.id] = guide;
  }

  return {
    openAi: models.filter((model) => !model.id.startsWith(ANTHROPIC_MODEL_PREFIX)),
    anthropic: models.filter((model) => model.id.startsWith(ANTHROPIC_MODEL_PREFIX)),
    priceGuide,
  };
}
