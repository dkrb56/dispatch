// Tests of the rules that decide what the window starts, sends or drops by itself
// (src/pollrules.ts, ticket the-rules-of-the-poll-move-out-of-main): the cases of each rule, and
// which costly question a rule does not ask. The source check reads src/main.ts as text.
// Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type ApprovalFacts, approvalHolds, type MergeWaitFacts, mergeWaits, queueRefused, type RefusedStart, type ReplyFacts, type ReplyStandFacts, replyStands, type RunTask, waitingReplies, workRuns } from "../src/pollrules.ts";

const MAIN = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** A question that the rule must not ask here. */
const never = (name: string) => () => assert.fail(`the rule asked: ${name}`);

// workRuns

const run = (state: string, workers: (string | null)[], more: Partial<NonNullable<RunTask["info"]>> = {}): RunTask => ({ workers: workers.map((one) => ({ state: one })), info: { state, report: null, ...more } });
const runs = (task: RunTask, held: (task: RunTask) => boolean = () => false) => workRuns([task], held).length === 1;

test("workRuns: only an approved or a working task counts", () => {
  for (const state of ["approved", "working"]) assert.equal(runs(run(state, ["working"])), true, state);
  for (const state of ["planning", "stopped", ""]) assert.equal(runs(run(state, ["working"]), never("held")), false, state);
  assert.equal(runs({ workers: [{ state: "working" }], info: null }, never("held")), false, "no info");
});

test("workRuns: a task without a worker counts until its report exists, but not a run of another computer", () => {
  assert.equal(runs(run("approved", []), never("held")), true);
  assert.equal(runs(run("approved", [], { report: {} }), never("held")), false, "with a report");
  assert.equal(runs(run("working", [], { elsewhere: true }), never("held")), false, "another computer");
  assert.equal(runs(run("working", ["working"], { elsewhere: true, report: {} })), true, "a worker here counts");
});

test("workRuns: a live and a blocked worker count, an ended run only when it keeps its place", () => {
  assert.equal(runs(run("working", ["working"]), never("held")), true);
  assert.equal(runs(run("working", ["done", "blocked"]), never("held")), true);
  for (const state of ["done", null]) {
    assert.equal(runs(run("working", [state]), () => true), true, `${state}, held`);
    assert.equal(runs(run("working", [state]), () => false), false, `${state}, not held`);
  }
});

test("workRuns: gives the same tasks in the same order", () => {
  const [a, b, c] = [run("working", ["done"]), run("planning", ["working"]), run("approved", [])];
  const found = workRuns([c, b, a], (task) => task === a);
  assert.equal(found.length, 2);
  assert.ok(found[0] === c && found[1] === a);
});

// replyStands

const standing: ReplyStandFacts = { state: "working", report: 5, lost: false, live: false, replyReport: 5 };

test("replyStands: a reply stands for the report that it answers", () => {
  assert.equal(replyStands(standing), true);
  assert.equal(replyStands({ ...standing, report: 6 }), false, "a newer report");
  assert.equal(replyStands({ ...standing, state: null }), false, "no info");
  assert.equal(replyStands({ ...standing, state: "stopped" }), false, "stopped");
  assert.equal(replyStands({ ...standing, live: true }), false, "a worker runs again");
});

test("replyStands: without a report only the Continue of a lost run stands", () => {
  const none = { ...standing, report: null, replyReport: 0 };
  assert.equal(replyStands({ ...none, lost: true }), true);
  assert.equal(replyStands(none), false, "the run is not lost");
  assert.equal(replyStands({ ...none, lost: true, replyReport: 5 }), false, "the answered report is gone");
});

// waitingReplies

const FOLDER = "local\nD:/dev/project";
const key = (name: string) => `${FOLDER}\n${name}`;
const fine: ReplyFacts = { stands: true, seen: 0, held: false };

/** `waitingReplies` with the replies of `queue` by key; each reply is its key. */
const waiting = (queue: Record<string, Partial<ReplyFacts>>, more: { readFailed?: boolean; reads?: { tasks: number; workers: number } } = {}) =>
  waitingReplies({
    folder: FOLDER, readFailed: false, reads: { tasks: 100, workers: 100 }, ...more,
    queue: Object.keys(queue).map((one) => [one, one] as const),
    look: (one, name) => {
      assert.equal(one, key(name), "only a reply of this project, with the name of its task");
      return { ...fine, ...queue[one] };
    },
  });

test("waitingReplies: a reply of another project stays and does not go", () => {
  assert.deepEqual(waiting({ "local\nD:/dev/other\na": {}, "local\nD:/dev/project/sub\na": {}, [key("a")]: {} }), { due: [key("a")], gone: [] });
});

test("waitingReplies: a reply that does not stand leaves the queue, also when it is held", () => {
  assert.deepEqual(waiting({ [key("a")]: { stands: false }, [key("b")]: { stands: false, held: true } }), { due: [], gone: [key("a"), key("b")] });
});

test("waitingReplies: a reply that is newer than one of the two lists is not dropped", () => {
  const queue = { [key("a")]: { stands: false, seen: 50 } };
  assert.deepEqual(waiting(queue, { reads: { tasks: 49, workers: 90 } }), { due: [], gone: [] }, "an older task list");
  assert.deepEqual(waiting(queue, { reads: { tasks: 90, workers: 49 } }), { due: [], gone: [] }, "an older worker list");
  assert.deepEqual(waiting(queue, { reads: { tasks: 50, workers: 90 } }), { due: [], gone: [key("a")] }, "lists of the same time");
});

test("waitingReplies: a held reply stays and does not go", () => {
  assert.deepEqual(waiting({ [key("a")]: { held: true } }), { due: [], gone: [] });
});

test("waitingReplies: several replies keep the order of the queue", () => {
  const queue = { [key("d")]: {}, [key("c")]: { stands: false }, [key("b")]: {}, [key("a")]: { stands: false } };
  assert.deepEqual(waiting(queue), { due: [key("d"), key("b")], gone: [key("c"), key("a")] });
});

test("waitingReplies: after a failed read nothing goes and nothing is dropped", () => {
  assert.deepEqual(waiting({ [key("a")]: {}, [key("b")]: { stands: false } }, { readFailed: true }), { due: [], gone: [] });
});

// queueRefused

const REFUSALS = ["branchRefusal", "mergeRefusal", "folderRefusal", "runRefusal"] as const;

/** `queueRefused` for a start whose error is `refusal`, and the questions that it asked. */
const refusedStart = (refusal: (typeof REFUSALS)[number] | null, more: Partial<RefusedStart> = {}) => {
  const asked: string[] = [];
  const ask = (name: (typeof REFUSALS)[number]) => () => {
    asked.push(name);
    return name === refusal;
  };
  const facts = { started: false, written: 7, branchRefusal: ask("branchRefusal"), mergeRefusal: ask("mergeRefusal"), folderRefusal: ask("folderRefusal"), runRefusal: ask("runRefusal"), ...more };
  return { planTime: queueRefused(facts), asked };
};

test("queueRefused: a start that went well, and a plan that was not written, ask nothing", () => {
  assert.deepEqual(refusedStart("runRefusal", { started: true }), { planTime: null, asked: [] });
  assert.deepEqual(refusedStart("runRefusal", { written: null }), { planTime: null, asked: [] });
});

test("queueRefused: each refusal queues the written plan, and no question after it is asked", () => {
  for (const [at, refusal] of REFUSALS.entries()) assert.deepEqual(refusedStart(refusal), { planTime: 7, asked: REFUSALS.slice(0, at + 1) }, refusal);
});

test("queueRefused: another error does not wait", () => {
  assert.deepEqual(refusedStart(null), { planTime: null, asked: [...REFUSALS] });
});

// approvalHolds

const approval: ApprovalFacts = { planTime: 5, approvedTime: 5, ready: true, changedFiles: false, busy: false, refused: false, otherRun: () => false };

test("approvalHolds: a free approval has no hold", () => {
  assert.deepEqual(approvalHolds(approval), { blocked: false, waits: false, refused: false });
});

test("approvalHolds: another plan time, no ready plan and changed files block it", () => {
  const blocked = { blocked: true, waits: false, refused: false };
  assert.deepEqual(approvalHolds({ ...approval, planTime: 6 }), blocked, "a newer plan");
  assert.deepEqual(approvalHolds({ ...approval, planTime: 4 }), blocked, "a list from before the decisions");
  assert.deepEqual(approvalHolds({ ...approval, ready: false }), blocked, "not ready");
  assert.deepEqual(approvalHolds({ ...approval, changedFiles: true }), blocked, "changed files");
});

test("approvalHolds: a click, a refusal and another run make it wait; only the refusal keeps its turn", () => {
  assert.deepEqual(approvalHolds({ ...approval, busy: true, otherRun: never("otherRun") }), { blocked: false, waits: true, refused: false }, "busy");
  assert.deepEqual(approvalHolds({ ...approval, refused: true }), { blocked: false, waits: true, refused: true }, "refused");
  assert.deepEqual(approvalHolds({ ...approval, otherRun: () => true }), { blocked: false, waits: true, refused: false }, "another run");
  assert.deepEqual(approvalHolds({ ...approval, busy: true, refused: true, otherRun: never("otherRun") }), { blocked: false, waits: true, refused: false }, "busy and refused");
  assert.deepEqual(approvalHolds({ ...approval, refused: true, otherRun: () => true }), { blocked: false, waits: true, refused: false }, "refused and another run");
});

// mergeWaits

const mergeInfo = { state: "working", report: {}, header: { state: "done", needs: "nothing" }, branch: { exists: true, merge: "" } };
const merge: MergeWaitFacts = { info: mergeInfo, live: false, open: () => false, queued: () => false, sending: () => false, picking: () => false };
const noQuestion = { open: never("open"), queued: never("queued"), sending: never("sending"), picking: never("picking") };

test("mergeWaits: a done report with a branch waits for Merge", () => {
  assert.equal(mergeWaits(merge), true);
});

test("mergeWaits: without a branch to merge or an ended run it asks no costly question", () => {
  const no = (info: MergeWaitFacts["info"], label: string) => assert.equal(mergeWaits({ ...merge, ...noQuestion, info }), false, label);
  no(null, "no info");
  no({ ...mergeInfo, branch: null }, "no branch");
  no({ ...mergeInfo, branch: undefined }, "no branch from an older host");
  no({ ...mergeInfo, branch: { exists: false, merge: "" } }, "the branch is gone");
  no({ ...mergeInfo, branch: { exists: true, merge: "done abc 1" } }, "merged");
  no({ ...mergeInfo, report: null, header: null }, "no report");
});

test("mergeWaits: a stopped task keeps its Merge without a done report", () => {
  assert.equal(mergeWaits({ ...merge, info: { ...mergeInfo, state: "stopped", report: null, header: null } }), true);
});

test("mergeWaits: an open plan or question, an answer on its way, a pick and a live worker hold it", () => {
  for (const name of ["open", "queued", "sending", "picking"] as const) assert.equal(mergeWaits({ ...merge, [name]: () => true }), false, name);
  assert.equal(mergeWaits({ ...merge, live: true }), false, "a live worker");
});

test("mergeWaits: a report that is not done, or that waits for a merge, holds it", () => {
  for (const state of ["needs-decision", "waiting", "failed"]) assert.equal(mergeWaits({ ...merge, info: { ...mergeInfo, header: { state, needs: "nothing" } } }), false, state);
  assert.equal(mergeWaits({ ...merge, info: { ...mergeInfo, header: null } }), false, "no header");
  const header = { state: "done", needs: "merge" };
  assert.equal(mergeWaits({ ...merge, info: { ...mergeInfo, header } }), false, "needs: merge");
  assert.equal(mergeWaits({ ...merge, info: { ...mergeInfo, state: "stopped", header } }), false, "needs: merge of a stopped task");
});

test("main.ts: each of the six functions asks its rule", () => {
  for (const name of ["waitingReplies", "replyStands", "queueRefused", "workRuns", "mergeWaits", "approvalHolds"]) {
    const start = MAIN.indexOf(`\nfunction ${name}(`);
    assert.ok(start >= 0, name);
    assert.ok(MAIN.slice(start, MAIN.indexOf("\n}\n", start)).includes(`${name}Rule(`), name);
  }
});
