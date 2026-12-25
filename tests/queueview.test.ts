// Tests of the Queue view (src/queueview.ts, ticket a-queue-view-shows-the-order-of-all): the case of the
// ticket with the order from the real rule (`takeOrder`), and one test per kind of line. Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AttentionKind } from "../src/attention.ts";
import { type QueueFacts, type QueueGroup, type QueueTask, queueView } from "../src/queueview.ts";
import { type RunFacts, usualTimes } from "../src/queuetimes.ts";
import type { FolderWork, WaitFacts } from "../src/waitreason.ts";
import { type Step, type StepFacts, takeOrder } from "../src/workstart.ts";

const NONE: WaitFacts = { editing: null, dirty: [] };
const queued = (name: string, title: string, more: Partial<QueueTask> = {}): QueueTask => ({
  name, title, use: null, facts: NONE, approved: false, reply: false, merges: [], attention: null, failed: false, planning: false, status: { kind: "done", text: "" }, run: null, command: null, ...more,
});
/** A fixed clock: the tests run at 00:20 of day 1, and a minute is a number. */
const MINUTE = 60_000;
const at = (minutes: number) => 24 * 60 * MINUTE + minutes * MINUTE;
const NOW = at(20);
const clock = (millis: number, date: boolean) => `${date ? `day ${Math.floor(millis / MINUTE / 1440)} ` : ""}${new Date(millis).toISOString().slice(11, 16)}`;
const facts = (tasks: QueueTask[], more: Partial<QueueFacts> = {}): QueueFacts => ({
  folders: 2, fullRun: false, order: [], userOrder: [], first: null, numbers: new Map(), tasks, now: NOW, usual: { plan: null, work: null }, lastMerge: null, mergeFolder: false, clock, ...more,
});
const start = (task: string): Step => ({ kind: "start", task, start: "queued" });
const group = (view: { groups: QueueGroup[] }, id: QueueGroup["id"]) => view.groups.find((one) => one.id === id);
const short = (made: QueueGroup | undefined) => made?.lines.map((line) => [line.place, line.task, line.title, line.wait]);

test("the case of the ticket: a work run, a merge check, an answer and two approvals stand in the order of Dispatch", () => {
  const step: StepFacts = {
    merging: "t-merge", runs: [{ task: "t-run" }], slots: 2, leased: null, night: false, auto: false, plain: false, autoMerge: false, gate: true, checkout: null,
    approvals: [{ task: "t-plan-a", at: 1, blocked: false, waits: false }, { task: "t-plan-b", at: 3, blocked: false, waits: false }],
    replies: [{ task: "t-answer", at: 2, folder: "t-run" }],
    starts: [], merges: [],
  };
  const held: WaitFacts = { ...NONE, merging: "Fix the slow start" };
  const view = queueView(facts([
    queued("t-plan-b", "Remove the old page", { approved: true, facts: held }),
    queued("t-answer", "Show the user name", { reply: true, facts: held }),
    queued("t-plan-a", "Sort the list", { approved: true, facts: held }),
    queued("t-merge", "Fix the slow start", { use: { folder: 2, work: "merge" } }),
    queued("t-run", "Add the export button", { use: { folder: 1, work: "work" } }),
  ], { order: takeOrder(step) }));
  assert.deepEqual(view.groups.map((one) => one.title), ["Work folders", "Next, in this order"]);
  assert.deepEqual(short(group(view, "folders")), [
    ["Folder 1", "t-run", "Add the export button", "Its work run works now."],
    ["Folder 2", "t-merge", "Fix the slow start", "Its merge runs now, with the check before it."],
  ]);
  assert.deepEqual(short(group(view, "order")), [
    ["", "t-answer", "Show the user name", "Your answers wait for the merge of Fix the slow start."],
    ["", "t-plan-a", "Sort the list", "Waits for the merge of Fix the slow start."],
    ["", "t-plan-b", "Remove the old page", "Waits for the merge of Fix the slow start."],
  ]);
  assert.equal(group(view, "order")?.note, "The order as if the work folders were free now. It can change. Drag a line to change the order.");
  assert.equal(view.count, 3);
  assert.equal(view.notice, "");
});

test("an answer whose own folder is in use takes the free folder, in its place in the order (ticket a-waiting-answer-goes-out-in-any-free)", () => {
  const step: StepFacts = {
    merging: null, runs: [{ task: "t-run" }], slots: 2, leased: null, night: false, auto: false, plain: false, autoMerge: false, gate: false, checkout: null,
    approvals: [{ task: "t-late", at: 3, blocked: false, waits: false }],
    replies: [{ task: "t-answer", at: 2, folder: "t-run" }],
    starts: [], merges: [],
  };
  assert.deepEqual(takeOrder(step), [{ kind: "reply", task: "t-answer" }, start("t-late")], "folder 2 is free: the answer goes now");
  const early = { ...step, approvals: [{ task: "t-early", at: 1, blocked: false, waits: false }, { task: "t-late", at: 3, blocked: false, waits: false }] };
  assert.deepEqual(takeOrder(early).map((one) => one.task), ["t-answer", "t-early", "t-late"], "the answer takes folder 2, also before an earlier approval");
  // After the move the worker list names the new folder: the lines of the two tasks show their folders.
  const view = queueView(facts([
    queued("t-answer", "Show the user name", { use: { folder: 2, work: "work" } }),
    queued("t-run", "Add the export button", { use: { folder: 1, work: "work" } }),
  ]));
  assert.deepEqual(short(group(view, "folders")), [
    ["Folder 1", "t-run", "Add the export button", "Its work run works now."],
    ["Folder 2", "t-answer", "Show the user name", "Its work run works now."],
  ]);
});

test("each kind of wait in the order has its own text", () => {
  const folders: WaitFacts = { ...NONE, folders: ["Task X", "Task Y"] };
  const cases: [Step, Partial<QueueTask>, string][] = [
    [start("t"), { approved: true, facts: folders }, "Waits for a work folder: Task X and Task Y use them."],
    [start("t"), { approved: true, facts: { ...NONE, editing: "Task X" } }, "Waits for the work run of Task X."],
    [{ kind: "merge", task: "t" }, { facts: folders }, "Its merge waits for a work folder: Task X and Task Y use them."],
    [{ kind: "merge", task: "t" }, { facts: { ...NONE, merging: "Task X" } }, "Its merge waits for the merge of Task X."],
    [{ kind: "reply", task: "t" }, { reply: true, facts: folders }, "Your answers wait: Task X and Task Y use all work folders."],
    [{ kind: "reply", task: "t" }, { reply: true, facts: { ...folders, regate: true } }, "The check after a merge waits: Task X and Task Y use all work folders."],
    [{ kind: "reply", task: "t" }, { reply: true, facts: { ...folders, autoContinue: true } }, "Continue waits: Task X and Task Y use all work folders."],
    [{ kind: "reply", task: "t" }, { merges: ["Task X"], facts: folders }, "Waits for the merge of Task X."],
    [start("t"), { approved: true }, "Goes on at the next check of Dispatch."],
  ];
  for (const [step, more, wait] of cases) {
    const view = queueView(facts([queued("t", "Task T", more)], { order: [step] }));
    assert.deepEqual(short(group(view, "order")), [["", "t", "Task T", wait]]);
  }
});

test("a task that only waits for its turn names the task before it", () => {
  const view = queueView(facts([queued("a", "Task A", { approved: true }), queued("b", "Task B", { approved: true })], { order: [start("b"), start("a")] }));
  assert.deepEqual(group(view, "order")?.lines.map((line) => line.wait), ["Goes on at the next check of Dispatch.", ""], "the time stands in place of the turn");
  assert.equal(group(view, "order")?.lines[1].full, "Task B comes before this task in the order of Dispatch.", "the tooltip keeps the old sentence");
});

test("a task that a free folder does not help stands after the order", () => {
  const view = queueView(facts([
    queued("dirty", "Task D", { approved: true, facts: { ...NONE, folders: ["Task X", "Task Y"], dirty: ["M  a.ts", "M  b.ts"] } }),
    queued("far", "Task F", { merges: ["Task P", "Task Q"] }),
    queued("a", "Task A", { approved: true }),
    queued("picks", "Task C", { status: { kind: "working", text: "picking the checks" } }),
  ], { order: [start("a")] }));
  assert.deepEqual(short(group(view, "order")), [
    ["", "a", "Task A", "Goes on at the next check of Dispatch."],
    ["", "dirty", "Task D", "Waits for 2 changed files of this task."],
    ["", "far", "Task F", "Waits for the merge of Task P and Task Q."],
    ["", "picks", "Task C", "Picking the checks."],
  ]);
  assert.equal(view.count, 4);
});

// Ticket the-user-sets-the-order-of-the-queue-by: the user drags a line.
test("a waiting task drags; a stopped run that keeps its folder, a line that only shows a status and the other groups do not", () => {
  const view = queueView(facts([
    queued("lost", "Task L", { use: { folder: 1, work: "held" }, reply: true }),
    queued("a", "Task A", { approved: true }),
    queued("r", "Task R", { reply: true }),
    queued("m", "Task M", { attention: "merge" }),
    queued("dirty", "Task D", { approved: true, facts: { ...NONE, dirty: ["M  a.ts"] } }),
    queued("far", "Task F", { merges: ["Task P"] }),
    queued("picks", "Task C", { status: { kind: "working", text: "picking the checks" } }),
    queued("ask", "Task Q", { attention: "question" }),
    queued("plan", "Task W", { planning: true }),
  ], { order: [{ kind: "reply", task: "lost" }, start("a"), { kind: "reply", task: "r" }, { kind: "merge", task: "m" }] }));
  assert.deepEqual(group(view, "order")?.lines.map((line) => [line.task, line.drag]), [["lost", false], ["a", true], ["r", true], ["m", true], ["dirty", true], ["far", true], ["picks", false]]);
  for (const id of ["folders", "waits", "plans"] as const) assert.ok(group(view, id)!.lines.every((line) => !line.drag), id);
  const alone = queueView(facts([queued("a", "Task A", { approved: true })], { order: [start("a")] }));
  assert.equal(group(alone, "order")?.note, "", "one line has no other place");
});

test("a line outside the steps stands at the place that the user gave it", () => {
  const dirty = (name: string) => queued(name, `Task ${name}`, { approved: true, facts: { ...NONE, dirty: ["M  a.ts"] } });
  const tasks = [dirty("d-none"), dirty("d-2"), dirty("d-1"), dirty("d-last"), queued("a", "Task A", { approved: true }), queued("b", "Task B", { approved: true })];
  const view = queueView(facts(tasks, { order: [start("a"), start("b")], userOrder: ["d-1", "d-2", "a", "works", "b", "d-last"] }));
  assert.deepEqual(group(view, "order")?.lines.map((line) => line.task), ["d-1", "d-2", "a", "b", "d-last", "d-none"]);
  assert.equal(view.count, 6);
});

// Ticket a-button-do-this-first-moves-a-task-to.
test("the first task has its mark in every group, and its line does not drag", () => {
  const tasks = [
    queued("a", "Task A", { approved: true }),
    queued("b", "Task B", { approved: true }),
    queued("runs", "Task R", { use: { folder: 1, work: "work" } }),
    queued("ask", "Task Q", { attention: "question" }),
    queued("plan", "Task W", { planning: true }),
  ];
  const marked = (first: string | null) => queueView(facts(tasks, { order: [start("b"), start("a")], userOrder: first ? [first] : [], first })).groups.flatMap((one) => one.lines.filter((line) => line.first).map((line) => [one.id, line.task, line.drag]));
  assert.deepEqual(marked(null), []);
  assert.deepEqual(marked("b"), [["order", "b", false]]);
  assert.deepEqual(marked("runs"), [["folders", "runs", false]]);
  assert.deepEqual(marked("ask"), [["waits", "ask", false]]);
  assert.deepEqual(marked("plan"), [["plans", "plan", false]]);
  const view = queueView(facts(tasks, { order: [start("b"), start("a")], userOrder: ["b"], first: "b" }));
  assert.deepEqual(group(view, "order")?.lines.map((line) => [line.task, line.drag]), [["b", false], ["a", true]], "the other lines drag as before");
});

test("the first task stands on top also when no step takes it and no other task has a place", () => {
  const dirty = (name: string) => queued(name, `Task ${name}`, { approved: true, facts: { ...NONE, dirty: ["M  a.ts"] } });
  const tasks = [dirty("d-1"), dirty("d-2"), queued("a", "Task A", { approved: true })];
  const shown = (more: Partial<QueueFacts>) => group(queueView(facts(tasks, { order: [start("a")], ...more })), "order")?.lines.map((line) => [line.task, line.number]);
  assert.deepEqual(shown({}), [["a", null], ["d-1", null], ["d-2", null]]);
  assert.deepEqual(shown({ userOrder: ["d-2"], first: "d-2" }), [["d-2", null], ["a", null], ["d-1", null]]);
  assert.deepEqual(shown({ userOrder: ["d-2", "a", "d-1"], first: "d-2" }), [["d-2", null], ["a", null], ["d-1", null]]);
});

test("Waits for you: each wait for the user, a failed run, and no task of the order", () => {
  const waits: Record<AttentionKind, RegExp> = {
    plan: /your Approve/, hold: /only you/, question: /question for you/, repeat: /question that you answered/, permission: /permission/, prompt: /prompt/, stuck: /background command/, merge: /your Merge/, checks: /your click/,
  };
  const kinds = Object.keys(waits) as AttentionKind[];
  const view = queueView(facts([
    ...kinds.map((kind) => queued(kind, `Task ${kind}`, { attention: kind, status: { kind: "waits", text: "x" } })),
    queued("failed", "Task failed", { failed: true, status: { kind: "failed", text: "failed" } }),
    queued("away", "Task away", { status: { kind: "waits", text: "ran on another computer · no worker here" } }),
    queued("auto-merge", "Task auto", { attention: "merge" }),
    queued("done", "Task done"),
  ], { order: [{ kind: "merge", task: "auto-merge" }] }));
  const lines = group(view, "waits")!.lines;
  assert.equal(group(view, "waits")!.title, "Waits for you");
  assert.deepEqual(lines.map((line) => line.task), [...kinds, "failed", "away"]);
  for (const kind of kinds) assert.match(lines.find((line) => line.task === kind)!.wait, waits[kind]);
  assert.equal(lines.find((line) => line.task === "failed")!.wait, "Its run failed. It goes on only after your click.");
  assert.equal(lines.find((line) => line.task === "away")!.wait, "Ran on another computer · no worker here.");
  assert.deepEqual(group(view, "order")!.lines.map((line) => line.task), ["auto-merge"]);
});

test("Plan is being written: the plan runs stand at the end", () => {
  const view = queueView(facts([queued("p", "Task P", { planning: true, status: { kind: "working", text: "Plan run working" } }), queued("q", "Task Q", { attention: "question" })]));
  assert.deepEqual(view.groups.map((one) => one.id), ["folders", "order", "waits", "plans"]);
  assert.deepEqual(short(group(view, "plans")), [["", "p", "Task P", "Its plan run works now."]]);
  assert.equal(view.count, 0);
});

test("the work folders: each use, a free folder, and a run that waits at a prompt in both groups", () => {
  const use = (name: string, folder: number | null, work: FolderWork, more: Partial<QueueTask> = {}) => queued(name, `Task ${name}`, { use: { folder, work }, ...more });
  const view = queueView(facts([use("a", 3, "regate"), use("b", 1, "held"), use("c", 4, "checks", { attention: "prompt" })], { folders: 4 }));
  assert.deepEqual(short(group(view, "folders")), [
    ["Folder 1", "b", "Task b", "Its work run stopped at a connection error and keeps its place."],
    ["Folder 2", null, "Free", ""],
    ["Folder 3", "a", "Task a", "Its check runs again, because another task was merged after its first check."],
    ["Folder 4", "c", "Task c", "Its picked checks run now."],
  ]);
  assert.deepEqual(group(view, "waits")?.lines.map((line) => line.task), ["c"]);
});

test("a task at work stands only on its folder; a stopped run that keeps its folder also waits for its Continue", () => {
  const view = queueView(facts([
    queued("a", "Task A", { use: { folder: 1, work: "merge" } }),
    queued("b", "Task B", { use: { folder: 2, work: "held" }, reply: true }),
  ], { order: [{ kind: "merge", task: "a" }, { kind: "reply", task: "b" }] }));
  assert.deepEqual(group(view, "folders")?.lines.map((line) => line.task), ["a", "b"]);
  assert.deepEqual(group(view, "order")?.lines.map((line) => line.task), ["b"]);
  assert.equal(view.count, 1);
});

test("a check after a merge: its line stands in the folder, and before the wait text while the request waits", () => {
  const recheck = "Main changed after this task was finished. It checks again (2nd time). Merged since then: Task X.";
  const works = queueView(facts([
    queued("a", "Task A", { use: { folder: 1, work: "regate" }, recheck }),
    queued("b", "Task B", { use: { folder: 2, work: "work" }, recheck: null }),
  ]));
  assert.deepEqual(group(works, "folders")?.lines.map((line) => line.wait), [recheck, "Its work run works now."]);
  const asks = (regate: boolean) => queued("a", "Task A", { reply: true, facts: { ...NONE, regate }, recheck });
  const order: Step[] = [{ kind: "reply", task: "a" }];
  const wait = (regate: boolean, steps: Step[]) => queueView(facts([asks(regate)], { order: steps })).groups.flatMap((one) => one.lines).find((line) => line.task === "a")!;
  for (const steps of [order, []]) {
    assert.ok(wait(true, steps).wait.startsWith(`${recheck} `), "the reason, then the wait text");
    assert.ok(wait(true, steps).full.startsWith(`${recheck} `));
    assert.ok(!wait(false, steps).wait.includes(recheck), "an answer of the user has no such line");
  }
});

test("the work folders: an unknown folder and a folder above the number", () => {
  const use = (name: string, folder: number | null) => queued(name, `Task ${name}`, { use: { folder, work: "start" } });
  const unknown = queueView(facts([use("a", 2), use("b", null)]));
  assert.deepEqual(group(unknown, "folders")?.lines.map((line) => [line.place, line.task]), [["Folder 2", "a"], ["A folder", "b"]]);
  const above = queueView(facts([use("a", 3)], { folders: 1 }));
  assert.deepEqual(group(above, "folders")?.lines.map((line) => [line.place, line.task]), [["Folder 1", null], ["Folder 3", "a"]]);
});

// Ticket a-task-that-repeats-its-gate-holds-the: the held merges stand in the order, each with the task and the time.
test("a merge that waits for a task that checks again names it and the latest time", () => {
  const candidate = (name: string, reportTime: number, waits = true) => ({ name, waits, state: "done", busy: false, tried: !waits, reportTime });
  const step: StepFacts = {
    merging: null, runs: [{ task: "again" }], slots: 2, leased: null, night: false, auto: false, plain: false, autoMerge: true, gate: true, checkout: null, mergeFolder: true, mergeHold: "again",
    approvals: [], replies: [], starts: [], merges: [candidate("b", 2), candidate("again", 1, false), candidate("a", 1)],
  };
  const held = { attention: "merge" as const, facts: { ...NONE, mergeFolder: true, mergeHold: { title: "Task Again", until: "02:20" } } };
  const view = queueView(facts([
    queued("again", "Task Again", { use: { folder: 1, work: "regate" } }), queued("a", "Task A", held), queued("b", "Task B", held),
  ], { mergeFolder: true, order: takeOrder(step) }));
  assert.deepEqual(short(group(view, "order")), [
    ["", "a", "Task A", "Its merge waits for Task Again, until 02:20 at the latest."],
    ["", "b", "Task B", "Its merge waits for Task Again, until 02:20 at the latest."],
  ]);
  assert.equal(group(view, "waits"), undefined, "no merge of them waits for the user");
});

test("the merge folder has its own name in the list of the folders (ticket new-tasks-and-answers-start-while-a)", () => {
  const view = queueView(facts([
    queued("t-merge", "Fix the slow start", { use: { folder: 5, work: "merge" } }),
    queued("t-run", "Add the export button", { use: { folder: 1, work: "work" } }),
  ]));
  assert.deepEqual(group(view, "folders")?.lines.map((line) => [line.place, line.task]), [["Folder 1", "t-run"], ["Folder 2", null], ["Merge folder", "t-merge"]]);
});

test("without a work folder the first group shows the project folder", () => {
  assert.deepEqual(short(group(queueView(facts([], { folders: 0 })), "folders")), [["Project folder", null, "Free", ""]]);
  const view = queueView(facts([queued("a", "Task A", { use: { folder: null, work: "work" } })], { folders: 0 }));
  assert.deepEqual(short(group(view, "folders")), [["Project folder", "a", "Task A", "Its work run works now."]]);
  assert.equal(view.groups[0].title, "Works now");
});

test("the full run of all checks holds the whole project: one line above the groups", () => {
  assert.match(queueView(facts([], { fullRun: true })).notice, /No merge and no work run starts before it ends\./);
});

// Ticket a-big-number-on-each-ticket-card-shows: the merge number of the card on each line.
test("each line of a task has its merge number, and a free folder has none", () => {
  const numbers = new Map(["done", "runs", "a", "dirty", "ask", "plan"].map((name, at) => [name, { number: at + 1, waitsForUser: false }]));
  const view = queueView(facts([
    queued("ask", "Task Q", { attention: "question" }),
    queued("plan", "Task W", { planning: true }),
    queued("dirty", "Task D", { approved: true, facts: { ...NONE, dirty: ["M  a.ts"] } }),
    queued("a", "Task A", { approved: true }),
    queued("runs", "Task R", { use: { folder: 1, work: "work" } }),
    queued("done", "Task M", { attention: "merge" }),
    queued("other", "Task O", { attention: "plan" }),
  ], { order: [start("a"), { kind: "merge", task: "done" }], numbers }));
  const shown = (id: QueueGroup["id"]) => group(view, id)?.lines.map((line) => [line.number, line.task]);
  assert.deepEqual(shown("folders"), [[2, "runs"], [null, null]]);
  assert.deepEqual(shown("order"), [[3, "a"], [1, "done"], [4, "dirty"]], "the lines keep the order of the steps (user decision 2)");
  assert.deepEqual(shown("waits"), [[5, "ask"], [null, "other"]], "a task without a number");
  assert.deepEqual(shown("plans"), [[6, "plan"]]);
  const folder = queueView(facts([queued("runs", "Task R", { use: { folder: null, work: "work" } })], { folders: 0, numbers }));
  assert.equal(group(folder, "folders")?.lines[0].number, 2);
});

// Ticket each-line-of-the-queue-shows-about-when: the time of each line, from measured earlier runs.
const run = (start: number, more: Partial<RunFacts> = {}): RunFacts => ({ kind: "work", started: at(start), waited: 0, ended: null, ...more });
const works = (name: string, title: string, folder: number | null, start: number, more: Partial<QueueTask> = {}) => queued(name, title, { use: { folder, work: "work" }, run: run(start), ...more });
const command = (start: number, last: number | null, name = "Full network test") => ({ name, started: at(start), last: last === null ? null : last * MINUTE });
const times = (tasks: QueueTask[], more: Partial<QueueFacts> = {}) => Object.fromEntries(queueView(facts(tasks, { usual: { plan: 5 * MINUTE, work: 10 * MINUTE }, ...more })).groups.flatMap((one) => one.lines.map((line) => [`${one.id}:${line.task ?? line.place}`, line.time])));
const waiting = (name: string, more: Partial<QueueTask> = {}) => queued(name, `Task ${name}`, { approved: true, ...more });
const reply = (task: string): Step => ({ kind: "reply", task });
const merge = (task: string): Step => ({ kind: "merge", task });
const CLOCK_TIME = /\d\d:\d\d/;

test("a running task shows about when its run ends", () => {
  assert.equal(times([works("a", "Task A", 1, 18)])["folders:a"], "ends about 00:30", "00:28, rounded up to 5 minutes");
  assert.equal(times([works("a", "Task A", 1, 15, { run: run(5, { waited: 10 * MINUTE }) })])["folders:a"], "ends about 00:25", "the wait for an answer is no run time");
  assert.equal(times([works("a", "Task A", 1, 18, { command: command(10, 28) })])["folders:a"], "\u201cFull network test\u201d ends about 00:40");
  assert.equal(times([works("a", "Task A", 1, 18, { command: command(10, null) })])["folders:a"], "ends about 00:30", "a command without a last time");
  const long = times([works("a", "Task A", 1, 18, { command: command(10, 28, "x".repeat(80)) })])["folders:a"];
  assert.equal(long, `\u201c${"x".repeat(59)}\u2026\u201d ends about 00:40`);
  assert.equal(times([works("a", "Task A", 1, 18)], { usual: { plan: null, work: 26 * 60 * MINUTE } })["folders:a"], "ends about day 2 02:20", "more than 24 hours ahead");
});

test("a waiting task shows after which task it starts, and about when", () => {
  const slow = works("slow", "Fix the slow start", 1, 18, { command: command(10, 28) });
  const other = works("other", "Add the export button", 2, 5, { run: run(5, { waited: 0 }), command: command(10, 60) });
  const shown = times([slow, other, waiting("a"), waiting("b"), waiting("c")], { order: [start("a"), start("b"), start("c")] });
  assert.equal(shown["order:a"], "after Fix the slow start, about 00:40");
  assert.equal(shown["order:b"], "after Task a, about 00:50", "00:38 and 10 minutes, before the other folder is free");
  assert.equal(shown["order:c"], "after Task b, about 01:00");
  assert.equal(times([works("r", "Task R", 1, 18), waiting("a")], { order: [start("a")] })["order:a"], "now", "folder 2 is free");
  assert.equal(times([works("r", "Task R", null, 18), waiting("a")], { folders: 0, order: [start("a")] })["order:a"], "after Task R, about 00:30", "the project folder");
});

test("more running tasks than folders: a start waits until one folder is really free", () => {
  const tasks = [works("a", "Task A", 1, 15), works("b", "Task B", 3, 19), waiting("c")];
  assert.equal(times(tasks, { folders: 1, order: [start("c")] })["order:c"], "after Task B, about 00:30");
});

test("a task that waits for the user says so and shows no time", () => {
  const shown = times([
    queued("ask", "Task Q", { attention: "question", run: run(1, { ended: at(4) }) }),
    works("prompt", "Task P", 1, 18, { attention: "prompt", command: command(10, 28) }),
    works("stuck", "Task S", 2, 18, { attention: "stuck" }),
    queued("failed", "Task F", { failed: true }),
    waiting("a"),
  ], { order: [start("a")] });
  for (const line of ["waits:ask", "waits:prompt", "folders:prompt", "waits:stuck", "folders:stuck", "waits:failed"]) assert.equal(shown[line], "waits for you", line);
  assert.equal(shown["order:a"], "after Task P, time not known");
});

test("a late run and a late command say longer than usual, and the next task has no time", () => {
  const late = works("late", "Task L", 1, 5);
  const command18 = works("late", "Task L", 1, 19, { command: command(1, 18) });
  for (const task of [late, command18]) {
    const shown = times([task, waiting("a")], { folders: 1, order: [start("a")] });
    assert.equal(shown["folders:late"], "longer than usual");
    assert.doesNotMatch(shown["folders:late"], CLOCK_TIME);
    assert.equal(shown["order:a"], "after Task L, time not known");
  }
  // The run is late, but its command still has a known end.
  const both = times([works("late", "Task L", 1, 5, { command: command(10, 28) }), waiting("a")], { folders: 1, order: [start("a")] });
  assert.equal(both["order:a"], "after Task L, about 00:40");
});

test("a line with no measured run says time not known", () => {
  const usual = { plan: null, work: null };
  const shown = times([
    works("runs", "Task R", 1, 18), works("new", "Task N", 2, 18, { run: null, command: command(10, 28) }), waiting("a"),
    queued("plan", "Task W", { planning: true, run: run(18, { kind: "plan" }) }), queued("picks", "Task C", { status: { kind: "working", text: "picking the checks" } }),
  ], { usual, order: [start("a")] });
  assert.equal(shown["folders:runs"], "time not known");
  assert.equal(shown["folders:new"], "\u201cFull network test\u201d ends about 00:40", "the command has its own last time");
  assert.equal(shown["order:a"], "after Task R, time not known");
  assert.equal(shown["plans:plan"], "time not known");
  assert.equal(shown["order:picks"], "time not known");
  assert.equal(times([])["folders:Folder 1"], "", "a free folder has no time");
});

test("a plan run ends after the usual time of a plan run", () => {
  assert.equal(times([queued("p", "Task P", { planning: true, run: run(18, { kind: "plan" }) })])["plans:p"], "ends about 00:25");
  assert.equal(times([queued("p", "Task P", { planning: true, run: run(10, { kind: "plan" }) })])["plans:p"], "longer than usual");
});

test("a merge has no known end: it holds each start, or with a merge folder only the next merge", () => {
  const merging = queued("m", "Task M", { use: { folder: 2, work: "merge" } });
  const tasks = [merging, works("r", "Task R", 1, 18), waiting("a"), queued("n", "Task N", { attention: "merge" })];
  const without = times(tasks, { order: [merge("n"), start("a")] });
  assert.equal(without["folders:m"], "time not known");
  assert.equal(without["order:n"], "after Task M, time not known");
  assert.equal(without["order:a"], "after Task N, time not known");
  const own = [{ ...merging, use: { folder: 5, work: "merge" as const } }, ...tasks.slice(1)];
  const withFolder = times(own, { mergeFolder: true, order: [merge("n"), start("a")] });
  assert.equal(withFolder["order:n"], "after Task M, time not known");
  assert.equal(withFolder["order:a"], "now", "a merge in the merge folder holds no start");
  const first = times([works("r", "Task R", 1, 18), waiting("a"), queued("n", "Task N")], { folders: 1, order: [merge("n"), start("a")] });
  assert.equal(first["order:n"], "after Task R, about 00:30", "a merge without a merge folder waits for a work folder");
  assert.equal(first["order:a"], "after Task N, time not known");
});

// Ticket the-queue-also-shows-about-when-a-merge: the last merge that went through gives the end of the next one.
const merges = (name: string, title: string, folder: number | null, start: number | null) => queued(name, title, { use: { folder, work: "merge" }, run: { ...run(0), kind: "merge", started: start === null ? null : at(start) } });

test("a running merge ends after the time of the last merge, and a task behind it starts then", () => {
  const tasks = [merges("m", "Task M", 1, 15), waiting("a")];
  const shown = times(tasks, { folders: 1, lastMerge: 12 * MINUTE, order: [start("a")] });
  assert.equal(shown["folders:m"], "ends about 00:30", "00:27, rounded up to 5 minutes");
  assert.equal(shown["order:a"], "after Task M, about 00:30");
  const none = times(tasks, { folders: 1, order: [start("a")] });
  assert.equal(none["folders:m"], "time not known", "no merge was measured, and the usual time of a work run is not its time");
  assert.equal(none["order:a"], "after Task M, time not known");
  assert.equal(times([merges("m", "Task M", 1, null)], { lastMerge: 12 * MINUTE })["folders:m"], "time not known", "a merge without a start");
});

test("a late merge says longer than usual, and the next task has no time", () => {
  const shown = times([merges("m", "Task M", 1, 5), waiting("a")], { folders: 1, lastMerge: 12 * MINUTE, order: [start("a")] });
  assert.equal(shown["folders:m"], "longer than usual");
  assert.doesNotMatch(shown["folders:m"], CLOCK_TIME);
  assert.equal(shown["order:a"], "after Task M, time not known");
});

test("two merges in a row: the second one starts at the end of the first one", () => {
  const tasks = [merges("m", "Task M", 1, 15), queued("n", "Task N"), waiting("a")];
  const shown = times(tasks, { folders: 1, lastMerge: 12 * MINUTE, order: [merge("n"), start("a")] });
  assert.equal(shown["order:n"], "after Task M, about 00:30");
  assert.equal(shown["order:a"], "after Task N, about 00:40", "00:27 and 12 minutes");
  const first = times(tasks.slice(1), { folders: 1, lastMerge: 12 * MINUTE, order: [merge("n"), start("a")] });
  assert.equal(first["order:n"], "now");
  assert.equal(first["order:a"], "after Task N, about 00:35", "a merge that starts now");
});

test("with a merge folder a start does not wait for the merge, and the next merge does", () => {
  const tasks = [merges("m", "Task M", 5, 15), works("r", "Task R", 1, 18), waiting("a"), queued("n", "Task N"), queued("o", "Task O")];
  const shown = times(tasks, { mergeFolder: true, lastMerge: 12 * MINUTE, order: [merge("n"), merge("o"), start("a")] });
  assert.equal(shown["order:n"], "after Task M, about 00:30");
  assert.equal(shown["order:o"], "after Task N, about 00:40");
  assert.equal(shown["order:a"], "now");
  const free = times(tasks.slice(1), { mergeFolder: true, lastMerge: 12 * MINUTE, order: [merge("n"), merge("o"), start("a")] });
  assert.equal(free["order:n"], "now");
  assert.equal(free["order:o"], "after Task N, about 00:35", "a merge that starts now");
});

test("without a merge folder a step needs the end of the merge and a free folder: the line names the later one", () => {
  const long = works("r", "Task R", 2, 18, { command: command(10, 28) });
  const shown = (tasks: QueueTask[], folders: number) => times([...tasks, waiting("a")], { folders, lastMerge: 12 * MINUTE, order: [start("a")] })["order:a"];
  assert.equal(shown([merges("m", "Task M", 1, 15), long], 1), "after Task R, about 00:40", "the run ends last");
  assert.equal(shown([merges("m", "Task M", 1, 15), works("r", "Task R", 2, 14)], 1), "after Task M, about 00:30", "the merge ends last");
  assert.equal(shown([merges("m", "Task M", 1, 15), long], 2), "after Task M, about 00:30", "the folder of the merge is free then");
  assert.equal(shown([merges("m", "Task M", 1, 5), works("r", "Task R", 2, 5)], 1), "after Task M, time not known", "no end is known: the merge has the name");
});

test("a reply holds the folder for the rest of the usual time", () => {
  const answer = (worked: number) => queued("r", "Task r", { reply: true, run: run(0, { ended: at(worked) }) });
  const shown = (worked: number, more: Partial<QueueTask> = {}) => times([{ ...answer(worked), ...more }, waiting("a")], { folders: 1, order: [reply("r"), start("a")] });
  assert.equal(shown(4)["order:r"], "now");
  assert.equal(shown(4)["order:a"], "after Task r, about 00:30", "6 minutes are left");
  assert.equal(shown(12)["order:a"], "after Task r, time not known", "it worked longer than usual already");
  assert.equal(shown(4, { facts: { ...NONE, regate: true } })["order:a"], "after Task r, time not known", "a new check has no usual time");
});

test("a stopped run goes on in its own folder", () => {
  const held = queued("h", "Task H", { use: { folder: 1, work: "held" }, reply: true, run: run(0, { ended: at(4) }) });
  const shown = times([held, works("r", "Task R", 2, 19), waiting("a")], { order: [reply("h"), start("a")] });
  assert.equal(shown["folders:h"], "time not known");
  assert.equal(shown["order:h"], "now");
  assert.equal(shown["order:a"], "after Task H, about 00:30");
});

test("a task that something else holds shows no time, also with a free folder", () => {
  const holds: Partial<QueueTask>[] = [
    { facts: { ...NONE, pipeline: { tasks: ["Task X"], limit: 1 } } },
    { facts: { ...NONE, checkout: { task: "Task X", branch: "x", base: "main", note: "" } } },
    { facts: { ...NONE, editing: "Task X" } },
    { merges: ["Task X"] },
  ];
  for (const more of holds) assert.equal(times([waiting("a", more)], { order: [more.merges ? reply("a") : start("a")] })["order:a"], "time not known");
  const full = times([works("r", "Task R", 1, 18), waiting("a"), queued("m", "Task M")], { fullRun: true, folders: 1, order: [merge("m"), start("a")] });
  assert.deepEqual([full["order:m"], full["order:a"]], ["time not known", "time not known"], "the full run of all checks");
});

test("the usual time is the middle one of the newest 20 finished runs of the same kind", () => {
  const ended = (minutes: number, day: number, more: Partial<RunFacts> = {}) => ({ kind: "work" as const, started: at(day * 1440), waited: 0, ended: at(day * 1440 + minutes), ...more });
  assert.deepEqual(usualTimes([]), { plan: null, work: null });
  assert.deepEqual(usualTimes([[ended(7, 1)]]), { plan: null, work: 7 * MINUTE }, "one run is enough");
  assert.equal(usualTimes([[ended(1, 1)], [ended(9, 2)], [ended(36, 3)]]).work, 9 * MINUTE);
  assert.equal(usualTimes([[ended(30, 1, { waited: 20 * MINUTE })]]).work, 10 * MINUTE, "without the wait for an answer");
  const many = Array.from({ length: 30 }, (_, day) => [ended(day < 10 ? 100 : 8, day)]);
  assert.equal(usualTimes(many).work, 8 * MINUTE, "older runs do not count");
  // A resumed session is a copy: it has the start of the first one, and only the last one counts.
  assert.equal(usualTimes([[ended(4, 1), ended(12, 1)]]).work, 12 * MINUTE);
  assert.deepEqual(usualTimes([[ended(4, 1, { kind: "plan" }), ended(12, 2)]]), { plan: 4 * MINUTE, work: 12 * MINUTE });
  assert.equal(usualTimes([[ended(5, 1, { started: null }), ended(0, 2)]]).work, null, "an older host sends no start");
});

// Ticket dispatch-starts-the-groups-and-the-cards.
test("each task of a running group has its own line Merge folder, in the order of the group, and hides no free folder", () => {
  const merge = (name: string) => queued(name, `Task ${name}`, { use: { folder: 5, work: "merge" } });
  const numbers = new Map(["c", "a", "b"].map((name, place) => [name, { number: place + 1, waitsForUser: false }]));
  const view = queueView(facts([merge("a"), merge("b"), merge("c"), queued("t-run", "Add the export button", { use: { folder: 1, work: "work" } })], { numbers }));
  assert.deepEqual(group(view, "folders")?.lines.map((line) => [line.place, line.task, line.number]), [["Folder 1", "t-run", null], ["Folder 2", null, null], ["Merge folder", "c", 1], ["Merge folder", "a", 2], ["Merge folder", "b", 3]]);
});
