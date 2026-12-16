import test from "node:test";
import assert from "node:assert/strict";
import { byteLength, estimateTokens, formatTokens } from "../src/tokens.mjs";

test("byteLength counts UTF-8 bytes", () => {
  assert.equal(byteLength(""), 0);
  assert.equal(byteLength("abc"), 3);
  assert.equal(byteLength("é"), 2);
  assert.equal(byteLength("😀"), 4);
});

test("estimateTokens is ceil(bytes / 4 * 1.1)", () => {
  assert.equal(estimateTokens("abcd"), 2); // 4 bytes -> 1.1 -> 2
  assert.equal(estimateTokens("a".repeat(40)), 11); // 40 bytes -> 11 exactly
  assert.equal(estimateTokens("a".repeat(100)), 28); // 27.5 -> 28
  assert.equal(estimateTokens("é"), 1); // 2 bytes -> 0.55 -> 1
  assert.equal(estimateTokens(""), 0);
});

test("estimateTokens accepts a byte count", () => {
  assert.equal(estimateTokens(0), 0);
  assert.equal(estimateTokens(40), 11);
  assert.equal(estimateTokens(41), 12); // 11.275 -> 12
});

test("estimateTokens rejects negative or invalid input", () => {
  for (const bad of [-1, NaN, Infinity, null, undefined, {}, []]) {
    assert.throws(() => estimateTokens(bad), TypeError);
  }
});

test("formatTokens uses thousands separators without abbreviating", () => {
  assert.equal(formatTokens(0), "0");
  assert.equal(formatTokens(1234), "1,234");
  assert.equal(formatTokens(1234567), "1,234,567");
});
