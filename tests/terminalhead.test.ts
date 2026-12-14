// Tests of the header text of a terminal in the panel (src/terminalhead.ts). Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { terminalHeadText } from "../src/terminalhead.ts";

test("a full session: model family, effort and context", () => {
  assert.deepEqual(terminalHeadText({ model: "claude-opus-5-5", contextTokens: 133_400, effort: "high" }), [
    "opus",
    "high",
    "133k tokens",
  ]);
});

test("a session without tokens or model leaves those parts out", () => {
  assert.deepEqual(terminalHeadText({ model: null, contextTokens: null, effort: "low" }), ["low"]);
  assert.deepEqual(terminalHeadText({ model: "claude-sonnet-5-5", contextTokens: 0, effort: "max" }), ["sonnet", "max"]);
});

test("no effort setting: effort default", () => {
  assert.deepEqual(terminalHeadText({ model: "claude-haiku-5-5", contextTokens: 1_600 }), ["haiku", "effort default", "2k tokens"]);
  assert.deepEqual(terminalHeadText({ model: "claude-haiku-5-5", contextTokens: null, effort: null }), ["haiku", "effort default"]);
});

test("no session", () => {
  assert.deepEqual(terminalHeadText(null), ["no Claude session"]);
});
