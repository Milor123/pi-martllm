// Unit tests for the pure minimum-discount policy.
//
// MartLLM reads `provider.min_discount_pct` (whole number 0-99) on
// /v1/chat/completions, /v1/responses and /v1/messages: only sellers at least
// that far below the model's official price serve the request, and the higher
// of this and the key's own setting wins. These tests pin the parsing, the
// resolution order and the payload merge, which is everything that can be
// checked without a request.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_DISCOUNT_PCT,
  parseDiscountConfig,
  parseDiscountArgs,
  resolveMinDiscountPct,
  withMinDiscountPct,
} from "../src/discount.ts";

test("parses the martllm settings section and ignores invalid percentages", () => {
  const config = parseDiscountConfig({
    minDiscountPct: 70,
    minDiscountPctByModel: {
      "deepseek/deepseek-v4.1-flash": 80,
      "bad/fraction": 70.5,
      "bad/over": 100,
      "bad/negative": -1,
      "bad/string": "70",
    },
  });

  assert.equal(config.defaultPct, 70);
  assert.deepEqual(config.byModel, { "deepseek/deepseek-v4.1-flash": 80 });
});

test("a missing or malformed settings section yields an empty config", () => {
  assert.deepEqual(parseDiscountConfig(undefined), { byModel: {} });
  assert.deepEqual(parseDiscountConfig("nope"), { byModel: {} });
  assert.deepEqual(parseDiscountConfig({ minDiscountPct: "70" }), { byModel: {} });
});

test("resolves a per-model floor over the default, and 0 disables the floor", () => {
  const config = { defaultPct: 70, byModel: { "a/own": 80, "a/off": 0 } };

  assert.equal(resolveMinDiscountPct(config, "a/own"), 80);
  assert.equal(resolveMinDiscountPct(config, "a/other"), 70);
  assert.equal(resolveMinDiscountPct(config, "a/off"), undefined);
  assert.equal(resolveMinDiscountPct({ byModel: {} }, "a/other"), undefined);
  assert.equal(resolveMinDiscountPct({ defaultPct: 0, byModel: {} }, "a/other"), undefined);
});

test("merges provider.min_discount_pct into the request payload without dropping sibling options", () => {
  const merged = withMinDiscountPct(
    { model: "a/b", messages: [], provider: { sort: "price" } },
    70,
  );

  assert.deepEqual(merged, {
    model: "a/b",
    messages: [],
    provider: { sort: "price", min_discount_pct: 70 },
  });
});

test("adds the provider object when the payload does not carry one", () => {
  assert.deepEqual(withMinDiscountPct({ model: "a/b" }, 60), {
    model: "a/b",
    provider: { min_discount_pct: 60 },
  });
});

test("never touches a payload when there is no floor to apply", () => {
  assert.equal(withMinDiscountPct({ model: "a/b" }, undefined), undefined);
  assert.equal(withMinDiscountPct(undefined, 70), undefined);
  assert.equal(withMinDiscountPct("payload", 70), undefined);
});

test("parses the command arguments: a percentage, off, or status", () => {
  assert.deepEqual(parseDiscountArgs(""), { kind: "status" });
  assert.deepEqual(parseDiscountArgs("  status "), { kind: "status" });
  assert.deepEqual(parseDiscountArgs("off"), { kind: "off" });
  assert.deepEqual(parseDiscountArgs("OFF"), { kind: "off" });
  assert.deepEqual(parseDiscountArgs("70"), { kind: "set", pct: 70 });
  assert.deepEqual(parseDiscountArgs(" 70 "), { kind: "set", pct: 70 });
  assert.deepEqual(parseDiscountArgs("0"), { kind: "off" });
  assert.deepEqual(parseDiscountArgs(String(MAX_DISCOUNT_PCT)), { kind: "set", pct: 99 });
});

test("rejects arguments that are not a percentage between 0 and 99", () => {
  for (const bad of ["100", "-1", "abc", "70.5", "70%"]) {
    const parsed = parseDiscountArgs(bad);
    assert.equal(parsed.kind, "invalid", `${bad} must be rejected`);
  }
});
