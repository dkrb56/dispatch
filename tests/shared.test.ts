// Tests of the shared state of the windows (src/shared.ts, ticket remote-shared-state): the check of
// a `shared_load` reply, the board of every window (ticket every-window-shows-the-same-cards) and the times of the driver lease. Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { type BoardPatch, DRIVER_CLAIM_MS, mergePatch, parseShared, patchedBoard, SHARED_POLL_MS, unsavedPatch } from "../src/shared.ts";

test("a full reply keeps the night mode of each project and each triage chat", () => {
  const reply = { nights: { "d:\\p": true as const }, triage: { "d:\\p": { chat: "X", role: "r1" }, "d:\\q": { chat: "Y", role: null } }, board: {} };
  assert.deepEqual(parseShared(reply), reply);
});

test("a reply without fields gives no project in night mode and no chat", () => {
  for (const reply of [null, undefined, {}, "text", 3]) assert.deepEqual(parseShared(reply), { nights: {}, triage: {}, board: null }, String(reply));
});

test("night mode per project: only the boolean true is on, and the old switch of the PC counts no more", () => {
  assert.deepEqual(parseShared({ nights: { a: true, b: "true", c: 1, d: false, e: null } }).nights, { a: true });
  assert.deepEqual(parseShared({ nights: ["d:\\p"] }).nights, {}, "a list is no map");
  assert.deepEqual(parseShared({ nights: "d:\\p" }).nights, {}, "a text is no map");
  assert.deepEqual(parseShared({ night: true }).nights, {}, "the old switch turns no project on");
});

test("a broken record is dropped and a missing role is null", () => {
  const reply = { night: false, triage: { a: { role: "r" }, b: null, c: "X", d: { chat: 4 }, e: { chat: "E" }, f: { chat: "F", role: 7 } } };
  assert.deepEqual(parseShared(reply).triage, { e: { chat: "E", role: null }, f: { chat: "F", role: null } });
  assert.deepEqual(parseShared({ triage: [] }).triage, {}, "a list is no record object");
});

test("a claim of the lease waits less than one poll", () => {
  assert.equal(SHARED_POLL_MS, 5000);
  assert.equal(DRIVER_CLAIM_MS, 2000);
  assert.ok(DRIVER_CLAIM_MS < SHARED_POLL_MS);
});

/** The board of one project in a reply, with entries of one kind. */
const boardOf = (kind: string, entries: unknown) => parseShared({ board: { "d:\\p": { [kind]: entries } } }).board?.["d:\\p"];
const RECORD = { modified: 7, questions: [{ number: 1, text: "Keep it?", options: ["Yes", "No"], answer: "Yes" }], reply: "Answer to question 1: Yes" };

test("the board of an older host is null, and a broken board has no entries", () => {
  assert.equal(parseShared({ nights: {}, triage: {} }).board, null, "the window keeps these facts itself");
  assert.equal(parseShared({ board: null }).board, null);
  for (const board of [{}, [], "text", 3]) assert.deepEqual(parseShared({ board }).board, {}, JSON.stringify(board));
  const none = { answered: {}, replies: {}, sent: {} };
  assert.deepEqual(parseShared({ board: { a: null, b: { sent: [1], replies: "x" } } }).board, { a: none, b: none });
});

test("the board: an answered report keeps its questions, reply and workers", () => {
  const full = { ...RECORD, workers: ["w-1"], at: 9 };
  const entries = { full, "no-workers": { ...RECORD, at: 9 }, "no-at": RECORD, "no-time": { questions: [], at: 9 }, "no-questions": { modified: 7, at: 9 }, text: "x", none: null };
  assert.deepEqual(boardOf("answered", entries)?.answered, { full, "no-workers": { ...RECORD, at: 9 } });
  const broken = { bad: { modified: 7, questions: [{ number: "1" }, RECORD.questions[0]], workers: [1], at: 9 } };
  assert.deepEqual(boardOf("answered", broken)?.answered, { bad: { modified: 7, questions: RECORD.questions, reply: "", at: 9 } }, "a broken question and a broken worker list go, the record stays");
});

test("the board: a waiting reply needs its record, its texts and its time", () => {
  const full = { record: RECORD, text: "Answer to question 1: Yes", line: "The user answered t-1", at: 9 };
  const entries = { full, "no-at": { ...full, at: undefined }, "no-text": { ...full, text: 1 }, "no-line": { ...full, line: undefined }, "no-record": { ...full, record: { modified: "7" } }, none: null };
  assert.deepEqual(boardOf("replies", entries)?.replies, { full });
});

test("the board: a reply that went out keeps its time and the words of a merge message", () => {
  const entries = { a: { modified: 7, at: 9, auto: true }, b: { modified: 7, at: 9, auto: false, message: "go" }, "no-at": { modified: 7, auto: true }, "no-time": { at: 9 }, c: { modified: 7, at: 9, auto: "yes", message: 3 } };
  assert.deepEqual(boardOf("sent", entries)?.sent, { a: { modified: 7, at: 9, auto: true }, b: { modified: 7, at: 9, auto: false, message: "go" }, c: { modified: 7, at: 9, auto: false } });
});

test("a change that waits for the host stands over a read of the board", () => {
  const sent = (at: number) => ({ modified: 7, at, auto: false });
  const board = parseShared({ board: { a: { sent: { x: sent(1), y: sent(2) } }, b: { sent: { z: sent(3) } } } }).board!;
  const patch: BoardPatch = { a: { sent: { x: null, w: sent(4) } } };
  assert.deepEqual(patchedBoard(board, patch), { a: { answered: {}, replies: {}, sent: { y: sent(2), w: sent(4) } }, b: { answered: {}, replies: {}, sent: { z: sent(3) } } });
  assert.deepEqual(board.a.sent, { x: sent(1), y: sent(2) }, "the read board stays as it is");
});

test("the host took a write: only the entries that changed since stay to be saved", () => {
  const sent = (at: number) => ({ modified: 7, at, auto: false });
  const first: BoardPatch = { a: { sent: { x: sent(1), y: null } } };
  assert.equal(unsavedPatch(first, first), null);
  const change: BoardPatch = { a: { sent: { x: null }, answered: { x: { ...RECORD, at: 2 } } }, b: { sent: { z: sent(3) } } };
  assert.deepEqual(unsavedPatch(mergePatch(first, change), first), change);
  assert.deepEqual(first, { a: { sent: { x: sent(1), y: null } } }, "the first patch stays as it is");
});
