# MartLLM for Pi

<img width="1344" height="756" alt="MartLLM for Pi — marketplace provider for pi.dev, npm install pi-uberllm" src="https://raw.githubusercontent.com/Milor123/pi-martllm/main/docs/hero.jpg" />

A [Pi](https://pi.dev) extension that adds [MartLLM](https://martllm.com) (formerly
**UberLLM**) as a model provider.

<img width="775" height="456" alt="imagen_efe8de22711f6701" src="https://github.com/user-attachments/assets/94fe2ec3-87de-42b7-90ef-2a5d0667001f" />


It reads MartLLM's live model catalog and registers it with Pi, so every model
MartLLM serves shows up in the `/model` picker. There is no model list to
maintain by hand.

| Provider | MartLLM surface | Models |
| --- | --- | --- |
| `martllm-uber` | OpenAI-compatible — `https://api.martllm.com/v1` | every chat model MartLLM serves |
| `martllm-uber-anthropic` | Anthropic-compatible — `https://api.martllm.com` | `anthropic/*` (Claude) |

The catalog is refreshed at startup and on every new session, so models that
appear or disappear on MartLLM's marketplace show up without restarting Pi.

> **The name.** MartLLM was called UberLLM until November 2026. The package stays
> `pi-uberllm` on npm and GitHub (that is the name installs already reference),
> and the `UBERLLM_API_KEY` variable keeps the old spelling for the same
> reason: existing installs already use it. `MARTLLM_API_KEY` is also accepted.
> The provider ids were `uberllm`/`uberllm-anthropic` until 0.3.x; they are
> `martllm-uber`/`martllm-uber-anthropic` since 0.4.0 — each id carries both
> spellings so `/model` search finds them under either name. Sessions and
> `defaultProvider` settings saved under the old ids need their model re-picked
> once after updating.

## Install

```bash
pi install npm:pi-uberllm
```

Pin a version instead of tracking the default branch:

```bash
pi install npm:pi-uberllm@0.3.0
```

The git source works the same way:

```bash
pi install git:github.com/Milor123/pi-martllm@v0.4.0
```

To try it for one invocation without adding it to your settings:

```bash
pi -e npm:pi-uberllm
```

## Setup

Set your MartLLM API key once. It starts with `ull_` and is created at
<https://martllm.com/dashboard/keys>. `MARTLLM_API_KEY` is read first, then
`UBERLLM_API_KEY` for installs that predate the rename.

```powershell
# Windows (persistent, user scope)
setx MARTLLM_API_KEY "ull_your_key_here"
```

```bash
# macOS / Linux
export MARTLLM_API_KEY="ull_your_key_here"
```

Restart your terminal and Pi afterwards. Then run `/model` and pick anything
under `MartLLM`.

**Is it plug and play?** Yes, after those two steps: install the package and set
the key. You do **not** need to edit `models.json`, `settings.json` or
`auth.json`, and the key is never written to a config file.

Alternatively, run `/login` and pick `uberllm` to store the key through Pi
instead of using an environment variable.

## Why two providers

MartLLM speaks both wire formats, and the split is not cosmetic — it decides
whether prompt caching works.

Anthropic-style prompt caching needs `cache_control` markers on the request. Pi
emits those itself on the `anthropic-messages` API and does **not** on the
OpenAI-compatible one. Routing Claude through `/v1/messages` keeps caching in
Pi's hands instead of relying on the aggregator to inject it, which is the
difference between paying cache-read rates and paying full input rates.

MartLLM publishes `cache_read_usd` and `cache_write_usd` per model, and both are
mapped into Pi's model cost. Without that mapping Pi reports cached tokens at
the input rate and the session total does not match the MartLLM bill.

Prompt cache warming is deliberately **off**. A warm-up request is a billed
request against prepaid credit, so this extension leaves `promptCache` unset. To
opt in, add `promptCache: { short: 300, long: 3600 }` to the model in
`src/catalog.ts`.

To see whether caching is actually happening, set `"showCacheMissNotices": true`
in Pi's `settings.json`.

## Busy marketplace: retries

MartLLM is a marketplace where several sellers offer the same model. When none
of them has room, a request answers

```
503 no_available_provider
```

and says to try again shortly. The condition is transient: a few seconds later
another seller usually has room. Pi's own retry budget can be spent before the
answer arrives, and a run that ends in error simply stops — in an interactive
session the only way forward is to send the prompt again by hand.

This extension resumes the request for you. It watches the last provider status
and, at Pi's final actionable boundary, asks for a bounded continuation with a
wait first, because an immediate retry lands in the same empty window.

- **Retried:** `503` only, on the two providers this extension registers.
- **Not retried:** request errors such as `400 max_price_exceeded` or
  `400 model_not_found`. Repeating those produces the same answer and only
  makes you wait.
- **Bounded:** at most 2 extra attempts, waiting 3 s and then 6 s.
- **Nothing else changes:** no model switch, no request rewrite, no setting to
  configure.

## Compatibility notes

Pi's guidance is to set compatibility flags only for differences verified
against the real service, never because an endpoint advertises compatibility.
This extension sets exactly one, in `src/catalog.ts`:

- `supportsDeveloperRole: false` on the OpenAI-compatible surface. MartLLM
  rejects OpenAI's `developer` role with
  `developer is not one of ['system', 'assistant', 'user', 'tool', 'function']`,
  and Pi auto-detects the flag as enabled for a base URL it does not know.

Reasoning uses the OpenRouter wire format, because MartLLM documents its catalog
as OpenRouter-shaped and uses OpenRouter's names in `supported_parameters`.

Every Pi thinking level was verified against the live service:

| Pi level | Sent as | Result |
| --- | --- | --- |
| `off` | `reasoning: { effort: "none" }` | accepted, zero reasoning tokens |
| `minimal` … `max` | `reasoning: { effort: "<level>" }` | accepted, and honoured |

All seven levels — `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` —
are offered for a model that reasons and advertises the OpenRouter `reasoning`
field. Pi only offers the two extended levels (`xhigh`, `max`) when the model
carries a `thinkingLevelMap` entry for them, so this extension maps those two
to themselves; without that map Pi caps every model at `high`. MartLLM honours
them: measured reasoning tokens for the same prompt were 167 (low), 227 (high),
1031 (xhigh) and 3352 (max) on `z-ai/glm-5.3`. The map is not applied on the
Anthropic surface, which uses a token budget instead of an effort level.

When a model does not offer the level you picked, MartLLM returns the nearest
level it does offer instead of failing. Note that MartLLM rejects the spellings
`"off"` and `"disabled"` with HTTP 400 — Pi sends `"none"`, so this never
triggers, and the `"openai"` format has no equivalent for a disabled level
anyway.

Models are filtered to `type: "chat"` and `available: true`. Uncensored
models (MartLLM flags them `nsfw: true`) are listed like any other model —
the `-uncensored` suffix in the model id is the label. MartLLM's `available`
flag is live marketplace state: a model with no seller right now answers
`503 no_available_provider`, so it is not offered.

### Price floors and `max_price_exceeded`

A MartLLM key can be limited to sellers priced a set percentage below the
official price. When nobody sells at that price the account's rule allows, the
request answers

```
400 max_price_exceeded
```

This extension does not retry it and does not raise the limit for you: the limit
belongs to your key, and silently overriding it would spend more than you asked.
Change it at <https://martllm.com/dashboard/keys> if you want cheaper models
back.

## Minimum discount per model

MartLLM also accepts a floor **on the request**:

```json
{ "provider": { "min_discount_pct": 70 } }
```

A whole number from 0 to 99. Only sellers at least that far below the model's
official price serve the call, and — like the key's own "Minimum discount"
setting — it can only make the limit stricter, never looser: when both are set,
the higher number applies. If nobody is that cheap, the answer is
`400 max_price_exceeded` and nothing is charged.

That is the useful part: keep the key's floor at 0 and give the floor only to
the models you want it on.

### `/discount-martllm`

One command, applied to the model selected right now:

| Command | Effect |
| --- | --- |
| `/discount-martllm 70` | 70% floor for the selected model |
| `/discount-martllm off` | clears the floor (also accepts `0`) |
| `/discount-martllm` | shows the floor and the price guide |

It writes one entry into the `martllm` section of `settings.json`:

```json
{
  "martllm": {
    "minDiscountPctByModel": {
      "deepseek/deepseek-v4.1-flash": 70
    }
  }
}
```

`minDiscountPct` sets a default for every model without an entry of its own, and
a per-model entry wins over it — including `0`, which is how one model opts out
of a default. Nothing applies to models that are not MartLLM's, and a model
without an official price is skipped: MartLLM refuses any minimum discount there
("the discount cannot be measured"), so sending one would only turn a working
model into a `400`.

The status line shows an **estimate** from the catalog — how far the cheapest
offer sits below the official price right now. Treat it as a guide only: sellers
list and delist offers faster than the catalog refreshes, and MartLLM's own
refusal messages have been seen quoting a different "best right now" than the
catalog. The marketplace decides per request.

## Development

```bash
npm test
```

The mapping lives in `src/catalog.ts` and the retry policy in `src/retry.ts`,
both with no network access and no Pi runtime dependency, so they are unit
tested directly. `src/index.ts` owns fetching, registration and event wiring.

To work on it against your own Pi install, point a directory at the repository.
On Windows a junction works and needs no privileges:

```powershell
mklink /J "%USERPROFILE%\.pi\agent\extensions\uberllm" "C:\path\to\pi-uberllm"
```

On macOS and Linux:

```bash
ln -s /path/to/pi-uberllm ~/.pi/agent/extensions/uberllm
```

A single-file symlink does not work for this extension: `src/index.ts` imports
`./catalog`, which must resolve inside the loaded directory.

## License

MIT — see [LICENSE](LICENSE).
