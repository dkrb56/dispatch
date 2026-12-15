// Tests of the task lists that the host pushes to the window (src/taskpush.ts, ticket
// the-window-takes-the-messages-of-the): a full push, a change push on the right and on a wrong
// base, an error push, the poll reads of an idle run of 60 s on a fake clock, and the watch list.
// Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyPush, type KeptPush, POLL_READ_MS, PUSH_SAFETY_MS, type PushResult, type TaskPush, taskReadDue, watchChanged } from "../src/taskpush.ts";

interface Task {
  name: string;
  state: string;
}

interface List {
  tasks: Task[];
  dirty: string[];
}

const full: TaskPush<List> = { cwd: "d:/p", seq: 1, base: null, age: 12, list: { tasks: [{ name: "a", state: "plan" }, { name: "b", state: "work" }], dirty: [] } };

/** The kept push after `result`, as the window keeps it. */
function keep(result: PushResult<List>): KeptPush<List> {
  assert.notEqual(result.kind, "read-again");
  return result.kind === "list" ? { seq: result.seq, reply: result.reply } : { seq: (result as { seq: number }).seq, reply: null };
}

test("a full push gives its list and its number", () => {
  const result = applyPush(undefined, full);
  assert.deepEqual(result, { kind: "list", seq: 1, reply: full.list });
});

test("a change push on the right base gives the merged list in the order of names", () => {
  const kept = keep(applyPush(undefined, full));
  const change: TaskPush<List> = { cwd: "d:/p", seq: 2, base: 1, age: 3, names: ["c", "b", "a"], tasks: [{ name: "c", state: "new" }, { name: "b", state: "done" }], rest: { dirty: ["x.ts"] } };
  const result = applyPush(kept, change);
  assert.deepEqual(result, {
    kind: "list",
    seq: 2,
    reply: { dirty: ["x.ts"], tasks: [{ name: "c", state: "new" }, { name: "b", state: "done" }, { name: "a", state: "plan" }] },
  });
});

test("a change push leaves out a task that is gone from names", () => {
  const kept = keep(applyPush(undefined, full));
  const result = applyPush(kept, { cwd: "d:/p", seq: 2, base: 1, age: 0, names: ["b"], tasks: [], rest: { dirty: [] } });
  assert.deepEqual(result, { kind: "list", seq: 2, reply: { dirty: [], tasks: [{ name: "b", state: "work" }] } });
});

test("a change push on a wrong base gives read again", () => {
  const kept = keep(applyPush(undefined, full));
  const result = applyPush(kept, { cwd: "d:/p", seq: 4, base: 3, age: 0, names: ["a"], tasks: [], rest: { dirty: [] } });
  assert.deepEqual(result, { kind: "read-again" });
});

test("a change push with no kept push, or after an error push, gives read again", () => {
  const change: TaskPush<List> = { cwd: "d:/p", seq: 2, base: 1, age: 0, names: ["a"], tasks: [], rest: { dirty: [] } };
  assert.deepEqual(applyPush(undefined, change), { kind: "read-again" });
  assert.deepEqual(applyPush({ seq: 1, reply: null }, change), { kind: "read-again" });
});

test("a change push with a name that the window does not know gives read again", () => {
  const kept = keep(applyPush(undefined, full));
  const result = applyPush(kept, { cwd: "d:/p", seq: 2, base: 1, age: 0, names: ["a", "z"], tasks: [], rest: { dirty: [] } });
  assert.deepEqual(result, { kind: "read-again" });
});

test("an error push gives the error and its number", () => {
  const kept = keep(applyPush(undefined, full));
  const result = applyPush(kept, { cwd: "d:/p", seq: 2, base: null, age: 0, error: "no project" });
  assert.deepEqual(result, { kind: "error", seq: 2, error: "no project" });
});

/**
 * An idle run of 60 s: the poll rounds at 0, 5, …, 55 s, and the pushes of `pushes` (time, cwd)
 * before the round of the same time. Gives the times of the task reads of each project. A read
 * sets the time of the last list like `taskReadTimes`; a push sets it to its time and keeps it.
 */
function idleRun(hostPushes: boolean, cwds: string[], pushes: [number, string][]): Map<string, number[]> {
  const kept = new Map<string, KeptPush<List>>();
  const lastList = new Map<string, number>();
  const reads = new Map<string, number[]>(cwds.map((cwd) => [cwd, []]));
  for (let now = 0; now < 60_000; now += POLL_READ_MS) {
    for (const [at, cwd] of pushes) {
      if (at !== now) continue;
      const result = applyPush(kept.get(cwd), { ...full, cwd, seq: (kept.get(cwd)?.seq ?? 0) + 1, age: 0 });
      kept.set(cwd, keep(result));
      lastList.set(cwd, now);
    }
    for (const cwd of cwds) {
      if (!taskReadDue({ pushes: hostPushes, known: kept.has(cwd), lastList: lastList.get(cwd) }, now)) continue;
      reads.get(cwd)!.push(now);
      lastList.set(cwd, now);
    }
  }
  return reads;
}

test("idle 60 s with a pushing host: one task read per project, at 30 s", () => {
  const reads = idleRun(true, ["d:/p", "d:/q"], [[0, "d:/p"], [0, "d:/q"]]);
  assert.deepEqual(reads.get("d:/p"), [PUSH_SAFETY_MS]);
  assert.deepEqual(reads.get("d:/q"), [PUSH_SAFETY_MS]);
});

test("a push at 20 s moves the safety read of that project to 50 s", () => {
  const reads = idleRun(true, ["d:/p", "d:/q"], [[0, "d:/p"], [0, "d:/q"], [20_000, "d:/p"]]);
  assert.deepEqual(reads.get("d:/p"), [50_000]);
  assert.deepEqual(reads.get("d:/q"), [30_000]);
});

test("idle 60 s with a host without push: a task read in each round", () => {
  const reads = idleRun(false, ["d:/p", "d:/q"], [[0, "d:/p"], [0, "d:/q"]]);
  assert.equal(reads.get("d:/p")!.length, 12);
  assert.equal(reads.get("d:/q")!.length, 12);
});

test("a project with no push yet (connect, reconnect) reads in each round", () => {
  const reads = idleRun(true, ["d:/p"], []);
  assert.equal(reads.get("d:/p")!.length, 12);
  assert.equal(taskReadDue({ pushes: true, known: true, lastList: undefined }, 0), true);
});

test("the watch list goes out only when the set of folders changed", () => {
  assert.equal(watchChanged(undefined, []), true);
  assert.equal(watchChanged(undefined, ["d:/p"]), true);
  assert.equal(watchChanged(["d:/p", "d:/q"], ["d:/q", "d:/p"]), false);
  assert.equal(watchChanged(["d:/p", "d:/q"], ["d:/q", "d:/p", "d:/p"]), false);
  assert.equal(watchChanged(["d:/p"], ["d:/p", "d:/q"]), true);
  assert.equal(watchChanged(["d:/p", "d:/q"], ["d:/p"]), true);
  assert.equal(watchChanged(["d:/p"], ["d:/q"]), true);
  assert.equal(watchChanged([], []), false);
});
