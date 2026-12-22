// Tests of the Queue view (src/queueview.ts, ticket a-queue-view-shows-the-order-of-all): the case of the
// ticket with the order from the real rule (`takeOrder`), and one test per kind of line. Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AttentionKind } from "../src/attention.ts";
import { type QueueFacts, type QueueGroup, type QueueTask, queueView } from "../src/queueview.ts";
import type { FolderWork, WaitFacts } from "../src/waitreason.ts";
import { type Step, type StepFacts, takeOrder } from "../src/workstart.ts";

const NONE: WaitFacts = { editing: null, dirty: [] };
const queued = (name: string, title: string, more: Partial<QueueTask> = {}): QueueTask => ({
  name, title, use: null, facts: NONE, approved: false, reply: false, merges: [], attention: null, failed: false, planning: false, status: { kind: "done", text: "" }, ...more,
});
const facts = (tasks: QueueTask[], more: Partial<QueueFacts> = {}): QueueFacts => ({ folders: 2, fullRun: false, order: [], userOrder: [], first: null, numbers: new Map(), tasks, ...more });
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
    ["", "t-plan-a", "Sort the list", "Waits for the merge of Fix the slow start."],
    ["", "t-answer", "Show the user name", "Your answers wait for the merge of Fix the slow start."],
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
  assert.deepEqual(takeOrder(early).map((one) => one.task), ["t-early", "t-answer", "t-late"], "an earlier approval takes folder 2, and the answer is next");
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
  assert.deepEqual(group(view, "order")?.lines.map((line) => line.wait), ["Goes on at the next check of Dispatch.", "Waits for its turn after Task B."]);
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
