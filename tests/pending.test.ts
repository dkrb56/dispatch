// Tests of the status rules of a triage session (src/pending.ts, ticket shell-status-free): when
// triage is free, and the line above the message box. The page checks read src/chatview.ts and
// index.html as text. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { statusLine, triageFree } from "../src/pending.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const MAIN = read("../src/main.ts");
const CHAT = read("../src/chatview.ts");
const HTML = read("../index.html");

test("the box gives each message to main.ts first; a line of Dispatch makes no ticket", () => {
  // Since ticket tickets the box gives each message to main.ts first, which makes it a ticket.
  assert.match(CHAT, /onMessage\?: \(message: string\) => Promise<string \| null>/);
  assert.match(CHAT, /options\.onMessage\?\.\(/);
  assert.match(CHAT, /status\(\): string \| null/);
  // say() sends lines of Dispatch: it makes no ticket.
  const say = CHAT.slice(CHAT.indexOf("async say(text)"));
  assert.doesNotMatch(say, /onMessage/);
});

// Ticket shell-status-free: triage that ended its turn and runs only a command in the background
// has the status `shell` in its session file. It is free for a message of the user.
test("triage is free when idle or shell, not when busy, at a prompt, unknown or without a session", () => {
  assert.equal(triageFree("idle"), true);
  assert.equal(triageFree("shell"), true);
  for (const status of ["busy", "waiting", "something-new", "", null]) assert.equal(triageFree(status), false, String(status));
});

test("the line above the message box says nothing for shell; busy and a prompt keep their text", () => {
  assert.equal(statusLine("shell"), "");
  assert.equal(statusLine("idle"), "");
  assert.equal(statusLine(null), "");
  assert.equal(statusLine("busy"), "Triage works…");
  assert.equal(statusLine("waiting"), "Triage waits for you in the terminal (waiting).");
});

test("the rule meets the page: the chat view, the switch and the Help", () => {
  assert.match(MAIN, /"Triage runs a command in the background; the new chat starts after it ends\."/);
  assert.match(CHAT, /statusLine\(reply\.status\)/);
  assert.match(CHAT, /triageFree\(reply\.status\)/);
  const queue = HTML.slice(HTML.indexOf("<b>The queue.</b>"));
  assert.match(queue.slice(0, queue.indexOf("</li>")), /background/);
});
