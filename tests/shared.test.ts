// Tests of the shared state of the windows (src/shared.ts, ticket remote-shared-state): the check of
// a `shared_load` reply, the board of every window (ticket every-window-shows-the-same-cards) and the times of the driver lease. Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalOrder, type BoardPatch, DRIVER_CLAIM_MS, droppedPlaces, mergePatch, nextPlace, parseShared, patchedBoard, SHARED_POLL_MS, type SharedApproval, unsavedPatch } from "../src/shared.ts";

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
  const none = { answered: {}, replies: {}, sent: {}, approvals: {} };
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

test("the board: a waiting approval needs its plan time, its click time and its place", () => {
  const full = { planTime: 7, at: 9, place: 1.5 };
  const entries = { full, more: { ...full, title: "x" }, "no-plan": { ...full, planTime: undefined }, "no-at": { ...full, at: "9" }, "no-place": { planTime: 7, at: 9 }, text: "x", list: [7, 9, 1], none: null };
  assert.deepEqual(boardOf("approvals", entries)?.approvals, { full, more: full });
  const patch: BoardPatch = { "d:\\p": { approvals: { full: null, next: { planTime: 8, at: 10, place: 2 } } } };
  assert.deepEqual(patchedBoard(parseShared({ board: { "d:\\p": { approvals: { full } } } }).board!, patch)["d:\\p"].approvals, { next: { planTime: 8, at: 10, place: 2 } }, "a patch writes the kind");
});

test("the start order of the approvals: by place, then by the click, then by the key", () => {
  const entry = (place: number, at: number): SharedApproval => ({ planTime: 7, at, place });
  const mixed: [string, SharedApproval][] = [["d", entry(2, 5)], ["c", entry(1, 9)], ["b", entry(2, 5)], ["a", entry(2, 6)], ["e", entry(0.5, 20)]];
  assert.deepEqual(approvalOrder(mixed).map(([key]) => key), ["e", "c", "b", "d", "a"]);
  assert.deepEqual(approvalOrder([...mixed].reverse()), approvalOrder(mixed), "every window gets the same order");
  assert.equal(nextPlace([]), 1);
  assert.equal(nextPlace(mixed.map(([, one]) => one)), 3);
});

test("a drop of a waiting approval changes only its own place", () => {
  const places = new Map([["a", 1], ["b", 2], ["c", 3]]);
  const after = (order: string[], dropped: string, from = places) => {
    const changed = droppedPlaces(from, order, dropped);
    const next = approvalOrder([...from].map(([key, place]) => [key, { planTime: 7, at: 9, place: changed.get(key) ?? place }] as const));
    assert.deepEqual(next.map(([key]) => key), order, "the places give the order of the drop");
    return Object.fromEntries(changed);
  };
  assert.deepEqual(after(["a", "c", "b"], "c"), { c: 1.5 }, "between two");
  assert.deepEqual(after(["c", "a", "b"], "c"), { c: 0 }, "the top");
  assert.deepEqual(after(["b", "c", "a"], "a"), { a: 4 }, "the end");
  assert.deepEqual(after(["a"], "a", new Map([["a", 1]])), { a: 1 }, "alone");
  const equal = new Map([["a", 1], ["b", 1], ["c", 2]]);
  assert.deepEqual(after(["a", "c", "b"], "c", equal), { b: 3 }, "no number between equal places: the project is numbered again");
  const near = new Map([["a", 1], ["b", 1 + Number.EPSILON], ["c", 5]]);
  assert.deepEqual(after(["a", "c", "b"], "c", near), { c: 2, b: 3 }, "no number is left between two neighbours");
  assert.deepEqual(Object.fromEntries(droppedPlaces(places, ["a", "b"], "z")), {}, "an unknown key changes nothing");
});

test("a change that waits for the host stands over a read of the board", () => {
  const sent = (at: number) => ({ modified: 7, at, auto: false });
  const board = parseShared({ board: { a: { sent: { x: sent(1), y: sent(2) } }, b: { sent: { z: sent(3) } } } }).board!;
  const patch: BoardPatch = { a: { sent: { x: null, w: sent(4) } } };
  assert.deepEqual(patchedBoard(board, patch), { a: { answered: {}, replies: {}, sent: { y: sent(2), w: sent(4) }, approvals: {} }, b: { answered: {}, replies: {}, sent: { z: sent(3) }, approvals: {} } });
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
