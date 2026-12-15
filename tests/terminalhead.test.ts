// Tests of the header text of a terminal in the panel (src/terminalhead.ts). Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyCounter, terminalChatTitle, terminalHeadText } from "../src/terminalhead.ts";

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

test("the chat title line: a title, none, or the same as the session name", () => {
  const base = { model: null, contextTokens: null };
  assert.equal(terminalChatTitle({ ...base, name: "dispatch", title: "Fix the header" }), "Fix the header");
  assert.equal(terminalChatTitle({ ...base, title: null }), null);
  assert.equal(terminalChatTitle({ ...base, name: "My chat", title: "My chat" }), null);
  assert.equal(terminalChatTitle(null), null);
});

test("the reply counter: count up, and cache expired from one hour", () => {
  assert.deepEqual(replyCounter(12_000), { text: "last reply 12 s ago", expired: false });
  assert.deepEqual(replyCounter(59 * 60_000), { text: "last reply 59 min ago", expired: false });
  assert.deepEqual(replyCounter(60 * 60_000), { text: "cache expired · last reply 1 h 0 min ago", expired: true });
  assert.deepEqual(replyCounter(125 * 60_000), { text: "cache expired · last reply 2 h 5 min ago", expired: true });
});
