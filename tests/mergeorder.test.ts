// Tests of the merge numbers (src/mergeorder.ts, ticket a-big-number-on-each-ticket-card-shows): the numbers
// on the ticket cards and in the Queue view, with the steps from the real rule (`takeOrder`).
// Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { mergePlaces, type MergeTask } from "../src/mergeorder.ts";
import { type MergeWaiter, type StepFacts, type StepMerge, takeOrder } from "../src/workstart.ts";

const task = (name: string, more: Partial<MergeTask> = {}): MergeTask => ({
  name, started: true, merged: false, merging: false, starting: false, working: false, finished: false, time: null, stage: "work", pending: [], asks: false, ...more,
});
const facts = (more: Partial<StepFacts> = {}): StepFacts => ({
  merging: null, runs: [], slots: 2, leased: null, night: false, auto: false, plain: false, autoMerge: true, gate: true, checkout: null, approvals: [], replies: [], starts: [], merges: [], ...more,
});
const waiting = (name: string, reportTime: number): StepMerge => ({ name, waits: true, state: "done", busy: false, tried: false, reportTime });
const approved = (name: string, at: number) => ({ task: name, at, blocked: false, waits: false });
/** The names in the order of their numbers; the numbers are 1, 2, 3 without a gap. */
const order = (tasks: MergeTask[], step: StepFacts = facts(), waiters: MergeWaiter[] = []): string[] => {
  const places = [...mergePlaces(tasks, takeOrder(step, waiters), step.order ?? [])].sort((a, b) => a[1].number - b[1].number);
  assert.deepEqual(places.map(([, place]) => place.number), places.map((_, at) => at + 1), "the numbers have no gap");
  return places.map(([name]) => name);
};

test("three started tasks get 1, 2 and 3 in the order in which Dispatch merges them", () => {
  const merges = [waiting("a", 30), waiting("b", 10), waiting("c", 20)];
  const tasks = merges.map((one) => task(one.name, { finished: true, time: one.reportTime }));
  assert.deepEqual(takeOrder(facts({ merges })).map((step) => step.task), ["b", "c", "a"], "the merges of Dispatch");
  assert.deepEqual(order(tasks, facts({ merges })), ["b", "c", "a"]);
});

test("a merged task has no number, and the others move up", () => {
  const merges = [waiting("a", 10), waiting("b", 20), waiting("c", 30)];
  const tasks = merges.map((one) => task(one.name, { finished: true, time: one.reportTime }));
  const merging = facts({ merging: "a", merges: merges.slice(1) });
  assert.deepEqual(order([{ ...tasks[0], merging: true }, tasks[1], tasks[2]], merging), ["a", "b", "c"], "the merge that runs now keeps 1");
  const after = [{ ...tasks[0], merged: true }, tasks[1], tasks[2]];
  assert.deepEqual(order(after, facts({ merges: merges.slice(1) })), ["b", "c"]);
  assert.equal(mergePlaces(after, [], []).get("a"), undefined);
});

test("a new order of the user changes the numbers", () => {
  const merges = [waiting("a", 10), waiting("b", 20)];
  const done = merges.map((one) => task(one.name, { finished: true, time: one.reportTime }));
  assert.deepEqual(order(done, facts({ merges })), ["a", "b"]);
  assert.deepEqual(order(done, facts({ merges, order: ["b", "a"] })), ["b", "a"]);
  const approvals = [approved("c", 1), approved("d", 2)];
  const plans = [task("c", { stage: "work" }), task("d", { stage: "work" })];
  assert.deepEqual(order(plans, facts({ approvals })), ["c", "d"]);
  assert.deepEqual(order(plans, facts({ approvals, order: ["d", "c"] })), ["d", "c"]);
  // Without auto-merge no step merges: the order of the user still counts.
  const off = facts({ autoMerge: false });
  assert.deepEqual(order(done, off), ["a", "b"]);
  assert.deepEqual(order(done, { ...off, order: ["b"] }), ["b", "a"]);
});

test("finished work comes first, then work that runs, then the waiting work in the order of the Queue, then the rest", () => {
  const tasks = [
    task("writes", { stage: "planning" }),
    task("ready", { stage: "plan", asks: true }),
    task("asks", { asks: true }),
    task("approved-2"),
    task("approved-1"),
    task("runs-late", { working: true, time: 200 }),
    task("runs-early", { working: true, time: 100 }),
    task("starts", { starting: true }),
    task("refused", { finished: true, time: 5, asks: true }),
    task("merges", { finished: true, time: 50 }),
    task("now", { finished: true, merging: true, time: 90 }),
  ];
  const step = facts({ merging: "now", runs: [{ task: "runs-early" }, { task: "runs-late" }], merges: [waiting("merges", 50), { ...waiting("refused", 5), tried: true }], approvals: [approved("approved-1", 1), approved("approved-2", 2)] });
  assert.deepEqual(order(tasks, step), ["now", "merges", "refused", "runs-early", "runs-late", "starts", "approved-1", "approved-2", "asks", "ready", "writes"]);
});

test("a start that the user put above a merge starts first, but the finished task has the smaller number", () => {
  const step = facts({ merges: [waiting("done", 10)], approvals: [approved("plan", 1)], order: ["plan", "done"] });
  assert.deepEqual(takeOrder(step).map((one) => one.task), ["plan", "done"]);
  assert.deepEqual(order([task("plan"), task("done", { finished: true, time: 10 })], step), ["done", "plan"]);
});

test("the Continue of a stopped run stands with the waiting work, and a check after a merge that runs with the running work", () => {
  const step = facts({ runs: [{ task: "held", held: true }, { task: "again" }], replies: [{ task: "held", at: 5, folder: null }], approvals: [approved("plan", 1)] });
  assert.deepEqual(order([task("plan"), task("held"), task("again", { working: true, time: 1 })], step), ["again", "held", "plan"]);
});

test("a task that waits for the user has its number and the mark", () => {
  const tasks = [
    task("asks", { asks: true }),
    task("merge-click", { finished: true, time: 1, asks: true }),
    task("runs", { working: true, time: 1 }),
    task("prompt", { working: true, time: 2, asks: true }),
  ];
  const places = mergePlaces(tasks, takeOrder(facts({ autoMerge: false })), []);
  assert.deepEqual(places.get("merge-click"), { number: 1, waitsForUser: true });
  assert.deepEqual(places.get("runs"), { number: 2, waitsForUser: false });
  assert.deepEqual(places.get("prompt"), { number: 3, waitsForUser: true });
  assert.deepEqual(places.get("asks"), { number: 4, waitsForUser: true });
});

test("no mark for a task that Dispatch takes by itself, for a merge that runs and for a start in flight", () => {
  const tasks = [task("auto", { finished: true, time: 1, asks: true }), task("now", { merging: true, asks: true }), task("starts", { starting: true, asks: true })];
  const places = mergePlaces(tasks, [{ kind: "merge", task: "auto" }], []);
  assert.deepEqual([...places.values()].map((place) => place.waitsForUser), [false, false, false]);
});

test("a ticket without a started task has no number", () => {
  const places = mergePlaces([task("closed", { started: false }), task("a")], [{ kind: "start", task: "gone", start: "queued" }], ["gone", "a"]);
  assert.deepEqual([...places], [["a", { number: 1, waitsForUser: false }]]);
  assert.equal(mergePlaces([], [], []).size, 0);
});

test("a task that waits for the merge of other tasks stands behind the last of them", () => {
  const tasks = [task("waits", { pending: ["runs", "plan"] }), task("asks", { asks: true }), task("plan", { stage: "plan", asks: true }), task("writes", { stage: "planning" }), task("runs", { working: true, time: 1 })];
  assert.deepEqual(order(tasks), ["runs", "asks", "plan", "waits", "writes"]);
  assert.deepEqual(order([task("x", { pending: ["y"] }), task("y", { pending: ["z"] }), task("z", { stage: "planning" })]), ["z", "y", "x"], "a chain");
  assert.deepEqual(order([task("x", { pending: ["y"] }), task("y", { pending: ["x"] })]), ["x", "y"], "a circle keeps its order");
  assert.deepEqual(order([task("x", { pending: ["merged", "not-started"] }), task("merged", { merged: true })]), ["x"], "only tasks with a number hold it");
  const step = facts({ merges: [waiting("m", 1)], approvals: [approved("a", 1)] });
  assert.deepEqual(order([task("w", { pending: ["m"] }), task("a"), task("m", { finished: true, time: 1 })], step, [{ task: "w", pending: ["m"] }]), ["m", "w", "a"], "its Continue comes after the merge and before each new start");
});

// Ticket dispatch-starts-the-groups-and-the-cards: the tasks that merge together with one test run.
test("the running group has the numbers 1, 2, 3 in its order, and the next merge stands behind it", () => {
  const merges = [waiting("a", 10), waiting("b", 20), waiting("c", 30), waiting("d", 5)];
  const tasks = merges.map((one) => task(one.name, { finished: true, time: one.reportTime }));
  const group = ["c", "a", "b"];
  const running = tasks.map((one) => (group.includes(one.name) ? { ...one, merging: true, mergeAt: group.indexOf(one.name) } : one));
  assert.deepEqual(order(running, facts({ merging: "c", mergeGroup: group, merges })), ["c", "a", "b", "d"]);
  // One merging task without a group, as from an older host.
  assert.deepEqual(order(tasks.map((one) => (one.name === "b" ? { ...one, merging: true } : one)), facts({ merging: "b", merges })), ["b", "d", "a", "c"]);
});
