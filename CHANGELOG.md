# Changelog

Pi reads this file after a package update and shows entries newer than the last
version it saw, under "Extension Updates". For that reason every released
version needs a `## [x.y.z]` heading — the version must match `package.json`, or
nothing is shown.

## [0.5.1]

### Fixed

- Reasoning models now offer Pi's two extended thinking levels, `xhigh` and
  `max`. Pi only shows them when a model carries a `thinkingLevelMap` entry for
  them, so every MartLLM model was capped at `high`. MartLLM honours both:
  measured reasoning tokens for the same prompt went 167 (low) / 227 (high) /
  1031 (xhigh) / 3352 (max) on `z-ai/glm-5.3`. The map is only set on the
  OpenAI-compatible surface, where the level is sent as an effort; the
  Anthropic surface uses a token budget.

## [0.5.0]

### Added

- Per-model minimum discount. MartLLM now reads `provider.min_discount_pct`
  (0-99) on `/v1/chat/completions`, `/v1/responses` and `/v1/messages`; the
  extension sends it when the selected model has a floor configured, so a key
  can stay at 0 and each model carry only the floor it needs. The field can
  only tighten the key's own setting, never loosen it.
- `/discount-martllm` to set, clear or show the floor of the model selected
  right now (`/discount-martllm 70`, `/discount-martllm off`,
  `/discount-martllm`). It writes the `martllm` section of `settings.json`,
  which also accepts a `minDiscountPct` default and a per-model
  `minDiscountPctByModel` map.
- The status line shows an estimate of how far the cheapest offer currently
  sits below the model's official price, labelled as a guide: the catalog lags
  the marketplace.

### Fixed

- A model with no official price in the catalog is skipped instead of being
  sent a floor, which MartLLM always refuses with `400 max_price_exceeded`
  ("the discount cannot be measured").

## [0.4.3]

### Fixed

- The README hero image now shows `npm install pi-uberllm` (the package's real
  name) and is served from an absolute URL, so it renders on npmjs.com too,
  where the tarball has no `docs/` folder.

## [0.4.2]

### Added

- A hero image at the top of the README.

## [0.4.1]

### Changed

- **The GitHub repository is now `Milor123/pi-martllm`** (was `pi-uberllm`).
  GitHub redirects the old URL, so existing `git:` installs keep working; new
  installs should use the new address. The npm package is still `pi-uberllm`:
  npm names are immutable and every existing install references it.

## [0.4.0]

### Changed

- **Provider ids renamed: `martllm-uber` and `martllm-uber-anthropic`** (were
  `uberllm` and `uberllm-anthropic`). The `/model` picker shows them as
  `[martllm-uber]` / `[martllm-uber-anthropic]`, and each id carries both the
  new and the old spelling, so searching "martllm" or "uberllm" finds every
  model. **This is a breaking change**: sessions and `defaultProvider` settings
  saved under the old ids no longer match — pick the model again once (or set
  `"defaultProvider": "martllm-uber"`), then everything works as before. The
  npm package name (`pi-uberllm`) and `UBERLLM_API_KEY` are unchanged.

## [0.3.1]

### Added

- **Uncensored models are back in the catalog, by default.** MartLLM's
  uncensored models (the `-uncensored` suffix in the model id is the label)
  are its selling point, so they are listed like any other model now — no
  configuration needed. The list had been excluding every model MartLLM
  flags as `nsfw`.

### Changed

- The provider is displayed as **MartLLM (ex-UberLLM)** and **MartLLM
  Anthropic (ex-UberLLM)** in the `/model` picker, so searching for either
  "martllm" or "uberllm" finds both providers. Provider ids are unchanged
  (`uberllm`, `uberllm-anthropic`), so settings and saved sessions keep
  working.

## [0.3.0]

MartLLM renamed the service (it was UberLLM until November 2026). This release
follows the new domain and adds a retry for a busy marketplace.

### Added

- **A busy model no longer stops your session.** When every seller of a model is
  busy, MartLLM answers `503 no_available_provider` and asks you to try again in
  a few seconds. Pi's own retry budget can be spent before that answer arrives,
  and a run that ends in error simply stops, so the original request is resumed
  for you: at most two extra attempts, waiting 3 s and then 6 s, on the same
  model with the same request. Nothing to configure.
- `MARTLLM_API_KEY` is read first, then `UBERLLM_API_KEY`. Existing installs
  keep working unchanged.

### Changed

- Requests go to `api.martllm.com`. `api.uberllm.dev` still answers, but the new
  domain is where the service lives now.
- The provider is displayed as **MartLLM** (and **MartLLM (Anthropic)**) in the
  `/model` picker.
- `400 max_price_exceeded` is deliberately **not** retried: it means nobody sells
  the model within your key's price limit, so a retry would return the same
  answer. The error message explains what to change.

### Unchanged on purpose

- The provider ids stay `uberllm` and `uberllm-anthropic`, and the environment
  variable `UBERLLM_API_KEY` stays supported. Renaming them would break saved
  sessions and `defaultProvider` settings for no benefit.

## [0.2.1]

Packaging release. No runtime behaviour changed.

- **Available on npm**, which is what makes the package show up in the Pi
gallery — it indexes npm by the `pi-package` keyword.
- **`CHANGELOG.md` ships in the tarball.** Pi reads it from the package root, so
the changelog you are reading never reached npm users before.
- A release workflow publishes on any `v*` tag push, runs the tests first, and
uses npm provenance to sign the tarball against this repository and commit.

## [0.2.0]

### Fixed

- **A failed catalog refresh no longer drops the provider.** Pi aborts a
  model-catalog refresh after 15 seconds, and one slow provider could take that
  abort out on the others, surfacing as `Could not refresh ... uberllm,
  uberllm-anthropic; showing cached models`. A failed refresh now serves the
  last good catalog and logs the underlying failure instead of propagating it.

### Verified

- **Reasoning on every Pi thinking level.** `off` sends
  `reasoning: { effort: "none" }` and returns zero reasoning tokens; `minimal`
  through `max` pass through 1:1. UberLLM snaps to the nearest level a model
  offers rather than erroring, so no `thinkingLevelMap` is needed.
- **Install paths.** `pi -e git:github.com/Milor123/pi-uberllm` and the pinned
  `@v0.2.0` form both load the providers from an empty agent directory.

### Changed

- Tests run on Node 24 in CI (Node 22 cannot strip TypeScript types) with the
  current action majors.

## [0.1.0]

Initial release.

- Registers UberLLM's live catalog as two providers: `uberllm` on the
  OpenAI-compatible surface and `uberllm-anthropic` on the Anthropic-compatible
  one, so prompt caching works for Claude models.
- Maps all four UberLLM prices, including `cache_read_usd` and `cache_write_usd`,
  into Pi's cost accounting.
- Filters models that cannot answer a chat request: non-`chat` types,
  `available: false`, and `nsfw: true`.
- Reads the API key from `UBERLLM_API_KEY`; no key is written to any config.
