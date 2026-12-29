// Tests of the shared state of the windows (src/shared.ts, ticket remote-shared-state): the check of
// a `shared_load` reply, the board of every window (ticket every-window-shows-the-same-cards) and the times of the driver lease. Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalOrder, type BoardPatch, DRIVER_CLAIM_MS, droppedPlaces, firstPatch, firstTask, fullOrder, mergePatch, nextPlace, numberChanges, parseShared, patchedBoard, queuePlaces, SHARED_POLL_MS, type SharedApproval, unsavedPatch } from "../src/shared.ts";

test("a full reply keeps the night mode of each project, and the old field `triage` of the host is not read", () => {
  const reply = { nights: { "d:\\p": true as const }, autonomous: { "d:\\q": true as const }, board: {} };
  assert.deepEqual(parseShared(reply), reply);
  assert.ok(!("triage" in parseShared({ ...reply, triage: { "d:\\p": { chat: "X", role: "r1" } } })));
});

test("a reply without fields gives no project in night mode", () => {
  for (const reply of [null, undefined, {}, "text", 3]) assert.deepEqual(parseShared(reply), { nights: {}, autonomous: {}, board: null }, String(reply));
});

test("night mode per project: only the boolean true is on, and the old switch of the PC counts no more", () => {
  assert.deepEqual(parseShared({ nights: { a: true, b: "true", c: 1, d: false, e: null } }).nights, { a: true });
  assert.deepEqual(parseShared({ nights: ["d:\\p"] }).nights, {}, "a list is no map");
  assert.deepEqual(parseShared({ nights: "d:\\p" }).nights, {}, "a text is no map");
  assert.deepEqual(parseShared({ night: true }).nights, {}, "the old switch turns no project on");
});

test("Fully autonomous per project: read as night mode, and an older host gives no project", () => {
  const state = parseShared({ nights: { a: true }, autonomous: { b: true, c: "true", d: false } });
  assert.deepEqual(state.autonomous, { b: true });
  assert.deepEqual(state.nights, { a: true }, "the two switches are apart");
  assert.deepEqual(parseShared({ autonomous: ["b"] }).autonomous, {}, "a list is no map");
  assert.deepEqual(parseShared({ nights: { a: true }, board: {} }).autonomous, {}, "an older host has no such field");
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
  assert.equal(parseShared({ nights: {} }).board, null, "the window keeps these facts itself");
  assert.equal(parseShared({ board: null }).board, null);
  for (const board of [{}, [], "text", 3]) assert.deepEqual(parseShared({ board }).board, {}, JSON.stringify(board));
  const none = { answered: {}, replies: {}, sent: {}, approvals: {}, places: {}, first: {}, rechecks: {}, numbers: {}, regates: {}, ranks: {}, conflicts: {}, messages: {} };
  assert.deepEqual(parseShared({ board: { a: null, b: { sent: [1], replies: "x" } } }).board, { a: none, b: none });
});

test("the board: an answered report keeps its questions, reply and workers", () => {
  const full = { ...RECORD, workers: ["w-1"], at: 9 };
  const entries = { full, "no-workers": { ...RECORD, at: 9 }, "no-at": RECORD, "no-time": { questions: [], at: 9 }, "no-questions": { modified: 7, at: 9 }, text: "x", none: null };
  assert.deepEqual(boardOf("answered", entries)?.answered, { full, "no-workers": { ...RECORD, at: 9 } });
  const broken = { bad: { modified: 7, questions: [{ number: "1" }, RECORD.questions[0]], workers: [1], at: 9 } };
  assert.deepEqual(boardOf("answered", broken)?.answered, { bad: { modified: 7, questions: RECORD.questions, reply: "", at: 9 } }, "a broken question and a broken worker list go, the record stays");
  // Ticket an-answer-stays-given-when-its-run-loses: the workers from before the answer stay on the board too.
  const kept = { ...full, given: ["w-0"] };
  assert.deepEqual(boardOf("answered", { kept })?.answered, { kept });
  assert.deepEqual(boardOf("answered", { kept: { ...kept, given: [1] } })?.answered, { kept: full }, "a broken list goes");
  // Ticket fully-autonomous-answers-every-question: the count of the replies in the words of Dispatch.
  assert.deepEqual(boardOf("answered", { kept: { ...kept, alone: 2 } })?.answered, { kept: { ...kept, alone: 2 } });
  assert.deepEqual(boardOf("answered", { kept: { ...kept, alone: "2" } })?.answered, { kept }, "a broken count goes");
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

// Ticket the-user-sets-the-order-of-the-queue-by: one order of the user per project.
test("the places of the user survive a write and a new read, and every window gets the same order", () => {
  const patch: BoardPatch = { "d:\\p": { places: { b: { place: 1, at: 5 }, a: { place: 2, at: 5 }, c: { place: 1.5, at: 6 } } } };
  // The host stores the patch as JSON; after a restart a window reads it from there.
  const stored = JSON.parse(JSON.stringify(patchedBoard({}, patch)));
  const other = JSON.parse(JSON.stringify(patchedBoard({}, { "d:\\p": { places: Object.fromEntries(Object.entries(patch["d:\\p"].places!).reverse()) } })));
  for (const board of [stored, other]) {
    const places = parseShared({ board }).board!["d:\\p"].places;
    assert.deepEqual(places, patch["d:\\p"].places);
    assert.deepEqual(approvalOrder(Object.entries(places)).map(([name]) => name), ["b", "c", "a"]);
  }
  assert.deepEqual(approvalOrder([["y", { place: 1, at: 2 }], ["x", { place: 1, at: 2 }], ["z", { place: 1, at: 1 }]]).map(([name]) => name), ["z", "x", "y"], "equal places: the time, then the name");
  assert.deepEqual(boardOf("places", { a: { place: 1 }, b: { place: "1", at: 2 }, c: null, d: { place: 3, at: 4 } })?.places, { d: { place: 3, at: 4 } }, "a broken entry has no place");
  const gone = patchedBoard(parseShared({ board: stored }).board!, { "d:\\p": { places: { b: null } } });
  assert.deepEqual(Object.keys(gone["d:\\p"].places).sort(), ["a", "c"], "the place of a finished task goes away");
});

// Ticket a-button-do-this-first-moves-a-task-to: one task of a project goes before every other one.
test("the first task: the newest mark counts, and the mark survives a write and a new read of the board", () => {
  const places = { a: { place: 1, at: 5 }, b: { place: 2, at: 5 } };
  const written = patchedBoard({}, { "d:\\p": { places, first: { b: { at: 9 } } } });
  // The host stores the board as JSON; after a restart a window reads it from there.
  const board = parseShared({ board: JSON.parse(JSON.stringify(written)) }).board!["d:\\p"];
  assert.deepEqual(board.first, { b: { at: 9 } });
  assert.deepEqual(board.places, places, "the mark leaves the places alone");
  assert.equal(firstTask(Object.entries(board.first)), "b");
  assert.deepEqual(boardOf("first", { a: { at: "9" }, b: {}, c: null, d: 4, e: { at: 3, more: 1 } })?.first, { e: { at: 3 } }, "a broken mark is none");
  assert.equal(firstTask([]), null);
  const two: [string, { at: number }][] = [["old", { at: 1 }], ["z", { at: 7 }], ["m", { at: 7 }]];
  assert.equal(firstTask(two), "m", "two windows at the same time: the name decides");
  assert.equal(firstTask([...two].reverse()), "m", "every window has the same first task");
});

test("the first task: a new mark replaces the old one, and a second click takes the mark away", () => {
  const project = "d:\\p";
  const places = { a: { place: 1, at: 5 }, b: { place: 2, at: 5 } };
  const click = (board: ReturnType<typeof patchedBoard>, name: string, now: number) => patchedBoard(board, { [project]: { first: firstPatch(Object.entries(board[project].first), name, now) } });
  const old = patchedBoard({}, { [project]: { places } });
  const one = click(old, "b", 10);
  assert.deepEqual(one[project].first, { b: { at: 10 } });
  const other = click(one, "a", 11);
  assert.deepEqual(other[project].first, { a: { at: 11 } }, "only one task has the mark");
  assert.deepEqual(click(other, "a", 12), old, "the board is as before the first click, with the old places");
  assert.deepEqual(Object.keys(firstPatch([["b", { at: 10 }]], "a", 11)), ["a", "b"], "the new mark is written first, so no window sees a moment without one");
  // Two windows clicked at the same time: two marks stand until the next click.
  const race: [string, { at: number }][] = [["a", { at: 20 }], ["b", { at: 21 }]];
  assert.deepEqual(firstPatch(race, "b", 22), { a: null, b: null }, "off: the older mark does not come up");
  assert.deepEqual(firstPatch(race, "a", 22), { a: { at: 22 }, b: null }, "the task with the hidden mark gets the first place");
});

test("a drop keeps the places of the hidden tasks", () => {
  const places = new Map([["a", 1], ["works", 2], ["asks", 2.5], ["b", 3], ["last", 9]]);
  assert.deepEqual(fullOrder(["a", "b"], places), ["a", "works", "asks", "b", "last"]);
  assert.deepEqual(fullOrder(["new", "a", "b"], places), ["new", "a", "works", "asks", "b", "last"], "a shown task without a place");
  assert.deepEqual(fullOrder(["x", "y"], new Map()), ["x", "y"]);
});

test("the first drop fixes the order that the user saw, a later one writes one place", () => {
  const first = queuePlaces(new Map(), ["c", "a", "b"], "c");
  assert.deepEqual(Object.fromEntries(first), { c: 1, a: 2, b: 3 });
  assert.deepEqual(Object.fromEntries(queuePlaces(first, ["c", "b", "a"], "b")), { b: 1.5 });
  assert.deepEqual(Object.fromEntries(queuePlaces(first, ["c", "b", "new", "a"], "b")), { b: 2, new: 3, a: 4 }, "a task without a place: the whole order again");
  assert.deepEqual(Object.fromEntries(queuePlaces(first, ["c", "a"], "z")), {}, "an unknown name changes nothing");
});

test("the board: a new check run needs its report time, its write time and its count", () => {
  const full = { report: 7, at: 9, count: 2, after: ["t-2"] };
  const entries = { full, names: { ...full, after: ["t-2", 3, null] }, "no-names": { ...full, after: "t-2" }, "no-report": { ...full, report: undefined }, "no-at": { ...full, at: "9" }, "no-count": { ...full, count: null }, text: "x", none: null };
  assert.deepEqual(boardOf("rechecks", entries)?.rechecks, { full, names: full, "no-names": { ...full, after: [] } });
  const patch: BoardPatch = { "d:\\p": { rechecks: { full: null, next: { ...full, count: 3 } } } };
  assert.deepEqual(patchedBoard(parseShared({ board: { "d:\\p": { rechecks: { full } } } }).board!, patch)["d:\\p"].rechecks, { next: { ...full, count: 3 } }, "a patch writes the kind");
});

// Ticket the-host-keeps-the-re-gate-the-old-gate: the facts of a merge for every window.
test("the board: a re-gate needs its commit and its time, and a broken old refusal leaves the commit", () => {
  const full = { head: "abc", at: 9, old: { error: "refused", logTime: 8, choice: true } };
  const bare = { head: "abc", at: 9 };
  const entries = { full, bare, "no-choice": { ...full, old: { error: "refused", logTime: 8 } }, "no-log-time": { ...full, old: { error: "refused" } }, "no-error": { ...full, old: { logTime: 8 } }, "text-old": { ...full, old: "x" }, "no-head": { ...full, head: 3 }, "no-at": { ...full, at: "9" }, text: "x", none: null };
  assert.deepEqual(boardOf("regates", entries)?.regates, { full, bare, "no-choice": { ...full, old: { ...full.old, choice: false } }, "no-log-time": bare, "no-error": bare, "text-old": bare });
  const patch: BoardPatch = { "d:\\p": { regates: { full: null, next: bare } } };
  assert.deepEqual(patchedBoard(parseShared({ board: { "d:\\p": { regates: { full } } } }).board!, patch)["d:\\p"].regates, { next: bare }, "a patch writes the kind");
});

test("the board: the place of a running merge needs its rank and its time", () => {
  const full = { rank: 0, at: 9 };
  const entries = { full, "no-rank": { at: 9 }, "text-rank": { rank: "1", at: 9 }, "no-at": { rank: 1 }, text: "x", none: null };
  assert.deepEqual(boardOf("ranks", entries)?.ranks, { full });
  const patch: BoardPatch = { "d:\\p": { ranks: { full: null, next: { rank: 1, at: 10 } } } };
  assert.deepEqual(patchedBoard(parseShared({ board: { "d:\\p": { ranks: { full } } } }).board!, patch)["d:\\p"].ranks, { next: { rank: 1, at: 10 } }, "a patch writes the kind");
});

test("the board: a conflict follow-up needs its two commits and its two times", () => {
  const full = { base: "b1", branch: "c1", modified: 7, at: 9 };
  const entries = { full, "no-base": { ...full, base: undefined }, "no-branch": { ...full, branch: 1 }, "no-modified": { ...full, modified: "7" }, "no-at": { ...full, at: null }, text: "x", none: null };
  assert.deepEqual(boardOf("conflicts", entries)?.conflicts, { full });
  const patch: BoardPatch = { "d:\\p": { conflicts: { full: null, next: { ...full, base: "b2" } } } };
  assert.deepEqual(patchedBoard(parseShared({ board: { "d:\\p": { conflicts: { full } } } }).board!, patch)["d:\\p"].conflicts, { next: { ...full, base: "b2" } }, "a patch writes the kind");
});

// Ticket the-phone-shows-the-merge-number-of-each: the driving window writes the merge numbers for the phone page.
test("the board: a merge number needs its number and its write time", () => {
  const full = { number: 2, waits: true, at: 9 };
  const entries = { full, "no-waits": { number: 1, at: 9 }, "no-number": { waits: true, at: 9 }, "no-at": { number: 1, waits: false }, "text-number": { ...full, number: "2" }, text: "x", none: null };
  assert.deepEqual(boardOf("numbers", entries)?.numbers, { full, "no-waits": { number: 1, waits: false, at: 9 } });
  const patch: BoardPatch = { "d:\\p": { numbers: { full: null, next: { number: 1, waits: false, at: 10 } } } };
  assert.deepEqual(patchedBoard(parseShared({ board: { "d:\\p": { numbers: { full } } } }).board!, patch)["d:\\p"].numbers, { next: { number: 1, waits: false, at: 10 } }, "a patch writes the kind");
});

test("the merge numbers: only a changed entry is written, and equal numbers write nothing", () => {
  const place = (number: number, waitsForUser = false) => ({ number, waitsForUser });
  const first = numberChanges([], new Map([["a", place(1)], ["b", place(2, true)]]), 5);
  assert.deepEqual(first, { a: { number: 1, waits: false, at: 5 }, b: { number: 2, waits: true, at: 5 } });
  const stored = Object.entries(first) as [string, { number: number; waits: boolean; at: number }][];
  assert.deepEqual(numberChanges(stored, new Map([["b", place(2, true)], ["a", place(1)]]), 99), {}, "a later time and another order are no change");
  assert.deepEqual(numberChanges(stored, new Map([["a", place(1, true)], ["b", place(2, true)]]), 6), { a: { number: 1, waits: true, at: 6 } }, "the mark counts");
  assert.deepEqual(numberChanges(stored, new Map([["b", place(1, true)]]), 7), { b: { number: 1, waits: true, at: 7 }, a: null }, "a task without a number loses its entry");
});

test("the board: a message to a run keeps its state, and a broken one goes", () => {
  const waits = { text: "Stop that test.", at: 9, job: "a1", run: "work", mark: "abcdefghkm" };
  const taken = { ...waits, takenAt: 12 };
  const back = { ...waits, mark: "", back: "The run ended." };
  const entries = { waits, taken, back, "odd-fields": { ...waits, takenAt: "x", back: 3 }, "no-at": { ...waits, at: undefined }, "no-job": { ...waits, job: 1 }, "no-run": { ...waits, run: "chat" }, "no-mark": { ...waits, mark: null }, "no-text": { ...waits, text: null }, none: null };
  assert.deepEqual(boardOf("messages", entries)?.messages, { waits, taken, back, "odd-fields": waits });
  const patch: BoardPatch = { "d:\\p": { messages: { waits: null } } };
  assert.deepEqual(patchedBoard(parseShared({ board: { "d:\\p": { messages: { waits, back } } } }).board!, patch)["d:\\p"].messages, { back }, "a patch writes the kind");
});

test("a change that waits for the host stands over a read of the board", () => {
  const sent = (at: number) => ({ modified: 7, at, auto: false });
  const board = parseShared({ board: { a: { sent: { x: sent(1), y: sent(2) } }, b: { sent: { z: sent(3) } } } }).board!;
  const patch: BoardPatch = { a: { sent: { x: null, w: sent(4) } } };
  assert.deepEqual(patchedBoard(board, patch), { a: { answered: {}, replies: {}, sent: { y: sent(2), w: sent(4) }, approvals: {}, places: {}, first: {}, rechecks: {}, numbers: {}, regates: {}, ranks: {}, conflicts: {}, messages: {} }, b: { answered: {}, replies: {}, sent: { z: sent(3) }, approvals: {}, places: {}, first: {}, rechecks: {}, numbers: {}, regates: {}, ranks: {}, conflicts: {}, messages: {} } });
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
