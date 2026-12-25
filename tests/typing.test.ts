// Tests of the rule that a line of Dispatch waits while the user types in the terminal of a chat
// (src/typing.ts, ticket typing-sent-by-line). Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { DRAW_PAUSE_KEY_MS, DRAW_PAUSE_MAX_MS, DRAW_PAUSE_SCROLL_MS, drawPause, screenShows, sudoAfter, typedAfter, TYPING_RECENT_MS, typingState } from "../src/typing.ts";

/** The half sentence of the user on 2026-11-14 that went out with a line of Dispatch. */
const HALF = "yes short list of fails. also for starminer i want some o";

/** Types a text one key at a time, as xterm gives the keys. */
function typeKeys(text: string, start = ""): string {
  let typed = start;
  for (const ch of text) typed = typedAfter(typed, ch);
  return typed;
}

test("the replay of the brief: the half sentence on the screen holds the line", () => {
  const text = typeKeys(HALF);
  assert.equal(text, HALF);
  const screen = ["fake Claude ready", `> ${HALF}`, ""];
  // Ten seconds after the last key the screen alone holds it.
  assert.equal(typingState({ text, at: 1_000 }, screen, 11_000), "types");
});

test("after Enter the typed text is empty and the line goes", () => {
  const text = typedAfter(typeKeys(HALF), "\r");
  assert.equal(text, "");
  const screen = [`> ${HALF}`, "received 57 characters", "> "];
  assert.equal(typingState({ text, at: 1_000 }, screen, 1_000 + TYPING_RECENT_MS), "free");
});

test("Ctrl+C and Ctrl+U empty the typed text", () => {
  assert.equal(typedAfter(HALF, "\x03"), "");
  assert.equal(typedAfter(HALF, "\x15"), "");
});

test("Backspace removes the last character", () => {
  assert.equal(typedAfter("some o", "\x7f"), "some ");
  assert.equal(typedAfter("some o", "\b\b"), "some");
  assert.equal(typedAfter("", "\x7f"), "");
});

test("an arrow key, Alt with a key and the marks of a paste add nothing", () => {
  assert.equal(typedAfter("abc", "\x1b[A"), "abc");
  assert.equal(typedAfter("abc", "\x1bOD"), "abc");
  assert.equal(typedAfter("abc", "\x1bb"), "abc");
  assert.equal(typedAfter("abc", "\x1b[200~de\rf\x1b[201~"), "abcde\nf");
});

test("a typed text that the screen does not show and an old last key: the line goes, the record resets", () => {
  const screen = ["fake Claude ready", "> ", ""];
  assert.equal(typingState({ text: HALF, at: 1_000 }, screen, 1_000 + TYPING_RECENT_MS), "reset");
});

test("a key within the window holds the line before the screen shows it", () => {
  const screen = ["> "];
  assert.equal(typingState({ text: "y", at: 5_000 }, screen, 5_000 + TYPING_RECENT_MS - 1), "types");
  // Also right after Enter: the user may go on typing.
  assert.equal(typingState({ text: "", at: 5_000 }, screen, 5_500), "types");
});

test("the end of the text wrapped over two rows with indentation still holds", () => {
  const screen = ["> yes short list of fails. also for starmi", "  ner i want some o"];
  assert.equal(screenShows(HALF, screen), true);
  assert.equal(typingState({ text: HALF, at: 1 }, screen, 60_000), "types");
  // The side lines of an input box do not break the match.
  assert.equal(screenShows(HALF, ["│ > yes short list of fails. also for starm │", "│   iner i want some o                       │"]), true);
});

test("a blank typed text does not hold the line", () => {
  assert.equal(typingState({ text: "   ", at: 1 }, ["> "], 60_000), "free");
  assert.equal(screenShows("   ", [">    "]), false);
});

test("a recent key in a text box holds a redraw until the key is old", () => {
  const now = 100_000;
  assert.deepEqual(drawPause({ typing: true, lastKey: now - 200, since: now }, now), { pause: true, wait: DRAW_PAUSE_KEY_MS - 200 });
});

test("an old key draws at once", () => {
  const now = 100_000;
  assert.deepEqual(drawPause({ typing: true, lastKey: now - DRAW_PAUSE_KEY_MS, since: now }, now), { pause: false, wait: 0 });
  assert.equal(drawPause({ typing: true, lastKey: 0, since: now }, now).pause, false, "no key yet");
});

test("without a text box a redraw does not wait", () => {
  const now = 100_000;
  assert.deepEqual(drawPause({ typing: false, lastKey: now - 10, since: now }, now), { pause: false, wait: 0 });
});

test("the longest pause ends also while the user goes on typing", () => {
  const now = 100_000;
  assert.equal(drawPause({ typing: true, lastKey: now - 10, since: now - DRAW_PAUSE_MAX_MS }, now).pause, false);
  // Close to the end, the next try comes at the end of the longest pause.
  assert.deepEqual(drawPause({ typing: true, lastKey: now - 10, since: now - DRAW_PAUSE_MAX_MS + 50 }, now), { pause: true, wait: 50 });
});

// A scroll of a ticket list holds a redraw (ticket tickets-scrolling-issue-i-dont-know-why).
test("a recent scroll of a ticket list holds a redraw until the scroll is old", () => {
  const now = 100_000;
  assert.deepEqual(drawPause({ typing: false, lastKey: 0, since: now, lastScroll: now - 200 }, now), { pause: true, wait: DRAW_PAUSE_SCROLL_MS - 200 });
});

test("an old scroll draws at once", () => {
  const now = 100_000;
  assert.deepEqual(drawPause({ typing: false, lastKey: 0, since: now, lastScroll: now - DRAW_PAUSE_SCROLL_MS }, now), { pause: false, wait: 0 });
  assert.equal(drawPause({ typing: false, lastKey: 0, since: now, lastScroll: 0 }, now).pause, false, "no scroll yet");
});

test("the scroll hold needs no text box", () => {
  const now = 100_000;
  assert.equal(drawPause({ typing: false, lastKey: now - 10, since: now, lastScroll: now - 10 }, now).pause, true);
  assert.equal(drawPause({ typing: true, lastKey: 0, since: now, lastScroll: now - 10 }, now).pause, true);
});

test("the longest pause ends also while the user goes on scrolling", () => {
  const now = 100_000;
  assert.equal(drawPause({ typing: false, lastKey: 0, since: now - DRAW_PAUSE_MAX_MS, lastScroll: now - 10 }, now).pause, false);
  assert.deepEqual(drawPause({ typing: false, lastKey: 0, since: now - DRAW_PAUSE_MAX_MS + 50, lastScroll: now - 10 }, now), { pause: true, wait: 50 });
});

test("with a key and a scroll, the redraw waits for the later end", () => {
  const now = 100_000;
  // The key hold ends later.
  assert.deepEqual(drawPause({ typing: true, lastKey: now - 100, since: now, lastScroll: now - 100 }, now), { pause: true, wait: DRAW_PAUSE_KEY_MS - 100 });
  // The scroll hold ends later.
  assert.deepEqual(drawPause({ typing: true, lastKey: now - 900, since: now, lastScroll: now - 100 }, now), { pause: true, wait: DRAW_PAUSE_SCROLL_MS - 100 });
});

// Ticket a-message-that-starts-with-sudo-frees-a: which typed line frees a chat.
/** Whether an Enter after the chunks of keyboard data sent a line that starts with sudo. */
function sendsSudo(...chunks: string[]): boolean {
  let text = "";
  let sent = false;
  for (const chunk of chunks) {
    const line = sudoAfter(text, chunk);
    text = line.text;
    sent ||= line.sent;
  }
  return sent;
}

test("a typed or pasted line with the first word sudo counts at its Enter", () => {
  assert.ok(sendsSudo(..."sudo merge it", "\r"), "one key at a time");
  assert.ok(sendsSudo("sudo merge it\r"), "one chunk");
  assert.ok(sendsSudo("\x1b[200~sudo merge\rthe second line\x1b[201~", "\r"), "a paste of the user");
  assert.ok(sendsSudo("\x1b[200~merge it\x1b[201~", "\x15", "sudo", "\r"), "Ctrl+U empties the line first");
  assert.ok(sendsSudo("sudx", "\x7f", "o go", "\r"), "Backspace");
  assert.ok(sendsSudo("first\r", "  Sudo: go\r"), "the second line");
  assert.ok(sendsSudo("sudo go", "\n", "more", "\r"), "Ctrl+J makes a new line and sends nothing");
});

test("another word, another place and a line without Enter do not count", () => {
  for (const line of ["sudoku", "sudo-like tool", "please sudo", "sud o", "sudo.conf is wrong", ""]) assert.ok(!sendsSudo(...line, "\r"), line);
  assert.ok(!sendsSudo(..."sudo merge it"), "no Enter");
  assert.ok(!sendsSudo("sudo", "\x03", "\r"), "Ctrl+C");
  assert.ok(!sendsSudo("\x1b[200~hello\rsudo go\x1b[201~"), "a line of a paste");
  assert.ok(!sendsSudo("\x1b[200~hello\rsudo go\x1b[201~", "\r"), "the prompt starts with hello");
  assert.ok(!sendsSudo("hello", "\n", "sudo go", "\r"), "the second line of one prompt");
});

test("the line is empty after Enter and stays short", () => {
  assert.deepEqual(sudoAfter("sudo go", "\r"), { text: "", sent: true });
  assert.equal(sudoAfter("", "x".repeat(50_000)).text.length, 10_000);
});
