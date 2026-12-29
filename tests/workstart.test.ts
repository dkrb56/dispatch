// Tests of one work run per project (src/workstart.ts, ticket one-work-run-race): the start lease
// and the choice of the one start of a poll. The replay is the night of 2026-11-14: three approvals
// of the user waited in line and night mode was on with a fourth ready plan; one poll after the end
// of a work run started all of them. The source checks read src/main.ts as text. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { approvalHolds, queueRefused, waitingReplies, workRuns } from "../src/pollrules.ts";
import { test } from "node:test";
import { pauseOf, waitOf, withoutMark } from "../src/waitmark.ts";
import * as workstart from "../src/workstart.ts";
import { answerFolderNote, type AnswerFolderFacts, chooseNightMerge, chooseQueued, chooseStart, guessedDefaults, nextStep, nightPlan, pipelineHolders, type PipelineCap, projectBusy, type QueuedFacts, runWaitHolds, StartLeases, folderUse, folderUseLabel, mergeHolder, ticketFileSign, watchSignLabel, startingText, ticketFolder, type TicketFolderFacts, type MergeCandidate, type MergeFacts, mergeGroupOf, type NightPlanFacts, type StartCandidate, type StartFacts, type Step, type StepFacts, type StepMerge, takeOrder, userOrdered, type WorkRun } from "../src/workstart.ts";

const MAIN = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

const PROJECT = "local\nD:/dev/project";
const QUEUED = ["ignore-tasks", "question-card-text", "typing-sent-by-line"];
const NIGHT_PLAN = "merge-fail-list";

const candidate = (name: string, tried?: number): StartCandidate => ({ name, ready: true, hold: false, busy: false, planTime: 100, tried });

/**
 * The poll of main.ts in small: the busy facts, the queue in the order of the clicks, the choice, and
 * the claim of the lease before the call. Gives the started task or null.
 */
function poll(world: { leases: StartLeases; queue: string[]; tried: Map<string, number>; running: string | null; reads: { tasks: number; workers: number } }): string | null {
  const leased = world.leases.holder(PROJECT, world.reads);
  const facts: StartFacts = {
    merging: null,
    runs: world.running ? [{ task: world.running, files: [] }] : [],
    leased,
    queued: leased === null && world.running === null ? (world.queue[0] ?? null) : null,
    auto: false,
    night: true,
    tasks: [...QUEUED, NIGHT_PLAN].map((name) => candidate(name, world.tried.get(name))),
  };
  const choice = chooseStart(facts);
  if (!choice) return null;
  if (choice.kind === "queued") world.queue.shift();
  world.tried.set(choice.task, 100);
  assert.equal(world.leases.claim(PROJECT, choice.task, world.reads), true, "the chosen start gets the lease");
  return choice.task;
}

const night = () => ({ leases: new StartLeases(), queue: [...QUEUED], tried: new Map<string, number>(), running: null as string | null, reads: { tasks: 1000, workers: 1000 } });

test("three queued plans, one poll, one start", () => {
  const world = night();
  assert.equal(poll(world), "ignore-tasks");
  assert.deepEqual(world.queue, ["question-card-text", "typing-sent-by-line"]);
});

test("the second poll during the start starts nothing, also the plan of night mode", () => {
  const world = night();
  poll(world);
  // The lists still show the task as planning and no worker: before the fix each poll started one.
  world.reads = { tasks: 3500, workers: 4200 };
  assert.equal(poll(world), null);
  world.reads = { tasks: 6000, workers: 6800 };
  assert.equal(poll(world), null);
  assert.deepEqual(world.queue, ["question-card-text", "typing-sent-by-line"]);
});

test("after the call: the lease holds until a task read and a worker read began after its end", () => {
  const leases = new StartLeases();
  assert.equal(leases.claim(PROJECT, "ignore-tasks", { tasks: 1000, workers: 1000 }), true);
  leases.settle(PROJECT, "ignore-tasks", 9000);
  // A read that began during the call shows the old state.
  assert.equal(leases.holder(PROJECT, { tasks: 8000, workers: 9500 }), "ignore-tasks");
  assert.equal(leases.holder(PROJECT, { tasks: 9500, workers: 8900 }), "ignore-tasks");
  assert.equal(leases.holder(PROJECT, { tasks: 9000, workers: 9500 }), "ignore-tasks", "a read that began at the end may miss it");
  assert.equal(leases.holder(PROJECT, { tasks: 9100, workers: 9200 }), null);
  // The lease is gone; the running work run holds the project now.
  assert.equal(leases.holder(PROJECT, { tasks: 0, workers: 0 }), null);
});

test("with the state working read, the running work run holds the next polls", () => {
  const world = night();
  poll(world);
  world.leases.settle(PROJECT, "ignore-tasks", 9000);
  world.reads = { tasks: 10000, workers: 10000 };
  world.running = "ignore-tasks";
  assert.equal(poll(world), null);
  // The work run ends: its report exists and its session is done. The next queued plan starts.
  world.running = null;
  assert.equal(poll(world), "question-card-text");
  assert.equal(poll(world), null, "and it holds the project in its turn");
});

test("a failed start frees the project at once; the failed plan is not tried again", () => {
  const world = night();
  poll(world);
  world.leases.release(PROJECT, "ignore-tasks");
  assert.equal(poll(world), "question-card-text");
  world.leases.release(PROJECT, "question-card-text");
  assert.equal(poll(world), "typing-sent-by-line");
  world.leases.release(PROJECT, "typing-sent-by-line");
  // The queue is empty: night mode takes its plan; the queued plans have their try.
  assert.equal(poll(world), NIGHT_PLAN);
  world.leases.release(PROJECT, NIGHT_PLAN);
  assert.equal(poll(world), null);
});

test("a settle or a release of another task does not touch the lease", () => {
  const leases = new StartLeases();
  leases.claim(PROJECT, "ignore-tasks", { tasks: 0, workers: 0 });
  leases.release(PROJECT, "question-card-text");
  leases.settle(PROJECT, "question-card-text", 5);
  assert.equal(leases.holder(PROJECT, { tasks: 10, workers: 10 }), "ignore-tasks");
  assert.equal(leases.claim(PROJECT, "question-card-text", { tasks: 10, workers: 10 }), false);
  assert.equal(leases.claim("local\nD:/dev/other", "question-card-text", { tasks: 10, workers: 10 }), true, "another project has its own lease");
});

test("the choice: a waiting approval first, night mode only after the queue, nothing while busy", () => {
  const base: StartFacts = { merging: null, runs: [], leased: null, queued: null, auto: false, night: false, tasks: [candidate(NIGHT_PLAN)] };
  assert.equal(chooseStart(base), null, "no setting, no night mode, no queue");
  assert.deepEqual(chooseStart({ ...base, night: true, queued: "ignore-tasks" }), { task: "ignore-tasks", kind: "queued" });
  assert.deepEqual(chooseStart({ ...base, night: true }), { task: NIGHT_PLAN, kind: "night" });
  assert.deepEqual(chooseStart({ ...base, auto: true }), { task: NIGHT_PLAN, kind: "auto" });
  for (const busy of [{ merging: "x" }, { runs: [{ task: "x", files: [] }] }, { leased: "x" }]) {
    assert.equal(chooseStart({ ...base, night: true, queued: "ignore-tasks", ...busy }), null, JSON.stringify(busy));
  }
  const skipped = [
    { ...candidate("a"), hold: true },
    { ...candidate("b"), busy: true },
    { ...candidate("c"), ready: false },
    { ...candidate("d"), planTime: null },
    candidate("e", 100),
    candidate("f", 99),
  ];
  assert.deepEqual(chooseStart({ ...base, auto: true, tasks: skipped }), { task: "f", kind: "auto" }, "a changed plan file is tried again");
});

test("the choice: nothing starts while the checkout is on the branch of another task", () => {
  const base: StartFacts = { merging: null, runs: [], leased: null, queued: "ignore-tasks", auto: false, night: false, tasks: [candidate(NIGHT_PLAN)] };
  assert.equal(chooseStart({ ...base, checkout: "t-other" }), null, "queued approval waits");
  assert.deepEqual(chooseStart({ ...base, checkout: null }), { task: "ignore-tasks", kind: "queued" });
  assert.deepEqual(chooseStart({ ...base, checkout: "ignore-tasks" }), { task: "ignore-tasks", kind: "queued" }, "its own branch does not hold it");
  const auto = { ...base, queued: null, auto: true };
  assert.equal(chooseStart({ ...auto, checkout: "t-other" }), null, "an auto start waits");
  assert.deepEqual(chooseStart({ ...auto, checkout: null }), { task: NIGHT_PLAN, kind: "auto" });
});

test("main.ts: approvePlans chooses with nextStep and every start claims the lease before its call", () => {
  const body = MAIN.slice(MAIN.indexOf("function approvePlans("), MAIN.indexOf("function nextQueued("));
  assert.equal(body.split("nextStep(stepFacts(project, tasks, busy))").length - 1, 1, "one choice per project and poll");
  // The rule stands only in src/workstart.ts (ticket a-queue-view-shows-the-order-of-all).
  assert.doesNotMatch(MAIN, /chooseNightMerge\(|chooseQueued\(|chooseStart\(/);
  assert.doesNotMatch(body, /void taskAction\(/, "no start outside the lease");
  const leased = MAIN.slice(MAIN.indexOf("async function leasedStart("));
  const head = leased.slice(0, leased.indexOf("\n}\n"));
  assert.ok(head.indexOf("startLeases.claim(") < head.indexOf("await "), "the claim comes before the first await");
  const approve = MAIN.slice(MAIN.indexOf("async function approveWithDecisions("));
  assert.match(approve.slice(0, approve.indexOf("\n}\n")), /leasedStart\(/);
  // The wait reason of a card names the task of the lease too.
  const facts = MAIN.slice(MAIN.indexOf("function waitFacts("));
  assert.match(facts.slice(0, facts.indexOf("\n}\n")), /startHolder\(/);
});

// Run queue off (ticket when-project-has-run-queue-disabled-it) holds only New tickets: the setting
// holds no work run, no reply and no merge, also when the facts carry it.
test("Run queue off: a queued approval, the setting, night mode and an action candidate start; a reply goes out", () => {
  const off = { paused: true };
  const facts: StartFacts = { merging: null, runs: [], leased: null, queued: null, auto: false, night: false, tasks: [candidate(NIGHT_PLAN)], ...off };
  assert.equal(projectBusy(facts), false);
  assert.deepEqual(chooseStart({ ...facts, queued: "ignore-tasks" }), { task: "ignore-tasks", kind: "queued" });
  assert.equal(chooseStart({ ...facts, auto: true })?.kind, "auto");
  assert.equal(chooseStart({ ...facts, night: true })?.kind, "night");
  assert.equal(chooseStart({ ...facts, tasks: [{ ...candidate("release-0.1.62"), auto: true }] })?.kind, "auto");
  for (const slots of [1, 2]) {
    const queue: QueuedFacts = { merging: null, runs: [], slots, leased: null, checkout: null, replies: [{ task: "a", at: 1 }], ...off };
    assert.equal(chooseQueued(queue), "a", `${slots} work folders`);
  }
});

test("main.ts: approvePlans does not read the Run queue switch", () => {
  const body = MAIN.slice(MAIN.indexOf("function approvePlans("), MAIN.indexOf("function nextQueued("));
  assert.doesNotMatch(body, /project\.paused/);
  assert.match(body, /if \(night\) nightDefaults\(/);
  const facts = MAIN.slice(MAIN.indexOf("function waitFacts("));
  assert.doesNotMatch(facts.slice(0, facts.indexOf("\n}\n")), /paused/);
});

test("a candidate of an action approves itself; HOLD stops it (ticket project-actions)", () => {
  const facts = (task: StartCandidate): StartFacts => ({ merging: null, runs: [], leased: null, queued: null, auto: false, night: false, tasks: [task] });
  assert.deepEqual(chooseStart(facts({ ...candidate("release-0.1.62"), auto: true })), { task: "release-0.1.62", kind: "auto" });
  assert.equal(chooseStart(facts({ ...candidate("release-0.1.62"), auto: true, hold: true })), null, "a HOLD decision waits for the user's click");
  assert.equal(chooseStart(facts(candidate("release-0.1.62"))), null, "without the switch of the action, nothing starts by itself");
  assert.equal(chooseStart({ ...facts({ ...candidate("release-0.1.62"), auto: true }), night: true })?.kind, "night");
});

// Leftovers (ticket leftover-files-block-tasks): an uncommitted change holds only the task whose
// files it touches; the project stays free and the next task starts.
test("a leftover does not make the project busy; a blocked task is skipped and the next one starts", () => {
  assert.equal(projectBusy({ merging: null, runs: [], leased: null }), false);
  const facts: StartFacts = { merging: null, runs: [], leased: null, queued: null, auto: true, night: false, tasks: [{ ...candidate("a"), blocked: true }, candidate("b")] };
  assert.deepEqual(chooseStart(facts), { task: "b", kind: "auto" });
  assert.equal(chooseStart({ ...facts, tasks: [{ ...candidate("a"), blocked: true }] }), null, "a blocked task alone starts nothing");
  assert.deepEqual(chooseStart({ ...facts, tasks: [candidate("a")] }), { task: "a", kind: "auto" }, "without leftovers it starts as before");
});

test("main.ts: approvePlans marks a task with leftovers as blocked, and the queue skips it", () => {
  const body = MAIN.slice(MAIN.indexOf("function approvePlans("), MAIN.indexOf("function nextQueued("));
  assert.match(body, /blocked: taskLeftovers\(project, task\.info\)\.length > 0/);
  assert.doesNotMatch(body, /dirty: project\.dirty/);
  assert.match(MAIN.slice(MAIN.indexOf("function approvalHolds("), MAIN.indexOf("function nextQueued(")), /changedFiles: taskLeftovers\(project, task\.info\)\.length > 0,/);
  const queue = MAIN.slice(MAIN.indexOf("function nextQueued("));
  assert.match(queue.slice(0, queue.indexOf("\n}\n")), /if \(!holds\.blocked && !holds\.waits && /);
  const facts = MAIN.slice(MAIN.indexOf("function waitFacts("));
  assert.match(facts.slice(0, facts.indexOf("\n}\n")), /task\.info\?\.leftovers \?\?/);
});

// Night merge (ticket task-branches-blocked-work, user decision 3): the replay is screen 2, a night in
// which the HUD task needed the fix of t-pathids, and t-pathids waited all night for the Merge click.
const waiting = (name: string, more: Partial<MergeCandidate> = {}): MergeCandidate => ({ name, waits: true, state: "done", busy: false, tried: false, reportTime: 100, ...more });
const mergeNight = (tasks: MergeCandidate[], more: Partial<MergeFacts> = {}): MergeFacts => ({ merging: null, runs: [], leased: null, night: true, gate: true, tasks, ...more });

test("night mode merges a done task whose branch waits, then the queue goes on", () => {
  const tried = new Set<string>();
  let merging: string | null = null;
  const merges: string[] = [];
  const starts: string[] = [];
  const tick = () => {
    const merge = chooseNightMerge(mergeNight([waiting("t-pathids", { tried: tried.has("t-pathids") })], { merging }));
    if (merge) {
      tried.add(merge);
      merging = merge;
      merges.push(merge);
      return;
    }
    const choice = chooseStart({ merging, runs: [], leased: null, queued: null, auto: false, night: true, tasks: [candidate("hud-widget")] });
    if (choice) starts.push(choice.task);
  };
  tick();
  tick();
  assert.deepEqual([merges, starts], [["t-pathids"], []], "the merge holds the project while it runs");
  merging = null;
  tick();
  assert.deepEqual([merges, starts], [["t-pathids"], ["hud-widget"]], "one try per report; after the merge the HUD plan starts");
});

test("the night merge needs night mode, a gate, a free project and a done report", () => {
  assert.equal(chooseNightMerge(mergeNight([waiting("a")])), "a");
  assert.equal(chooseNightMerge(mergeNight([waiting("a")], { night: false })), null, "by day only the Merge click merges");
  assert.equal(chooseNightMerge(mergeNight([waiting("a")], { gate: false })), null, "no merge check, no night merge");
  for (const busy of [{ merging: "b" }, { runs: [{ task: "b", files: [] }] }, { leased: "b" }]) {
    assert.equal(chooseNightMerge(mergeNight([waiting("a")], busy)), null, JSON.stringify(busy));
  }
  assert.equal(chooseNightMerge(mergeNight([waiting("a"), { ...waiting("b"), waits: false, busy: true }])), null, "a click of another task runs");
  for (const state of ["failed", "needs-decision", "working", null]) {
    assert.equal(chooseNightMerge(mergeNight([waiting("a", { state })])), null, String(state));
  }
  assert.equal(chooseNightMerge(mergeNight([waiting("a", { tried: true })])), null, "a refused merge waits for the user");
  assert.equal(chooseNightMerge(mergeNight([waiting("a", { waits: false }), waiting("b")])), "b");
});

// Ticket create-project-settings-option-to-auto: the switch merges by day under the same rules.
const autoDay = (tasks: MergeCandidate[], extra: Partial<MergeFacts> = {}) => mergeNight(tasks, { night: false, auto: true, ...extra });

test("auto-merge: the switch merges a done task by day", () => {
  assert.equal(chooseNightMerge(autoDay([waiting("a")])), "a");
  assert.equal(chooseNightMerge(autoDay([waiting("a")], { auto: false })), null, "switch off, by day: only the click merges");
});

test("auto-merge: no gate command, no merge", () => {
  assert.equal(chooseNightMerge(autoDay([waiting("a")], { gate: false })), null);
});

test("auto-merge: a busy project does not merge", () => {
  for (const busy of [{ merging: "b" }, { runs: [{ task: "b", files: [] }] }, { leased: "b" }]) {
    assert.equal(chooseNightMerge(autoDay([waiting("a")], busy)), null, JSON.stringify(busy));
  }
  assert.equal(chooseNightMerge(autoDay([waiting("a"), { ...waiting("b"), waits: false, busy: true }])), null, "a click of another task runs");
});

// Ticket a-work-folder-that-only-merges: with "Merge folder" on, no work run holds the merge.
test("auto-merge: with the merge folder a merge starts while tasks use every work folder, one merge at a time", () => {
  const full = { slots: 2, runs: [{ task: "b" }, { task: "c" }] };
  for (const day of [autoDay, mergeNight]) {
    assert.equal(chooseNightMerge(day([waiting("a")], full)), null, "without the merge folder it waits for a folder");
    assert.equal(chooseNightMerge(day([waiting("a")], { ...full, mergeFolder: false })), null);
    assert.equal(chooseNightMerge(day([waiting("a")], { ...full, mergeFolder: true })), "a");
    assert.equal(chooseNightMerge(day([waiting("a")], { ...full, mergeFolder: true, merging: "d" })), null, "one merge at a time");
    assert.equal(chooseNightMerge(day([waiting("a")], { ...full, mergeFolder: true, leased: "d" })), null, "a start in flight");
    assert.equal(chooseNightMerge(day([waiting("a"), { ...waiting("d"), waits: false, busy: true }], { ...full, mergeFolder: true })), null, "a click of another task runs");
  }
  assert.equal(chooseNightMerge(autoDay([waiting("a")], { mergeFolder: true, gate: false })), null, "the gate rule stays");
});

test("auto-merge: only a done report merges, with one try per report", () => {
  for (const state of ["failed", "needs-decision", "working", null]) {
    assert.equal(chooseNightMerge(autoDay([waiting("a", { state })])), null, String(state));
  }
  assert.equal(chooseNightMerge(autoDay([waiting("a", { tried: true })])), null);
});

test("auto-merge: a held task is skipped, the next one merges, and it merges once it is free", () => {
  assert.equal(chooseNightMerge(autoDay([waiting("a", { held: true }), waiting("b")])), "b");
  assert.equal(chooseNightMerge(autoDay([waiting("a", { held: true })])), null);
  assert.equal(chooseNightMerge(autoDay([waiting("a", { held: false })])), "a");
});

// Ticket auto-merge-keep-finish-order-and-re-gate: the tasks merge in the order of their done reports.
test("auto-merge: the task with the older done report merges first", () => {
  const newer = waiting("newer", { reportTime: 200 });
  const older = waiting("older", { reportTime: 100 });
  assert.equal(chooseNightMerge(autoDay([newer, older])), "older", "the list has the newest task first");
  assert.equal(chooseNightMerge(mergeNight([newer, older])), "older", "night mode keeps the same order");
  assert.equal(chooseNightMerge(autoDay([newer, { ...older, tried: true }])), "newer", "the newer one comes when the older one was tried");
  assert.equal(chooseNightMerge(autoDay([waiting("none", { reportTime: null }), older])), "older", "a task without a report time comes last");
});

test("auto-merge: a held older task does not stop a newer one (user decision 1)", () => {
  const newer = waiting("newer", { reportTime: 200 });
  const older = waiting("older", { reportTime: 100, held: true });
  assert.equal(chooseNightMerge(autoDay([newer, older])), "newer");
  assert.equal(chooseNightMerge(autoDay([newer, { ...older, held: false }])), "older", "once it is free the older one goes first");
});

test("night mode without the switch ignores held", () => {
  assert.equal(chooseNightMerge(mergeNight([waiting("a", { held: true })])), "a");
});

test("main.ts: approvePlans merges at night before a start", () => {
  const body = MAIN.slice(MAIN.indexOf("function approvePlans("), MAIN.indexOf("function nextQueued("));
  // `nextStep` puts the merge before a reply and a start (its own test).
  const merge = body.indexOf('step?.kind === "merge"');
  assert.ok(body.indexOf("nextStep(") > body.indexOf("nightDefaults(") && merge > body.indexOf("nextStep(") && merge < body.indexOf('step.start === "queued"'), "the night merge runs after the night answers and before a start");
  assert.match(body, /gate: project\.gate\.trim\(\) !== ""/);
  assert.match(body, /reportTime: task\.info\?\.report\?\.modified \?\? null/, "the order of the done reports (ticket auto-merge-keep-finish-order-and-re-gate)");
  assert.match(body, /void mergeTask\(task, night \? "night" : "auto"\);\n\s*continue;/);
  assert.doesNotMatch(MAIN, /Night mode never merges/);
});

// Ticket simpler-process, change 2: a plan without decisions starts by itself with the setting
// "Start plans without decisions"; every other rule of a start stays.
test("a plain plan starts with the setting and waits without it", () => {
  const facts = (task: StartCandidate, plain: boolean): StartFacts => ({ merging: null, runs: [], leased: null, queued: null, auto: false, night: false, plain, tasks: [task] });
  const plainPlan = { ...candidate("t-plain"), plain: true };
  assert.deepEqual(chooseStart(facts(plainPlan, true)), { task: "t-plain", kind: "plain" });
  assert.equal(chooseStart(facts(plainPlan, false)), null, "the setting off: the plan waits for the click");
  assert.equal(chooseStart({ ...facts(plainPlan, true), plain: undefined }), null, "an older record without the setting");
  assert.equal(chooseStart(facts(candidate("t-decisions"), true)), null, "a plan with decisions waits");
  assert.equal(chooseStart(facts({ ...plainPlan, hold: true }, true)), null, "HOLD waits");
  assert.equal(chooseStart(facts({ ...plainPlan, busy: true }, true)), null, "a click runs");
  assert.equal(chooseStart(facts({ ...plainPlan, blocked: true }, true)), null, "uncommitted changes in its files");
  assert.equal(chooseStart(facts({ ...plainPlan, tried: 100 }, true)), null, "tried with the same plan file");
  assert.equal(chooseStart({ ...facts(plainPlan, true), runs: [{ task: "t-other", files: [] }] }), null, "another work run runs");
  assert.equal(chooseStart({ ...facts(plainPlan, true), merging: "t-other" }), null, "a merge runs");
});

test("night mode: a plain plan gets the kind plain, a plan with defaults the kind night", () => {
  const facts = (task: StartCandidate): StartFacts => ({ merging: null, runs: [], leased: null, queued: null, auto: false, night: true, plain: true, tasks: [task] });
  assert.deepEqual(chooseStart(facts({ ...candidate("t-plain"), plain: true })), { task: "t-plain", kind: "plain" });
  assert.deepEqual(chooseStart(facts(candidate("t-defaults"))), { task: "t-defaults", kind: "night" });
  assert.deepEqual(chooseStart({ ...facts({ ...candidate("t-plain"), plain: true }), night: false, auto: true }), { task: "t-plain", kind: "plain" }, "with Approve plans automatically too");
  assert.deepEqual(chooseStart({ ...facts({ ...candidate("t-plain"), plain: true }), queued: "t-queued" }), { task: "t-queued", kind: "queued" }, "a waiting approval first");
});

test("main.ts: approvePlans passes the plain facts and starts a plain plan with the recommended checks", () => {
  const body = MAIN.slice(MAIN.indexOf("function approvePlans("), MAIN.indexOf("function nextQueued("));
  assert.match(body, /plain: project\.startPlain,/);
  assert.match(body, /plain: !!task\.info\?\.plain,/);
  const plain = body.slice(body.indexOf('step.start === "plain"'));
  assert.match(plain, /writeDecisions\(task, \[\]\)/);
  assert.match(plain, /return taskAction\(task, "task_approve", \{ id: task\.name \}\);/);
  assert.match(MAIN, /startPlain: reply\.startPlainPlans \?\? false,/);
});

test("subtickets: night mode does not start a part without the night box; by day the setting still starts it", () => {
  const held = { ...candidate("t-part"), nightHold: true };
  const facts = (night: boolean, auto: boolean, tasks: StartCandidate[]): StartFacts => ({ merging: null, runs: [], leased: null, queued: null, auto, night, tasks });
  assert.equal(chooseStart(facts(true, false, [held])), null, "the box is unticked: the part waits for the click");
  assert.deepEqual(chooseStart(facts(true, false, [held, candidate("t-next")])), { task: "t-next", kind: "night" }, "the next ready plan starts");
  assert.deepEqual(chooseStart(facts(false, true, [held])), { task: "t-part", kind: "auto" }, "Approve plans automatically starts it");
  assert.deepEqual(chooseStart(facts(true, true, [held])), { task: "t-part", kind: "auto" }, "the setting starts it at night too");
  assert.deepEqual(chooseStart(facts(true, false, [{ ...held, auto: true }])), { task: "t-part", kind: "auto" }, "an action starts it");
  assert.deepEqual(chooseStart({ ...facts(true, false, [{ ...held, plain: true }]), plain: true }), { task: "t-part", kind: "plain" }, "a plain plan starts it");
  assert.deepEqual(chooseStart(facts(true, false, [{ ...held, nightHold: false }])), { task: "t-part", kind: "night" }, "the box is ticked");
  const body = MAIN.slice(MAIN.indexOf("function approvePlans("), MAIN.indexOf("function nextQueued("));
  assert.match(body, /nightHold: !!task\.info\?\.nightHold,/);
  assert.match(MAIN, /const holds = info\.hold \|\| \(!!info\.nightHold && nightOf\(project\.host, project\.cwd\)\);/);
});

test("night mode does not start a plan with a guessed default", () => {
  const facts = (night: boolean, auto: boolean): StartFacts => ({ merging: null, runs: [], leased: null, queued: null, auto, night, tasks: [{ ...candidate("t-guess"), guess: true }] });
  assert.equal(chooseStart(facts(true, false)), null, "night mode waits for the click");
  assert.deepEqual(chooseStart(facts(false, true)), { task: "t-guess", kind: "auto" }, "Approve plans automatically starts it (user decision 2)");
  assert.deepEqual(chooseStart({ ...facts(true, false), tasks: [{ ...candidate("t-guess"), guess: true }, candidate("t-next")] }), { task: "t-next", kind: "night" }, "the next ready plan starts");
  const base: NightPlanFacts = { night: true, hold: false, nightHold: false, guess: true, blocked: false, tried: false, merging: null, running: null, checkout: null };
  assert.deepEqual(nightPlan(base), { approves: false, why: "a recommended option that the planner guessed or left out" });
  assert.deepEqual(nightPlan({ ...base, guess: false }), { approves: true, text: "night mode approves it now" });
  const decisions = [
    { number: 1, hold: false, options: [{ source: "guess" }, { source: "" }] },
    { number: 2, hold: false, options: [{ source: "" }] },
    { number: 3, hold: false, options: [{ source: "measurement" }, { source: "" }] },
    { number: 4, hold: true, options: [{ source: "" }] },
    { number: 5, hold: false, options: [{}] },
    { number: 6, hold: false, options: [] },
  ];
  assert.deepEqual(guessedDefaults(decisions), [1, 2, 6], "a guess, no source or no option counts; HOLD and an older host do not");
  const body = MAIN.slice(MAIN.indexOf("function approvePlans("), MAIN.indexOf("function nextQueued("));
  assert.match(body, /guess: guessedDefaults\(task\.info\?\.decisions \?\? \[\]\)\.length > 0,/);
});

// Ticket small-faults-of-the-start-and-merge: the card says the same as the start rule does.
test("nightPlan: a plan that another automatic start takes does not wait for the user at night", () => {
  const start: StartFacts = { merging: null, runs: [], leased: null, queued: null, auto: true, night: true, tasks: [] };
  const base: NightPlanFacts = { night: true, hold: false, nightHold: false, guess: false, blocked: false, tried: false, merging: null, running: null, checkout: null };
  for (const fact of [{ guess: true }, { nightHold: true }]) {
    assert.deepEqual(chooseStart({ ...start, tasks: [{ ...candidate("t"), ...fact }] }), { task: "t", kind: "auto" });
    const facts = { ...base, ...fact, auto: true };
    assert.deepEqual(nightPlan(facts), { approves: true, text: "Dispatch approves it by itself now", byDay: true });
    assert.deepEqual(nightPlan({ ...facts, running: "t-a" }), { approves: true, text: "Dispatch approves it by itself after the work run of t-a", byDay: true });
    assert.deepEqual(nightPlan({ ...facts, hold: true }), { approves: false, why: "a HOLD decision" });
    assert.deepEqual(nightPlan({ ...facts, blocked: true }), { approves: false, why: "changed files of this task" });
    assert.equal(nightPlan({ ...facts, tried: true })?.approves, false, "an earlier try");
    assert.equal(nightPlan({ ...facts, auto: false })?.approves, false, "night mode alone does not start it");
    assert.equal(nightPlan({ ...facts, night: false }), null, "by day: no words, as before");
  }
  assert.deepEqual(nightPlan({ ...base, auto: true }), { approves: true, text: "night mode approves it now" }, "night mode starts it too");
  assert.match(body("nightPlanOf"), /auto: project\.autoApprove \|\| !!task\.info\?\.auto \|\| \(project\.startPlain && !!task\.info\?\.plain\),/);
  assert.match(MAIN, /night\.byDay \? "Dispatch approves this plan by itself\." : "Night mode approves this plan\."/, "the plan card names one cause");
});

test("nightPlan: a guarded file holds the plan at night, and the reason names it", () => {
  const base: NightPlanFacts = { night: true, hold: true, nightHold: false, guess: false, blocked: false, tried: false, merging: null, running: null, checkout: null };
  assert.deepEqual(nightPlan({ ...base, guarded: true }), { approves: false, why: "a guarded file" });
  assert.deepEqual(nightPlan({ ...base, guarded: true, auto: true }), { approves: false, why: "a guarded file" });
  assert.deepEqual(nightPlan({ ...base, guarded: false }), { approves: false, why: "a HOLD decision" });
  assert.equal(nightPlan({ ...base, night: false, guarded: true }), null);
});

test("nightPlan: night mode approves a plan without HOLD after the running work run, and names why it does not", () => {
  const base: NightPlanFacts = { night: true, hold: false, nightHold: false, blocked: false, tried: false, merging: null, running: null, checkout: null };
  assert.equal(nightPlan({ ...base, night: false, running: "t-a" }), null, "night mode off: no words");
  assert.deepEqual(nightPlan({ ...base, running: "t-a" }), { approves: true, text: "night mode approves it after the work run of t-a" });
  assert.deepEqual(nightPlan({ ...base, merging: "t-m", running: "t-a" }), { approves: true, text: "night mode approves it after the merge of t-m" });
  assert.deepEqual(nightPlan({ ...base, checkout: "t-c" }), { approves: true, text: "night mode approves it after the checkout leaves t-c's branch" });
  assert.deepEqual(nightPlan(base), { approves: true, text: "night mode approves it now" });
  assert.deepEqual(nightPlan({ ...base, hold: true, running: "t-a" }), { approves: false, why: "a HOLD decision" });
  assert.deepEqual(nightPlan({ ...base, nightHold: true }), { approves: false, why: "night mode may not start this part" });
  assert.deepEqual(nightPlan({ ...base, blocked: true }), { approves: false, why: "changed files of this task" });
  assert.deepEqual(nightPlan({ ...base, tried: true }), { approves: false, why: "night mode does not try this plan again" });
});

// Ticket add-a-fully-autonomous-switch-right-to: the switch takes the plans that night mode leaves to the user.
test("Fully autonomous starts a plan with a HOLD, a guess or no night box, and the card says so", () => {
  const start: StartFacts = { merging: null, runs: [], leased: null, queued: null, auto: false, night: true, tasks: [] };
  const base: NightPlanFacts = { night: true, hold: false, nightHold: false, guess: false, blocked: false, tried: false, merging: null, running: null, checkout: null };
  const now = { approves: true, text: "Dispatch approves it by itself now", byDay: true };
  for (const fact of [{ hold: true }, { guess: true }, { nightHold: true }]) {
    const facts = { ...start, tasks: [{ ...candidate("t"), ...fact }] };
    const label = JSON.stringify(fact);
    assert.equal(chooseStart(facts), null, `${label}: night mode alone waits`);
    assert.deepEqual(chooseStart({ ...facts, autonomous: true }), { task: "t", kind: "night" }, label);
    assert.equal(nightPlan({ ...base, ...fact })?.approves, false, label);
    assert.deepEqual(nightPlan({ ...base, ...fact, autonomous: true }), now, label);
    // `nextStep` hands the switch on with and without an order of the user, and the Queue view lists the plan.
    for (const order of [[], ["t"]]) {
      const step = { kind: "start", task: "t", start: "night" };
      assert.deepEqual(nextStep(stepFacts({ night: true, autonomous: true, order, starts: facts.tasks })), step, label);
      assert.deepEqual(takeOrder(stepFacts({ night: true, autonomous: true, order, starts: facts.tasks })), [step], label);
      assert.equal(nextStep(stepFacts({ night: true, order, starts: facts.tasks })), null, label);
    }
  }
  assert.deepEqual(nightPlan({ ...base, hold: true, guarded: true, autonomous: true }), now, "a guarded file holds no plan");
  assert.deepEqual(nightPlan({ ...base, autonomous: true }), now);
  assert.deepEqual(nightPlan({ ...base, hold: true, autonomous: true, running: "t-a" }), { approves: true, text: "Dispatch approves it by itself after the work run of t-a", byDay: true });
});

test("Fully autonomous: a blocked, a busy and an already tried plan still wait", () => {
  const start = (fact: Partial<StartCandidate>) => chooseStart({ merging: null, runs: [], leased: null, queued: null, auto: false, night: true, autonomous: true, tasks: [{ ...candidate("t"), hold: true, ...fact }] });
  assert.equal(start({ blocked: true }), null, "changed files of the user");
  assert.equal(start({ busy: true }), null);
  assert.equal(start({ tried: 100 }), null);
  assert.equal(start({ ready: false }), null);
  const base: NightPlanFacts = { night: true, autonomous: true, hold: true, nightHold: false, guess: false, blocked: false, tried: false, merging: null, running: null, checkout: null };
  assert.deepEqual(nightPlan({ ...base, blocked: true }), { approves: false, why: "changed files of this task" });
  assert.equal(nightPlan({ ...base, tried: true })?.approves, false);
});

test("Fully autonomous with Approve plans automatically: a HOLD plan gets the kind that writes the choices", () => {
  const facts: StartFacts = { merging: null, runs: [], leased: null, queued: null, auto: true, night: true, autonomous: true, tasks: [{ ...candidate("t"), hold: true }] };
  assert.deepEqual(chooseStart(facts), { task: "t", kind: "night" });
  assert.equal(chooseStart({ ...facts, autonomous: false }), null, "the setting alone leaves a HOLD to the user");
  for (const name of ["stepFacts", "nightPlanOf"]) assert.match(body(name), /autonomous: autonomousOf\(project\.host, project\.cwd\),/, name);
});

// The facts of one night with one work folder (ticket night-mode-does-not-hold-a-plan-for-the): the plan
// waits, its files have changes, and the oldest of them is from `since`.
const changesOfRun = (since: number | null | undefined, runs: { task: string; started: number | null }[]): string | null => workstart.changesOfRun(since, runs);
const nightFacts: NightPlanFacts = { night: true, hold: false, nightHold: false, guess: false, blocked: true, tried: false, merging: null, running: null, checkout: null };
const nightStart = (runs: string[], blocked: boolean) =>
  chooseStart({ merging: null, runs: runs.map((task) => ({ task })), leased: null, queued: null, auto: false, night: true, tasks: [{ ...candidate("plan"), blocked }] });
const HELD = { approves: false, why: "changed files of this task" };

test("night mode and the files of the running work run: all changes are of that run, so night mode approves", () => {
  const blockedBy = changesOfRun(1000, [{ task: "t-a", started: 1000 }]);
  assert.equal(blockedBy, "t-a");
  assert.deepEqual(nightPlan({ ...nightFacts, running: "t-a", blockedBy }), { approves: true, text: "night mode approves it after the work run of t-a" });
  assert.equal(nightStart(["t-a"], true), null, "nothing starts while that run runs");
  assert.deepEqual(nightPlan({ ...nightFacts, running: "t-a", blockedBy, hold: true }), { approves: false, why: "a HOLD decision" });
  assert.deepEqual(nightPlan({ ...nightFacts, running: "t-a", blockedBy, guess: true }), { approves: false, why: "a recommended option that the planner guessed or left out" });
  assert.deepEqual(nightPlan({ ...nightFacts, running: "t-a", blockedBy, nightHold: true }), { approves: false, why: "night mode may not start this part" });
});

test("night mode and the files of the running work run: the run ended and committed, so the plan starts", () => {
  assert.deepEqual(nightStart([], false), { task: "plan", kind: "night" });
  assert.deepEqual(nightPlan({ ...nightFacts, blocked: false }), { approves: true, text: "night mode approves it now" });
});

test("night mode and the files of the running work run: forgotten changes hold the plan", () => {
  assert.equal(changesOfRun(5000, []), null, "no work run runs, or it ended and left its files");
  assert.equal(changesOfRun(999, [{ task: "t-a", started: 1000 }]), null, "one file is older than the run");
  assert.equal(changesOfRun(undefined, [{ task: "t-a", started: 1000 }]), null, "an older host gives no time");
  assert.equal(changesOfRun(null, [{ task: "t-a", started: 1000 }]), null, "a deleted file has no time");
  assert.equal(changesOfRun(5000, [{ task: "t-a", started: null }]), null, "the start is not known");
  assert.deepEqual(nightPlan({ ...nightFacts, running: "t-a", blockedBy: null }), HELD);
  assert.deepEqual(nightPlan({ ...nightFacts, blockedBy: null }), HELD);
  assert.equal(nightStart([], true), null, "chooseStart skips the plan");
});

// Ticket an-answer-waits-in-the-queue-while: answers, a Confirm or a Continue that came while the
// checkout was on the branch of another task wait in the queue and go out by themselves later.
test("the queue: a waiting reply waits for the checkout and takes its place among the approvals", () => {
  const A = "t-nightly-routes-20261120";
  const B = "station-controls-and-bottom-bars";
  const C = "queued-plan";
  const free: QueuedFacts = { merging: null, runs: [], leased: null, checkout: null, replies: [{ task: B, at: 2_000 }] };
  // The work run of A runs on its branch: the reply of B waits.
  assert.equal(chooseQueued({ ...free, runs: [{ task: A, files: [] }], checkout: A }), null, "A's work run runs");
  // A's work run ended, but the checkout is still on A's branch: B still waits.
  assert.equal(chooseQueued({ ...free, checkout: A }), null, "the checkout is on the branch of A");
  // The checkout is back on the base: B's answers go out once.
  assert.equal(chooseQueued(free), B);
  assert.equal(chooseQueued({ ...free, checkout: B }), B, "the own branch of B does not hold it");
  // Nothing goes while the project is busy.
  assert.equal(chooseQueued({ ...free, merging: A }), null, "a merge");
  assert.equal(chooseQueued({ ...free, leased: C }), null, "a start in flight");
  // Two waiting replies: the first click first.
  assert.equal(chooseQueued({ ...free, replies: [{ task: "late", at: 5_000 }, { task: B, at: 2_000 }] }), B);
  assert.equal(chooseQueued({ ...free, replies: [] }), null);
  // The poll in small: one reply per poll; after the send, the resumed work run of B holds the project.
  const queue = [{ task: B, at: 2_000 }];
  const world = { running: A as string | null, checkout: A as string | null };
  const sent: string[] = [];
  const tick = () => {
    const task = chooseQueued({ ...free, runs: world.running ? [{ task: world.running, files: [] }] : [], checkout: world.checkout, replies: queue });
    if (!task) return;
    queue.splice(queue.findIndex((reply) => reply.task === task), 1);
    sent.push(task);
    world.running = task;
  };
  tick();
  world.running = null;
  tick();
  world.checkout = null;
  tick();
  tick();
  assert.deepEqual(sent, [B], "sent once, after the checkout was back on the base");
  // The approval of C waits for the work run of B, as chooseStart says.
  assert.equal(chooseStart({ merging: null, runs: world.running ? [{ task: world.running, files: [] }] : [], leased: null, checkout: null, queued: C, auto: false, night: false, tasks: [] }), null);
});

test("main.ts: every reply of the user goes through replyOrQueue, and approvePlans sends a waiting reply only through nextStep", () => {
  const fn = (name: string) => {
    const start = MAIN.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `main.ts has the function ${name}`);
    return MAIN.slice(start, MAIN.indexOf("\n}\n", start));
  };
  for (const name of ["sendAnswers", "permissionCard", "repeatCard"]) {
    const body = fn(name);
    assert.match(body, /replyOrQueue\(/, `${name} sends through replyOrQueue`);
    assert.doesNotMatch(body, /taskAction\([^)]*"task_reply"/, `${name} does not call task_reply itself`);
  }
  // The answers of night mode always go through the queue (ticket a-waiting-answer-gets-the-next-free-work).
  assert.match(fn("nightDefaults"), /queueReply\(/);
  assert.doesNotMatch(fn("nightDefaults"), /replyOrQueue\(|"task_reply"/);
  const queue = fn("replyOrQueue");
  assert.match(queue, /otherCheckout\(/);
  assert.match(queue, /otherReplyWaits\(/);
  assert.match(queue, /if \(!takeWait\(task\)\) return false;/);
  const approve = fn("approvePlans");
  assert.ok(approve.indexOf("nextStep(") >= 0 && approve.indexOf("nextStep(") < approve.indexOf('step?.kind === "reply"'), "nextStep chooses the reply");
  assert.ok(approve.indexOf('step?.kind === "reply"') < approve.indexOf('step?.kind !== "start"'), "a waiting reply goes before a start");
  assert.match(approve, /sendQueuedReply\(/);
  assert.equal(MAIN.split("sendQueuedReply(").length - 1, 2, "one definition and one call: only approvePlans sends a waiting reply");
  assert.match(fn("reportWaits"), /queuedReplies/);
  assert.match(fn("taskStatus"), /queuedReplyOf\(/);
});

// Ticket approve-during-a-merge-is-refused-by-the: a start that a running merge refuses goes back into the queue.
test("waitOf: the task of the merge from the refusal of an older script, else null", () => {
  assert.deepEqual(waitOf("refused: a merge of this project runs (task steam-build-uses-the-game-s-own-steam); try again when it has ended\n"), { kind: "merge", tasks: ["steam-build-uses-the-game-s-own-steam"] });
  assert.equal(waitOf("refused: these changes in files of this task are not committed; commit, stash or undo them first:\nM  Config/DefaultGame.ini"), null);
  assert.equal(waitOf(""), null);
});

test("main.ts: an Approve click and a queued approval that a merge refuses wait in the queue again", () => {
  const fn = (name: string) => {
    const start = MAIN.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `main.ts has the function ${name}`);
    return MAIN.slice(start, MAIN.indexOf("\n}\n", start));
  };
  const click = fn("approveOrQueue");
  const direct = click.slice(0, click.indexOf("busyTasks.add("));
  assert.match(direct, /approveWithDecisions\(/);
  assert.match(direct, /if \(written === null \|\| !takeWait\(task\)\) return false;/, "without a written plan the error stays on the card");
  assert.match(direct, /queueApproval\(queueKey\(task\), written, Date\.now\(\)\);/);
  const poll = fn("approvePlans");
  const queued = poll.slice(poll.indexOf('step.start === "queued"'), poll.indexOf('step.start === "night"'));
  assert.match(queued, /if \(started \|\| !approval\) return;\n\s*if \(!takeWait\(task\)\) return startFailed\(task, approval\.planTime\);/);
  assert.match(queued, /queueApproval\(key, approval\.planTime, approval\.at\);/, "it keeps its click time and goes to the end");
});

// Ticket a-worker-asks-all-its-open-questions-at: a choice that the plan has no steps for goes to the
// plan run first, without a start lease and without a place in the queue.
test("needsPlanSteps: only a choice without steps in a plan of a new host goes to the plan run", () => {
  const start = MAIN.indexOf("function needsPlanSteps(");
  assert.ok(start >= 0, "main.ts has the function needsPlanSteps");
  const code = stripTypeScriptTypes(MAIN.slice(start, MAIN.indexOf("\n}\n", start) + 2));
  const needs = new Function(`${code}\nreturn needsPlanSteps;`)() as (task: unknown, choices: unknown[]) => boolean;
  const planning = { info: { state: "planning" } };
  const decision = { options: [{ choice: "Link them", steps: false }, { choice: "Copy them", steps: false }, { choice: "Buy them", steps: true }] };
  assert.equal(needs(planning, [{ decision, answer: "Link them" }]), false, "the recommended option starts directly");
  assert.equal(needs(planning, [{ decision, answer: "Buy them" }]), false, "the plan holds its steps");
  assert.equal(needs(planning, [{ decision, answer: "Link them.", own: true }]), false, "own words that are the recommended option");
  assert.equal(needs(planning, [{ decision, answer: "Copy them" }]), true);
  assert.equal(needs(planning, [{ decision, answer: "Link them" }, { decision, answer: "Copy two", own: true }]), true);
  assert.equal(needs(planning, []), false, "a plan without decisions");
  assert.equal(needs({ info: { state: "working" } }, [{ decision, answer: "Copy them" }]), false, "a plan out of planning starts as before");
  const older = { options: [{ choice: "Link them" }, { choice: "Copy them" }] };
  assert.equal(needs(planning, [{ decision: older, answer: "Copy them" }]), false, "an older host starts the work run directly");
});

test("main.ts: a choice without steps takes no lease and no queue, and its plan does not start by itself", () => {
  const click = body("approveOrQueue");
  assert.ok(click.indexOf("needsPlanSteps(task, choices)) return approveForSteps(") < click.indexOf("approveWait(task)"), "before the wait for the project");
  assert.match(click, /needsPlanSteps\(task, choices\)\) return approveForSteps\(task, choices, saved\);/);
  const steps = body("approveForSteps");
  assert.doesNotMatch(steps, /leasedStart\(|queueApproval\(|markApproval\(|approveWait\(/);
  assert.ok(steps.indexOf("writeDecisions(task, choices)") < steps.indexOf("saved?.()"));
  assert.ok(steps.indexOf("saved?.()") < steps.indexOf('taskAction(task, "task_approve"'));
  assert.match(body("stepFacts"), /ready: planReady\(task\) && !task\.info\?\.planUpdate,/);
  assert.match(body("nightPlanOf"), /if \(task\.info\?\.planUpdate\) return null;/);
  assert.match(body("taskStatus"), /task\.info\?\.planUpdate \? " · adds the steps for your choice"/);
});

// Ticket an-approval-waits-while-a-running-work: in a project without work folders the change of a
// running work run of another task in a file of the task refuses the start with its own text; the
// approval waits in the queue until that work run has ended, and the card names it.
const RUN_REFUSAL = "refused: a work run of this project runs (task t-1) and changed these files of this task; the approval waits until it has ended:\n M shared.txt";
const DIRTY_REFUSAL = "refused: these changes in files of this task are not committed; commit, stash or undo them first:\n M shared.txt";

test("waitOf: the task of the running work run from the refusal of an older script, else null", () => {
  assert.deepEqual(waitOf(RUN_REFUSAL), { kind: "run", tasks: ["t-1"] });
  assert.equal(waitOf(DIRTY_REFUSAL), null, "a change of the user");
  assert.equal(waitOf("refused: a merge of this project runs (task t-1); try again when it has ended")?.kind, "merge");
  assert.equal(waitOf("refused: the work folder of this project is in use (task t-1); the run starts when it is free")?.kind, "folder");
});

test("runWaitHolds: the wait holds while the other work run runs, and ends with its report or a lost run", () => {
  const at = 1_000;
  assert.equal(runWaitHolds({ state: "working", reportModified: null, lost: false, at }), true);
  assert.equal(runWaitHolds({ state: "approved", reportModified: null, lost: false, at }), true);
  assert.equal(runWaitHolds({ state: "working", reportModified: 900, lost: false, at }), true, "a report older than the refusal");
  assert.equal(runWaitHolds({ state: "working", reportModified: 1_100, lost: false, at }), false, "a newer report");
  assert.equal(runWaitHolds({ state: "working", reportModified: null, lost: true, at }), false, "a lost run");
  assert.equal(runWaitHolds({ state: "done", reportModified: null, lost: false, at }), false);
  assert.equal(runWaitHolds({ state: null, reportModified: null, lost: false, at }), false, "the task is gone");
  // The wait is gone and no file of the task has a change: the queued approval starts without a click.
  const free: StartFacts = { merging: null, runs: [], leased: null, queued: "t-2", auto: false, night: false, tasks: [] };
  assert.deepEqual(chooseStart(free), { task: "t-2", kind: "queued" });
});

test("main.ts: a start that a running work run refuses waits in the queue, and the card names that run", () => {
  // `body` (below) cuts one function out of main.ts.
  const fn = body;
  const refusal = fn("takeWait");
  assert.match(refusal, /waitOf\(actionErrors\.get\(task\) \?\? ""\)/);
  assert.match(refusal, /runWaits\.set\(/);
  assert.match(refusal, /actionErrors\.delete\(task\)/);
  assert.match(fn("runWaitOf"), /runWaitHolds\(\{[^}]*lost: workLostOf\(holder\)/);
  const click = fn("approveOrQueue");
  const direct = click.slice(0, click.indexOf("busyTasks.add("));
  assert.match(direct, /takeWait\(task\)/);
  const poll = fn("approvePlans");
  const queued = poll.slice(poll.indexOf('step.start === "queued"'), poll.indexOf('step.start === "night"'));
  assert.match(queued, /!takeWait\(task\)\) return startFailed\(/);
  assert.match(fn("queueRefused"), /waits: \(\) => takeWait\(task\)/);
  assert.match(fn("approvalHolds"), /otherRun: \(\) => runWaitOf\(task\) !== null,/);
  assert.match(fn("waitFacts"), /const editing = workRuns\(tasks\)\[0\]\?\.name \?\? leased \?\? runWaitOf\(task\);/);
});

// Ticket the-page-lets-more-than-one-work-run: with N work folders up to N work runs run at the same
// time, a merge runs beside work runs, and a start or a reply that the worker script refuses for a
// folder waits in the queue. Tasks on the same files run at the same time (ticket
// two-tasks-on-the-same-files-run-together).
const run = (task: string): WorkRun => ({ task });

test("slots and runs: one run leaves a project with two work folders free, two runs make it busy", () => {
  assert.equal(projectBusy({ merging: null, runs: [run("t-1")], leased: null, slots: 2 }), false);
  assert.equal(projectBusy({ merging: null, runs: [run("t-1"), run("t-2")], leased: null, slots: 2 }), true);
  assert.equal(projectBusy({ merging: null, runs: [run("t-1"), run("t-2"), run("t-3")], leased: null, slots: 4 }), false);
  assert.equal(projectBusy({ merging: null, runs: [run("t-1")], leased: null }), true, "without slots one run makes it busy, as before");
  assert.equal(projectBusy({ merging: null, runs: [run("t-1")], leased: null, slots: 1 }), true);
  assert.equal(projectBusy({ merging: null, runs: [], leased: null, slots: 0 }), false, "a count below 1 counts as 1");
  assert.equal(projectBusy({ merging: null, runs: [run("t-1")], leased: null, slots: 0 }), true);
  for (const busy of [{ merging: "m" }, { leased: "l" }]) {
    assert.equal(projectBusy({ merging: null, runs: [], leased: null, slots: 4, ...busy }), true, JSON.stringify(busy));
  }
});

test("slots and runs: the poll starts one task per poll until every work folder is in use", () => {
  const leases = new StartLeases();
  const runs: WorkRun[] = [];
  const queue = [...QUEUED];
  const started: string[] = [];
  const tick = (reads: number) => {
    const leased = leases.holder(PROJECT, { tasks: reads, workers: reads });
    const facts: StartFacts = { merging: null, runs, slots: 2, leased, queued: null, auto: false, night: false, tasks: QUEUED.map((name) => candidate(name)) };
    facts.queued = projectBusy(facts) ? null : (queue[0] ?? null);
    const choice = chooseStart(facts);
    if (!choice) return;
    queue.shift();
    assert.equal(leases.claim(PROJECT, choice.task, { tasks: reads, workers: reads }), true);
    leases.settle(PROJECT, choice.task, reads + 1);
    started.push(choice.task);
  };
  tick(1000);
  tick(1000);
  assert.deepEqual(started, ["ignore-tasks"], "the lease holds the second poll: one start per poll");
  // The lists show the first run now: the second folder is free.
  runs.push(run("ignore-tasks"));
  tick(2000);
  assert.deepEqual(started, ["ignore-tasks", "question-card-text"]);
  runs.push(run("question-card-text"));
  tick(3000);
  tick(4000);
  assert.deepEqual(started, ["ignore-tasks", "question-card-text"], "both folders are in use: the third approval waits");
  runs.shift();
  tick(5000);
  assert.deepEqual(started, ["ignore-tasks", "question-card-text", "typing-sent-by-line"], "a run ended: the next approval starts");
});

test("same files: a start and a reply go while a run of another task with the same plan files runs", () => {
  // t-run, a, b and c all change src/main.ts; the window no longer knows or asks the files of a plan.
  const base: StartFacts = { merging: null, runs: [run("t-run")], slots: 3, leased: null, queued: null, auto: true, night: false, tasks: [] };
  assert.deepEqual(chooseStart({ ...base, tasks: [candidate("a"), candidate("b")] }), { task: "a", kind: "auto" }, "the first ready plan starts");
  assert.deepEqual(chooseStart({ ...base, queued: "b", tasks: [candidate("a"), candidate("b")] }), { task: "b", kind: "queued" }, "the queued approval starts");
  assert.deepEqual(chooseStart({ ...base, runs: [run("t-run"), run("a")], tasks: [candidate("b")] }), { task: "b", kind: "auto" }, "a third folder is free");
  const free: QueuedFacts = { merging: null, runs: [run("t-run")], slots: 2, leased: null, checkout: null, replies: [] };
  assert.equal(chooseQueued({ ...free, replies: [{ task: "c", at: 1, folder: null }] }), "c", "the reply goes");
});

test("a merge during work runs: with two work folders and one run auto-merge and night mode merge", () => {
  const free = { slots: 2, runs: [run("t-run")] };
  assert.equal(chooseNightMerge(autoDay([waiting("a")], free)), "a");
  assert.equal(chooseNightMerge(mergeNight([waiting("a")], free)), "a");
  assert.equal(chooseNightMerge(autoDay([waiting("a")], { ...free, runs: [run("t-1"), run("t-2")] })), null, "every folder is in use");
  assert.equal(chooseNightMerge(autoDay([waiting("a")], { runs: [run("t-run")] })), null, "one work folder: the run holds it, as before");
  assert.equal(chooseNightMerge(autoDay([waiting("a")], { ...free, merging: "b" })), null, "one merge at a time");
  assert.equal(chooseNightMerge(autoDay([waiting("a"), { ...waiting("b"), waits: false, busy: true }], free)), null, "a click of another task runs");
  // The poll in small: the merge holds the project while it runs; the next merge waits for it.
  let merging: string | null = null;
  const merged: string[] = [];
  for (let poll = 0; poll < 3; poll++) {
    const name = chooseNightMerge(autoDay([waiting("a", { tried: merged.includes("a") }), waiting("b", { reportTime: 200, tried: merged.includes("b") })], { ...free, merging }));
    if (name) {
      merged.push(name);
      merging = name;
    }
  }
  assert.deepEqual(merged, ["a"], "one merge at a time");
  merging = null;
  assert.equal(chooseNightMerge(autoDay([waiting("a", { tried: true }), waiting("b", { reportTime: 200 })], { ...free, merging })), "b");
});

test("chooseQueued with several work folders: a reply goes out while a folder is free", () => {
  const free: QueuedFacts = { merging: null, runs: [run("t-run")], slots: 2, leased: null, checkout: null, replies: [] };
  assert.equal(chooseQueued({ ...free, replies: [{ task: "a", at: 1, folder: null }] }), "a", "a run in another folder does not hold it");
  assert.equal(chooseQueued({ ...free, runs: [run("t-1"), run("t-2")], replies: [{ task: "a", at: 1, folder: null }] }), "a", "the folder of its session is free: it needs no other folder");
  assert.equal(chooseQueued({ ...free, replies: [{ task: "a", at: 1, folder: "t-run" }] }), "a", "another task uses the folder of its session, and folder 2 is free (ticket a-waiting-answer-goes-out-in-any-free)");
  const full = { ...free, runs: [run("t-run"), run("t-2")] };
  assert.equal(chooseQueued({ ...full, replies: [{ task: "a", at: 1, folder: "t-run" }] }), null, "other tasks use all folders");
  assert.equal(chooseQueued({ ...full, replies: [{ task: "a", at: 1, folder: "t-run" }, { task: "b", at: 2 }] }), "b", "the next reply goes: its own folder is free");
  for (const busy of [{ merging: "m" }, { leased: "l" }, { checkout: "t-other" }]) {
    assert.equal(chooseQueued({ ...free, ...busy, replies: [{ task: "a", at: 1 }] }), null, JSON.stringify(busy));
  }
  // One work folder: the rule of today, the run holds every reply, and the folder changes nothing.
  assert.equal(chooseQueued({ ...free, slots: 1, replies: [{ task: "a", at: 1 }] }), null);
  assert.equal(chooseQueued({ ...free, slots: 1, runs: [], replies: [{ task: "a", at: 1, folder: "t-run" }] }), "a");
});

test("nightPlan with several work folders: it names the tasks that use them, after a merge and before a run", () => {
  const base: NightPlanFacts = { night: true, hold: false, nightHold: false, blocked: false, tried: false, merging: null, running: null, checkout: null };
  assert.deepEqual(nightPlan({ ...base, folders: ["t-1", "t-2"] }), { approves: true, text: "night mode approves it when a work folder is free (t-1, t-2 use them)" });
  assert.deepEqual(nightPlan({ ...base, folders: ["t-1", "t-2"], running: "t-3" }), { approves: true, text: "night mode approves it when a work folder is free (t-1, t-2 use them)" });
  assert.deepEqual(nightPlan({ ...base, folders: ["t-1", "t-2"], merging: "t-m" }), { approves: true, text: "night mode approves it after the merge of t-m" });
  assert.deepEqual(nightPlan({ ...base, folders: [], running: "t-3" }), { approves: true, text: "night mode approves it after the work run of t-3" });
  assert.deepEqual(nightPlan({ ...base, folders: ["t-1", "t-2"], hold: true }), { approves: false, why: "a HOLD decision" });
});

const body = (name: string) => {
  const start = MAIN.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `main.ts has the function ${name}`);
  return MAIN.slice(start, MAIN.indexOf("\n}\n", start));
};

test("main.ts: the poll counts the runs against the work folders and holds no task for the same files", () => {
  const poll = body("approvePlans");
  assert.match(poll, /const leased = startHolder\(project\.host, project\.cwd\) \?\? tasks\.find\(\(task\) => startingOf\(task\) \|\| claimedReplies\.has\(queueKey\(task\)\)\)\?\.name \?\? null;/, "a start that prepares a work folder holds the project after a restart");
  assert.match(poll, /const busy = \{ merging: project\.merging, mergeFolder: project\.mergeFolder, \.\.\.runFacts\(project, tasks\), leased \};/);
  assert.match(poll, /startFullRun\(project, busy\.merging !== null \|\| projectBusy\(busy\) \|\| busy\.runs\.length > 0\);/, "the full run waits until no work run runs (user decision 2)");
  const step = body("stepFacts");
  assert.doesNotMatch(poll + step, /planFiles/, "no candidate and no reply carries the files of its plan");
  assert.match(step, /\{ task: task\.name, at: reply\.at, folder: replyHolder\(task, busy\.runs\), waits: busyTasks\.has\(task\) \|\| startRefused\(task\), refused: startRefused\(task\) && !busyTasks\.has\(task\) \}/, "the folder of a reply");
  assert.doesNotMatch(step, /changeCard\(|\.delete\(|\.set\(|nextQueued\(|waitingReplies\(/, "a draw of the Queue view removes no approval and no reply");
  assert.match(step, /busy: busyTasks\.has\(task\) \|\| startRefused\(task\) \|\| startingOf\(task\) !== null,/);
  const facts = body("runFacts");
  assert.match(facts, /workRuns\(tasks\)\.map\(\(task\) => \(\{ task: task\.name, held: errorHeld\(task\) \|\| \(stopContinueWaits\(task\) && idleRun\(lostWorkers\(task\)\) !== null\) \}\)\)/);
  assert.match(facts, /slots: slotsOf\(project\)/);
  assert.match(body("slotsOf"), /project\?\.workFolders \? Math\.max\(1, project\.workFolderCount\) : 1/);
  assert.match(MAIN, /workFolderCount: reply\.workFolderCount \?\? 1,\n\s*workFolderUsers: reply\.workFolderUsers \?\? \[\],/);
  assert.doesNotMatch(MAIN, /function workRun\(/, "the one run is a list now");
  assert.match(body("approvalHolds"), /busy: busyTasks\.has\(task\),\n\s*refused: startRefused\(task\),/);
  assert.match(body("waitingReplies"), /held: !!task && \(busyTasks\.has\(task\) \|\| startRefused\(task\)\)/);
  assert.ok(body("sessionFolder").includes(String.raw`/[\\/]\.dispatch[\\/]work[\\/](\d+)[\\/]?$/i`), "the number of the work folder in the folder of the session");
});

test("main.ts: a start or a reply that the script refuses for a folder goes back into the queue", () => {
  const refusal = body("takeWait");
  assert.match(refusal, /folderWaits\.set\(/);
  assert.match(refusal, /actionErrors\.delete\(task\)/);
  const poll = body("approvePlans");
  const queued = poll.slice(poll.indexOf('step.start === "queued"'), poll.indexOf('step.start === "night"'));
  assert.match(queued, /!takeWait\(task\)/);
  const later = poll.slice(poll.indexOf('step.start === "night"'));
  assert.equal(later.split("queueRefused(task, started, written)").length - 1, 3, "night, plain and auto starts go into the queue on a refusal");
  const back = body("queueRefused");
  assert.match(back, /waits: \(\) => takeWait\(task\)/);
  assert.match(back, /queueApproval\(queueKey\(task\), planTime, Date\.now\(\)\);/);
  const click = body("approveOrQueue");
  assert.match(click.slice(0, click.indexOf("busyTasks.add(")), /!takeWait\(task\)/);
  assert.match(body("sendQueuedReply"), /\} else if \(takeWait\(task\)\) \{/);
  const reply = body("replyOrQueue");
  assert.match(reply, /otherCheckout\(tasks, task\.name\) \|\| \(task\.project && replyFolderHolder\(task\) && foldersFull\(\{ merging: null, leased: null, \.\.\.runFacts\(task\.project, tasks\) \}, task\.name\)\)\) \{/);
  assert.match(reply, /if \(!takeWait\(task\)\) return false;/);
  assert.match(body("taskStatus"), /"answered · goes out when the project is free for it"/);
});

test("main.ts: the card with several work folders names all folders, also for an answer", () => {
  const facts = body("waitFacts");
  assert.match(facts, /if \(!task\.project \|\| slotsOf\(task\.project\) < 2\) \{/, "one work folder keeps the rule of today");
  assert.match(facts, /editing: leased && leased !== task\.name \? leased : null,/, "several: only the start in flight holds every start");
  assert.match(facts, /folders: holders\.length > 1 \? holders : null,/);
  assert.doesNotMatch(MAIN, /sameFiles/, "no card waits for the same files");
  assert.doesNotMatch(facts, /sessionFolder/, "an answer waits for no single folder (ticket a-waiting-answer-goes-out-in-any-free)");
  const night = body("nightPlanOf");
  assert.match(night, /projectTaskList\(project, false\)/, "the unsorted list: the sorted one calls nightPlanOf");
  assert.match(night, /const editing = several \? null : /, "several: no running task holds the plan by its files");
  assert.match(night, /folders: several \? folderHolders\(task, runs\)\.map\(label\) : \[\],/);
  assert.match(night, /running: editing && editing !== task\.name \? label\(editing\) : null,/);
  assert.match(night, /blockedBy: several \? null : changesOfRun\(task\.info\?\.leftoversSince, /, "the running work run that made the changes (ticket night-mode-does-not-hold-a-plan-for-the)");
  assert.match(body("folderHolders"), /projectTaskList\(project, false\)/);
  assert.match(body("replyFolderHolder"), /projectTaskList\(project, false\)/);
});

const folderFacts = (over: Partial<TicketFolderFacts>): TicketFolderFacts => ({ workFolders: true, running: true, merging: false, session: null, users: [], legacyUser: null, task: "t", ...over });

test("ticketFolder: the folder number of a working or merging task, else null", () => {
  assert.equal(ticketFolder(folderFacts({ workFolders: false, users: ["t"] })), null);
  assert.equal(ticketFolder(folderFacts({ session: 2 })), 2);
  assert.equal(ticketFolder(folderFacts({ users: ["x", "t"] })), 2);
  assert.equal(ticketFolder(folderFacts({ users: ["t"] })), 1);
  assert.equal(ticketFolder(folderFacts({ running: false, merging: true, users: ["a", "b", "t"] })), 3);
  assert.equal(ticketFolder(folderFacts({ running: false, users: ["x", "t"] })), null);
  assert.equal(ticketFolder(folderFacts({ users: ["x"] })), null);
  assert.equal(ticketFolder(folderFacts({ legacyUser: "t" })), 1);
});

test("ticketFolder: an answer that moved to another folder has the new number at once (ticket a-waiting-answer-goes-out-in-any-free)", () => {
  assert.equal(ticketFolder(folderFacts({ session: 1, users: ["x", "t"] })), 2, "the worker list still shows the old folder, which another task uses");
  assert.equal(ticketFolder(folderFacts({ session: 2, users: ["x", "t"] })), 2, "the worker list shows the new folder");
  assert.equal(ticketFolder(folderFacts({ session: 1, users: ["t", "t"] })), 1, "an old record of the task does not move it");
  assert.equal(ticketFolder(folderFacts({ session: 1, users: ["x", "y"] })), 1, "no record names the task");
  assert.equal(ticketFolder(folderFacts({ session: 1, users: [null, "t"] })), 1, "no other task uses the folder of its session");
});

test("folderUse: the busy work folders of a project and the share of the bar", () => {
  const use = (slots: number, runs: string[], merging: string | null = null, workFolders = true) => folderUse({ workFolders, slots, runs, merging });
  assert.deepEqual(use(4, []), { used: 0, slots: 4, share: 0 });
  assert.equal(use(4, ["a", "b"]).share, 0.5);
  assert.equal(use(1, ["a"]).share, 1);
  assert.equal(use(1, []).share, 0);
  assert.equal(use(4, ["a"], "b").used, 2);
  assert.equal(use(4, ["a"], "a").used, 1);
  assert.deepEqual(use(2, ["a", "b", "c"]), { used: 2, slots: 2, share: 1 });
  assert.equal(use(0, ["a"]).slots, 1);
  assert.equal(use(Number.NaN, []).slots, 1);
  assert.equal(use(1, ["a"], null, false).share, 1);
});

test("folderUseLabel: the text before the bar names the worktrees and the numbers", () => {
  const withFolders = folderUseLabel(true, { used: 1, slots: 2 });
  assert.equal(withFolders.label, "Worktrees 1/2");
  assert.match(withFolders.title, /1 of 2/);
  assert.equal(folderUseLabel(false, { used: 0, slots: 1 }).label, "Folder free");
  assert.equal(folderUseLabel(false, { used: 1, slots: 1 }).label, "Folder busy");
});

test("watchSignLabel: no sign without a reason, else the sign with reason and meaning", () => {
  assert.equal(watchSignLabel(undefined), null);
  assert.equal(watchSignLabel(null), null);
  assert.equal(watchSignLabel("  "), null);
  const sign = watchSignLabel("Dispatch cannot watch this project for changes (x).");
  assert.equal(sign?.text, "⚠");
  assert.match(sign?.title ?? "", /^Dispatch cannot watch this project for changes \(x\)\./);
  assert.match(sign?.title ?? "", /costs the computer more work/);
});

test("ticketFileSign: no sign without a file, else the sign names the file", () => {
  assert.equal(ticketFileSign([]), null);
  const one = ticketFileSign(["a.md"]);
  assert.equal(one?.text, "⚠ Ticket file not read: a.md");
  assert.match(one?.title ?? "", /\.dispatch\/new-tickets\/a\.md\n/);
  assert.match(one?.title ?? "", /tries again by itself\. Save the file as UTF-8 text/);
  const two = ticketFileSign(["a.md", "b.md.taking"]);
  assert.equal(two?.text, "⚠ 2 ticket files not read");
  assert.match(two?.title ?? "", /new-tickets\/a\.md\n\.dispatch\/new-tickets\/b\.md\.taking\n/);
});

test("watchSign: the window reads notWatched, shows the sign in three heads and Help names it", () => {
  assert.match(MAIN, /notWatched: reply\.notWatched \?\? null/);
  assert.match(MAIN, /unreadTicketFiles: reply\.unreadTicketFiles \?\? \[\]/);
  assert.match(MAIN, /ticketFileSign\(tasks\?\.unreadTicketFiles \?\? \[\]\)/);
  assert.equal((MAIN.match(/watchSign\(key\)/g) ?? []).length, 3);
  assert.match(MAIN, /showFolderUse\(\);\s+showWatchSigns\(\);/);
  const help = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(help, /⚠ after the name of a project means Dispatch cannot watch/);
  assert.match(help, /⚠ Ticket file not read” after the name of a project/);
});

/** The real `refreshTasks` and `showPanelTasks` of main.ts with fakes around them, on a focused project with a kept list. */
const taskReader = () => {
  const world = {
    cwd: "D:/dev/project",
    fails: false,
    list: ["task-a"],
    records: new Map<string, unknown>(),
    failed: new Set<string>(),
    stores: 0,
    draws: 0,
    starts: 0,
  };
  const code = stripTypeScriptTypes(`async ${body("refreshTasks")}\n}\n${body("showPanelTasks")}\n}`);
  const read = new Function(
    "world",
    `let tasksShown = "", taskInfos = [], dirtyLines, mergingTask, gateCommand, pushAfterMerge, autoMerge, pickChecksOn, checksAtMergeOn;
    let tasksFolder = "", tasksCwd, tasksHost;
    const projectReadFailed = world.failed;
    const taskReadTimes = new Map();
    const focusedPane = () => ({ cwd: world.cwd, host: "local" });
    const terminalRoots = { known: (host, cwd) => cwd, of: async (host, cwd) => cwd };
    const firstBackend = () => "local";
    const projectKey = (host, cwd) => host + "\\n" + cwd;
    const call = async () => {
      if (world.fails) throw new Error("connection lost");
      return { tasks: world.list, dirty: [], tickets: [] };
    };
    const roundRead = (round, key, send) => ({ readAt: 1, reply: send() });
    const hostedTasks = (host, tasks) => tasks;
    const tasksRecord = (host, cwd, reply) => reply.tasks;
    const storeProjectTasks = (key, record) => {
      world.stores += 1;
      world.records.set(key, record);
      projectReadFailed.delete(key);
    };
    const requestDraw = () => void (world.draws += 1);
    const approvePlans = () => void (world.starts += 1);
    const updateAlerts = () => {};
    ${code}
    return { refresh: refreshTasks, panel: () => ({ folder: tasksFolder, tasks: taskInfos }) };`,
  )(world) as { refresh: () => Promise<void>; panel: () => { folder: string; tasks: string[] } };
  return { world, ...read };
};

test("main.ts: no failed read deletes the list of a project", () => {
  assert.doesNotMatch(MAIN, /projectTasks\.delete\(/);
  for (const name of ["refreshTasks", "refreshFocusTasks", "applyTaskPush", "readThenDrive"]) assert.match(body(name), /projectReadFailed\.add\(key\)/, name);
  for (const name of ["approvePlans", "adoptApprovalMarks", "adoptKeptReplies", "advanceActions", "staleEntries"]) assert.match(body(name), /readableProjects\(\)/, name);
  for (const name of ["handOverApprovals", "dispatchTickets"]) assert.match(body(name), /projectReadFailed\.has\(/, name);
});

test("watchSignLabel: a failed read shows Read failed, before the reason of the watch", () => {
  const sign = watchSignLabel("Dispatch cannot watch this project for changes (x).", true);
  assert.equal(sign?.text, "⚠ Read failed");
  assert.match(sign?.title ?? "", /shows the last list\. Answers and approvals wait until the read works again\./);
  assert.deepEqual(watchSignLabel(null, true), sign, "a project without a watch reason shows it too");
  assert.equal(watchSignLabel("x", false)?.text, "⚠");
});

test("refreshTasks: a rejected task_list stores no record and keeps the last good list", async () => {
  const { world, refresh, panel } = taskReader();
  await refresh();
  assert.deepEqual(world.records.get(PROJECT), ["task-a"]);
  world.fails = true;
  await refresh();
  assert.deepEqual(world.records.get(PROJECT), ["task-a"], "the last good list stays");
  assert.equal(world.stores, 1, "the failed read stores nothing");
  assert.equal(world.starts, 1, "the failed read starts nothing");
  assert.ok(world.failed.has(PROJECT));
  assert.equal(world.draws, 2, "the window draws the failed state");
  assert.deepEqual(panel(), { folder: PROJECT, tasks: ["task-a"] }, "the side panel stays");
  world.cwd = "D:/dev/other";
  await refresh();
  assert.deepEqual(panel(), { folder: "local\nD:/dev/other", tasks: [] }, "the side panel leaves the project of the terminal before");
  assert.equal(world.records.has("local\nD:/dev/other"), false);
});

test("refreshTasks: the same list after a failed read is stored and ends the failed state", async () => {
  const { world, refresh } = taskReader();
  await refresh();
  world.fails = true;
  await refresh();
  world.fails = false;
  await refresh();
  assert.equal(world.failed.has(PROJECT), false);
  assert.equal(world.stores, 2);
  assert.equal(world.starts, 2, "the waiting items get their turn again");
  await refresh();
  assert.equal(world.stores, 2, "the same list without a failure is not stored again");
});

test("waitingReplies: a project whose last read failed drops no reply and sends none", () => {
  const cards: unknown[] = [];
  const failed = new Set<string>();
  const reply = { record: { modified: 1 } };
  const waiting = new Function(
    "projectReadFailed",
    "queuedReplies",
    "changeCard",
    "waitingRepliesRule",
    `const projectKey = (host, cwd) => host + "\\n" + cwd;
    const leaseReads = () => ({ tasks: 5, workers: 5 });
    const repliesSeen = new Map();
    const replyStands = () => true;
    const busyTasks = new Set();
    const startRefused = () => false;
    const cancelKeptReply = () => {};
    ${stripTypeScriptTypes(`${body("waitingReplies")}\n}`)}
    return waitingReplies;`,
  )(failed, new Map([[`${PROJECT}\ntask-a`, reply]]), (...args: unknown[]) => cards.push(args), waitingReplies) as (project: unknown, tasks: unknown[]) => unknown[];
  const project = { host: "local", cwd: "D:/dev/project" };
  const task = { name: "task-a" };
  failed.add(PROJECT);
  assert.deepEqual(waiting(project, []), []);
  assert.deepEqual(cards, [], "no reply is dropped");
  assert.deepEqual(waiting(project, [task]), [], "no reply goes out from an old list");
  failed.clear();
  assert.deepEqual(waiting(project, [task]), [reply], "after a good read the reply goes out");
  waiting(project, []);
  assert.deepEqual(cards, [[`${PROJECT}\ntask-a`, { reply: null }]], "a good read without the task still drops it");
});

test("nextQueued: a project whose last read failed drops no approval", () => {
  const cards: unknown[] = [];
  const failed = new Set<string>([PROJECT]);
  const next = new Function(
    "projectReadFailed",
    "changeCard",
    `const projectKey = (host, cwd) => host + "\\n" + cwd;
    const queuedNamesOf = () => ["task-a"];
    const queuedApprovals = new Map([["local\\nD:/dev/project\\ntask-a", { planTime: 1 }]]);
    const approvalChanged = () => true;
    const writesQueue = () => true;
    ${stripTypeScriptTypes(`${body("nextQueued")}\n}`)}
    return nextQueued;`,
  )(failed, (...args: unknown[]) => cards.push(args)) as (project: unknown, tasks: unknown[]) => unknown;
  const project = { host: "local", cwd: "D:/dev/project" };
  const tasks = [{ name: "task-a", info: {} }];
  assert.equal(next(project, tasks), undefined);
  assert.deepEqual(cards, [], "no approval is dropped");
  failed.clear();
  assert.equal(next(project, tasks), undefined);
  assert.deepEqual(cards, [[`${PROJECT}\ntask-a`, { approval: null }]], "a good read with a changed plan still drops it");
});

test("folderUse: the bar stands in the Focus head, the Overview card and the Map head", () => {
  assert.match(MAIN, /function showFolderUse\(/);
  assert.equal((MAIN.match(/folderBar\(/g) ?? []).length >= 4, true);
});

test("ticketFolder: the ticket card and both Plan card loops call the label helper", () => {
  assert.match(MAIN, /function ticketCard[\s\S]*?folderLabel\(ticketTask\)/);
  // Both Plan card loops build their top line with planTicketTop, which calls the label helper.
  const top = MAIN.slice(MAIN.indexOf("function planTicketTop("), MAIN.indexOf("/** An element of the SVG of the arrows. */"));
  assert.match(top, /folderLabel\(task\)/);
  const plan = MAIN.slice(MAIN.indexOf("function renderPlan"));
  assert.equal((plan.match(/planTicketTop\(/g) ?? []).length >= 2, true);
});

// Ticket 1: the plan card says before the start which answer will wait for the new work run.
const answerFacts = (over: Partial<AnswerFolderFacts>): AnswerFolderFacts => ({ slots: 2, runs: [], merging: null, users: [], waiting: [], task: "t", ...over });

test("answerFolderNote: null while a free folder holds no waiting task", () => {
  assert.equal(answerFolderNote(answerFacts({ users: ["a", "b"], waiting: ["a"] })), null, "folder 2 holds no waiting task");
  assert.equal(answerFolderNote(answerFacts({ users: ["a"], waiting: ["a"] })), null, "folder 2 has no record yet: the script makes it");
  assert.equal(answerFolderNote(answerFacts({ users: ["a", "t"], waiting: ["a"] })), null, "the record of folder 2 names this task");
  assert.equal(answerFolderNote(answerFacts({ users: ["a", "b"], runs: ["a", "b"], waiting: [] })), null, "no free folder: the run waits anyway");
});

test("answerFolderNote: the folder and the task when every free folder holds a waiting task", () => {
  assert.deepEqual(answerFolderNote(answerFacts({ users: ["a", "b"], runs: ["b"], waiting: ["a"] })), { number: 1, task: "a" });
  assert.deepEqual(answerFolderNote(answerFacts({ users: ["a", "b"], merging: "a", waiting: ["b"] })), { number: 2, task: "b" });
  assert.deepEqual(answerFolderNote(answerFacts({ users: ["a", "b"], waiting: ["a", "b"] })), { number: 1, task: "a" });
  assert.deepEqual(answerFolderNote(answerFacts({ slots: 1, users: ["a"], waiting: ["a"] })), { number: 1, task: "a" });
});

test("main.ts: the plan card shows the folder note", () => {
  const card = MAIN.slice(MAIN.indexOf("function planCard("), MAIN.indexOf("function planCard(") + 8000);
  assert.match(card, /const answerFolder = answerFolderOf\(task\);/);
  assert.match(card, /`Its work run will start in work folder \$\{answerFolder\.number\}, where \$\{labelIn\(task\.project, answerFolder\.task\)\} waits for your answer; that answer then waits until a work folder is free\.`/);
  const of = MAIN.slice(MAIN.indexOf("function answerFolderOf("), MAIN.indexOf("function folderLabel("));
  assert.match(of, /if \(!project\?\.workFolders\) return null;/);
  assert.match(of, /reportWaits\(other\) \|\| !!queuedReplyOf\(other\) \|\| !!mergeWaitOf\(other\)/);
});

test("a start that prepares a work folder: the card text and no second start of the task", () => {
  assert.deepEqual(startingText(3, "run lock: 'build StarminerEditor Development' waits since 14:57:04"), {
    title: "Starting · preparing work folder 3",
    line: "Set-up: run lock: 'build StarminerEditor Development' waits since 14:57:04",
  });
  assert.deepEqual(startingText(1, "  "), { title: "Starting · preparing work folder 1", line: "Set-up command runs" });
  // After a restart the start is only on the disk: the task is busy, and the project stays held by it.
  const starting = { ...candidate(NIGHT_PLAN), busy: true };
  const base: StartFacts = { merging: null, runs: [], leased: null, queued: null, auto: true, night: true, plain: true, tasks: [starting] };
  assert.equal(chooseStart(base), null, "the starting task does not start again");
  assert.equal(chooseStart({ ...base, leased: NIGHT_PLAN, tasks: [candidate("other")] }), null, "another task waits for the end of the set-up");
});

// Ticket work-run-starts-minutes-after-resume: two windows share one host, and only the window that
// drives the host starts work runs. An Approve while the project was paused queued the approval only in
// the localStorage of the window of the click; after Resume the other window drove and had nothing to start.
const MARK_KEY = `${PROJECT}\nt-approved-while-paused`;
type Adopt = (input: { queue: { key: string; planTime: number; at: number }[]; tasks: { key: string; ready: boolean; planTime: number | null; approved?: number | null; approvedAt?: number | null; desktop?: boolean }[]; seen: ReadonlySet<string>; phone: ReadonlySet<string>; now: number }) => { queue: { key: string; planTime: number; at: number }[]; seen: Set<string>; phone: Set<string>; changed: boolean };
/** Before this ticket every window took a marker into its queue as `adoptPhoneApprovals` did. */
const adoptToday: Adopt = ({ queue, tasks, seen, phone, now }) => {
  const next = [...queue];
  for (const task of tasks) if (task.ready && task.planTime !== null && task.approved === task.planTime && !next.some((entry) => entry.key === task.key)) next.push({ key: task.key, planTime: task.planTime, at: now });
  return { queue: next, seen: new Set(seen), phone: new Set(phone), changed: next.length !== queue.length };
};
const adopt: Adopt = (workstart as { adoptMarks?: Adopt }).adoptMarks ?? adoptToday;

test("two windows: an approval queued in window A while paused starts in window B, the driver, at the first poll after Resume", () => {
  // Window A: the click while paused writes the decisions, queues the approval, and calls the marker helper.
  const approve = MAIN.slice(MAIN.indexOf("async function approveOrQueue("), MAIN.indexOf("/** Cancels an approval that waits for the project."));
  const marked = /markApproval\(task, written\)/.test(approve);
  const windowA = [{ key: MARK_KEY, planTime: 100, at: 5_000 }];
  // The host: the task list that every window reads. The marker is there only when window A wrote it.
  const host = [{ key: MARK_KEY, ready: true, planTime: 100, approved: marked ? 100 : null, approvedAt: marked ? 5_000 : null, desktop: marked }];
  // Window B drives after Resume: its own queue is empty, so it has only what the host shows.
  const windowB = adopt({ queue: [], tasks: host, seen: new Set(), phone: new Set(), now: 9_000 });
  assert.equal(windowA.length, 1);
  assert.deepEqual(
    windowB.queue.map((entry) => entry.key),
    [MARK_KEY],
    "window B drives after Resume but has nothing to start: a desktop Approve writes no host marker, so the approval lives only in the localStorage of window A",
  );
  const facts: StartFacts = { merging: null, runs: [], leased: null, queued: windowB.queue[0]?.key.slice(windowB.queue[0].key.lastIndexOf("\n") + 1) ?? null, auto: false, night: false, tasks: [candidate("t-approved-while-paused")] };
  assert.deepEqual(chooseStart(facts), { task: "t-approved-while-paused", kind: "queued" }, "the first poll of window B after Resume starts the queued approval");
  assert.equal(windowB.queue[0]?.at, 5_000, "window B keeps the click time of window A");
  assert.equal(windowB.phone.has(MARK_KEY), false, "a desktop approval is no phone approval");
});

test("adoptMarks: new markers in click order, a seen marker that went drops, a just-queued approval stays", () => {
  const k = (name: string) => `${PROJECT}\n${name}`;
  const task = (name: string, approved: number | null, at: number | null, desktop?: boolean) => ({ key: k(name), ready: true, planTime: 100, approved, approvedAt: at, desktop });
  const first = adopt({ queue: [{ key: k("local"), planTime: 100, at: 1 }], tasks: [task("local", null, null), task("late", 100, 30, true), task("early", 100, 20), task("old-host", 100, null)], seen: new Set(), phone: new Set(), now: 50 });
  assert.deepEqual(first.queue, [{ key: k("local"), planTime: 100, at: 1 }, { key: k("early"), planTime: 100, at: 20 }, { key: k("late"), planTime: 100, at: 30 }, { key: k("old-host"), planTime: 100, at: 50 }]);
  assert.equal(first.changed, true);
  assert.deepEqual([...first.seen].sort(), [k("early"), k("late"), k("old-host")]);
  // A marker without the word `desktop` came from the phone, also from an older host.
  assert.deepEqual([...first.phone].sort(), [k("early"), k("old-host")]);
  // The next read: "early" was cancelled in another window (its marker went while the plan is ready); "local"
  // has no marker yet (the read began before the mark call ended) and stays; a plan that left planning keeps its entry.
  const second = adopt({ queue: first.queue, tasks: [task("local", null, null), task("late", 100, 30, true), task("early", null, null), { ...task("old-host", null, null), ready: false }], seen: first.seen, phone: first.phone, now: 60 });
  assert.deepEqual(second.queue.map((entry) => entry.key), [k("local"), k("late"), k("old-host")]);
  assert.equal(second.seen.has(k("early")), false);
  assert.equal(second.phone.has(k("early")), false);
  assert.equal(second.changed, true);
  // A marker of an older plan time is no approval of this plan.
  const stale = adopt({ queue: [], tasks: [{ ...task("x", 99, 5), planTime: 100 }], seen: new Set(), phone: new Set(), now: 1 });
  assert.deepEqual(stale.queue, []);
  assert.equal(stale.changed, false);
});

test("main.ts: each queue path writes the host marker, and every window adopts every marker", () => {
  const approve = MAIN.slice(MAIN.indexOf("async function approveOrQueue("), MAIN.indexOf("/** Cancels an approval that waits for the project."));
  assert.equal(approve.match(/markApproval\(task, written\);/g)?.length, 2, "both queue paths of approveOrQueue");
  const refused = MAIN.slice(MAIN.indexOf("function queueRefused("), MAIN.indexOf("function nextQueued("));
  assert.match(refused, /markApproval\(task, planTime\);/);
  const plans = MAIN.slice(MAIN.indexOf("function approvePlans(): void {"), MAIN.indexOf("function adoptApprovalMarks(): void {"));
  assert.match(plans, /adoptApprovalMarks\(\);/);
  assert.match(plans, /queueApproval\(key, approval\.planTime, approval\.at\);[\s\S]{0,200}markApproval\(task, approval\.planTime\);/, "a refused queued start writes its marker again");
  assert.match(plans, /markedApprovals\.delete\(key\);/, "the start uses the marker up");
  const adoption = MAIN.slice(MAIN.indexOf("function adoptApprovalMarks(): void {"), MAIN.indexOf("function adoptApprovalMarks(): void {") + 2000);
  assert.match(adoption, /adoptMarks\(/);
  const mark = MAIN.slice(MAIN.indexOf("function markApproval("), MAIN.indexOf("function markApproval(") + 800);
  assert.match(mark, /"task_approve_mark"/);
  assert.match(mark, /console\.warn\(/);
});

// Ticket the-host-keeps-the-approval-queue-and: the queue stands on the board of the host.
test("main.ts: the approvals change only through changeCard, and a task read changes them only in the driving window", () => {
  assert.match(MAIN, /facts\.approvals = \{ \[task\]: change\.approval \};/, "changeCard writes the kind");
  assert.match(body("queueApproval"), /changeCard\(key, \{ approval: \{ planTime, at, place \} \}\);/);
  assert.match(body("cancelQueued"), /changeCard\(queueKey\(task\), \{ approval: null \}\);/);
  assert.match(body("writesQueue"), /return !boardHosts\.has\(host\) \|\| driverOf\(host\);/);
  assert.match(body("adoptApprovalMarks"), /if \(writesQueue\(keyHost\(key, LOCAL\)\)\) changeCard\(key, \{ approval: null \}\);[\s\S]*else markedApprovals\.add\(key\);/, "another window keeps the key of a removal that it does not write");
  assert.match(body("adoptApprovalMarks"), /!queuedApprovals\.has\(entry\.key\) && writesQueue\(keyHost\(entry\.key, LOCAL\)\)\) queueApproval\(/);
  assert.match(body("nextQueued"), /if \(writesQueue\(project\.host\)\) changeCard\(key, \{ approval: null \}\);\n\s*continue;/, "a draw in another window changes nothing");
  const take = body("takeBoard");
  assert.ok(take.indexOf("oldApprovals.set(key, approval);") > 0 && take.indexOf("oldApprovals.set(key, approval);") < take.indexOf("cancelledMarks.set(key,"), "the old approvals leave the queue before the guards");
  const load = MAIN.indexOf("\n  loadQueued();");
  assert.ok(load > 0 && load < MAIN.indexOf("takeBoard(host, state.board, boardWrites.get(host) ?? 0);", load), "the old approvals load before the first board");
  assert.ok(MAIN.lastIndexOf('call(host, "shared_load")', load) > 0 && !MAIN.slice(MAIN.lastIndexOf('call(host, "shared_load")', load), load).includes("takeBoard("), "no board of the start comes before them");
});

// Ticket pipeline-tickets-use-at-most-a-set: with 3 work folders and a limit of 1, while pipeline task
// A runs, pipeline task B waits and product task C starts in a free folder.
const CAP: PipelineCap = { limit: 1, tasks: ["A", "B"] };

test("pipelineHolders: the running pipeline tasks hold a pipeline task at the limit, never a product task", () => {
  assert.deepEqual(pipelineHolders(CAP, 3, [run("A")], "B"), ["A"]);
  assert.deepEqual(pipelineHolders(CAP, 3, [run("A")], "C"), [], "a product task does not wait for the limit");
  assert.deepEqual(pipelineHolders({ ...CAP, limit: 0 }, 3, [run("A")], "B"), [], "0 is no limit");
  assert.deepEqual(pipelineHolders(undefined, 3, [run("A")], "B"), [], "no setting: no limit");
  assert.deepEqual(pipelineHolders(CAP, 1, [run("A")], "B"), [], "one work folder: no limit");
  assert.deepEqual(pipelineHolders(CAP, undefined, [run("A")], "B"), [], "without slots: no limit");
  assert.deepEqual(pipelineHolders({ ...CAP, limit: 2 }, 3, [run("A")], "B"), [], "limit 2 with one pipeline run: B starts");
  assert.deepEqual(pipelineHolders(CAP, 3, [run("B")], "B"), [], "the task itself is not counted");
  assert.deepEqual(pipelineHolders(CAP, 3, [run("C")], "B"), [], "a product run does not use the limit");
  assert.deepEqual(pipelineHolders({ limit: 2, tasks: ["A", "B", "D"] }, 4, [run("A"), run("C"), run("D")], "B"), ["A", "D"]);
});

test("chooseStart: a pipeline task over the limit waits and a product task starts in the free folder", () => {
  const base: StartFacts = { merging: null, runs: [run("A")], slots: 3, leased: null, queued: null, auto: true, night: false, pipeline: CAP, tasks: [candidate("B"), candidate("C")] };
  assert.deepEqual(chooseStart(base), { task: "C", kind: "auto" });
  assert.deepEqual(chooseStart({ ...base, queued: "B" }), { task: "C", kind: "auto" }, "a capped queued approval counts as none");
  assert.equal(chooseStart({ ...base, queued: "B", auto: false }), null, "the capped approval stays queued; nothing else is ready to start");
  assert.deepEqual(chooseStart({ ...base, pipeline: { ...CAP, limit: 0 } }), { task: "B", kind: "auto" }, "0 is no limit");
  assert.deepEqual(chooseStart({ ...base, pipeline: undefined }), { task: "B", kind: "auto" }, "no setting: as before");
  assert.deepEqual(chooseStart({ ...base, runs: [] }), { task: "B", kind: "auto" }, "A ended: B starts");
  assert.deepEqual(chooseStart({ ...base, runs: [], queued: "B" }), { task: "B", kind: "queued" }, "A ended: the queued approval of B starts");
  assert.deepEqual(chooseStart({ ...base, slots: 1, runs: [] }), { task: "B", kind: "auto" }, "one work folder: as before");
});

test("nightPlan with the limit of pipeline work runs: it names the pipeline tasks, after all folders and a merge", () => {
  const base: NightPlanFacts = { night: true, hold: false, nightHold: false, blocked: false, tried: false, merging: null, running: null, checkout: null };
  assert.deepEqual(nightPlan({ ...base, pipeline: { tasks: ["A"], limit: 1 } }), { approves: true, text: "night mode approves it when a pipeline work run ends (A uses the limit of 1)" });
  assert.deepEqual(nightPlan({ ...base, pipeline: { tasks: ["A", "D"], limit: 2 } }), { approves: true, text: "night mode approves it when a pipeline work run ends (A, D use the limit of 2)" });
  assert.deepEqual(nightPlan({ ...base, pipeline: { tasks: [], limit: 1 } }), { approves: true, text: "night mode approves it now" });
  assert.deepEqual(nightPlan({ ...base, pipeline: { tasks: ["A"], limit: 1 }, folders: ["t-1", "t-2"] }), { approves: true, text: "night mode approves it when a work folder is free (t-1, t-2 use them)" });
  assert.deepEqual(nightPlan({ ...base, pipeline: { tasks: ["A"], limit: 1 }, merging: "t-m" }), { approves: true, text: "night mode approves it after the merge of t-m" });
});

test("main.ts: the start, the queue, the card and night mode follow the limit of pipeline work runs", () => {
  assert.match(MAIN, /pipelineFolders: reply\.pipelineFolders \?\? 0,/);
  assert.match(MAIN, /workFolderCount: reply\.workFolderCount \?\? 1,\n\s*workFolderUsers: reply\.workFolderUsers \?\? \[\],/);
  const cap = body("pipelineCap");
  assert.match(cap, /project\.workFolders \? project\.pipelineFolders : 0/, "without Work folder: no limit");
  assert.match(cap, /ticket\.fields\?\.pipeline === true/);
  assert.match(cap, /ticket\.task \|\| ticket\.id/);
  assert.match(body("pipelineWait"), /pipelineHolders\(pipelineCap\(project\), slotsOf\(project\), runs, task\.name\)/);
  assert.match(body("stepFacts"), /pipeline: pipelineCap\(project\),/);
  assert.match(body("nextQueued"), /if \(!holds\.blocked && !holds\.waits && pipelineWait\(task, runFacts\(project, tasks\)\.runs\)\.length === 0\) return task;/);
  const facts = body("waitFacts");
  const several = facts.slice(facts.indexOf("const { runs } = runFacts(task.project, tasks);"));
  assert.match(several, /pipeline: pipeline\.length > 0 \? \{ tasks: pipeline, limit: task\.project\.pipelineFolders \} : null,/);
  assert.doesNotMatch(facts.slice(0, facts.indexOf("const { runs } = runFacts(task.project, tasks);")), /pipeline/, "one work folder: no limit");
  assert.match(body("nightPlanOf"), /pipeline: \{ tasks: pipelineWait\(task, runs\)\.map\(label\), limit: project\.pipelineFolders \},/);
  const wait = readFileSync(new URL("../src/waitreason.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const answer = wait.slice(wait.indexOf("export function answerWait("), wait.indexOf("\n}\n", wait.indexOf("export function answerWait(")));
  assert.doesNotMatch(answer, /pipeline/, "replies, resumes and Run checks never wait for the limit");
});

// Ticket a-work-run-that-ends-on-an-api-error: a work run that stopped at a connection error keeps its
// place until the Continue of Dispatch went out.
const heldRun = (task: string): WorkRun => ({ task, held: true });

/** `workRuns` and `runFacts` of main.ts as they stand there, with the rule of the stop from the test. `idle`: a run that is idle, and its Continue of "Fully autonomous" waits. */
function pageRuns(held: string, idle = ""): (project: object, tasks: object[]) => { runs: WorkRun[]; slots: number } {
  const source = ["workRuns", "slotsOf", "runFacts"].map((name) => `${body(name)}\n}\n`).join("\n");
  return new Function("errorHeld", "workRunsRule", "stopContinueWaits", "idleRun", "lostWorkers", `${stripTypeScriptTypes(source)}\nreturn runFacts;`)((task: { name: string }) => task.name === held, workRuns, (task: { name: string }) => task.name === idle, () => ({}), () => []);
}

test("the incident of 2026-12-21: the approval of another task does not get the folder of the stopped run", () => {
  // 13:57:20 UTC: the run in folder 2 ended with "Request timed out". Folder 1 has another run, and an
  // approval waits. At the next poll, six seconds later, that approval started in folder 2.
  const STOPPED = "t-20261105T221430000Z-b5d17c29";
  const project = { workFolders: true, workFolderCount: 2 };
  const task = (name: string, state: string) => ({ name, info: { state: "working", report: null }, workers: [{ id: name, state }] });
  const tasks = [task("t-other-run", "working"), task(STOPPED, "done")];
  const facts = pageRuns(STOPPED)(project, tasks);
  const start: StartFacts = { merging: null, leased: null, ...facts, queued: "t-approved", auto: false, night: false, tasks: [] };
  assert.equal(chooseStart(start), null, "the approval waits");
  assert.deepEqual(facts, { runs: [{ task: "t-other-run", held: false }, { task: STOPPED, held: true }], slots: 2 });
  // Three minutes later its Continue goes out.
  const queue: QueuedFacts = { merging: null, leased: null, ...facts, checkout: null, replies: [{ task: STOPPED, at: 1_000, folder: null }] };
  assert.equal(chooseQueued(queue), STOPPED);
});

// Ticket fully-autonomous-starts-a-stopped-run: an idle run holds its place, so its own Continue would wait for ever.
test("the Continue to an idle run goes out also with one work folder", () => {
  const tasks = [{ name: "t-idle", info: { state: "working", report: null }, workers: [{ id: "w-1", state: "working" }] }];
  const queue = (idle: string): QueuedFacts => ({ merging: null, leased: null, ...pageRuns("", idle)({}, tasks), checkout: null, replies: [{ task: "t-idle", at: 1_000, folder: null }] });
  assert.equal(chooseQueued(queue("t-idle")), "t-idle");
  assert.equal(chooseQueued(queue("")), null, "any other reply waits as before");
});

test("a held run blocks a start and a merge like a running one", () => {
  const full = { slots: 2, runs: [run("t-1"), heldRun("t-stop")] };
  assert.equal(projectBusy({ merging: null, leased: null, ...full }), true);
  assert.equal(chooseNightMerge(autoDay([waiting("a")], full)), null, "no merge takes its folder");
  assert.equal(chooseNightMerge(autoDay([waiting("a")], { runs: [heldRun("t-stop")] })), null, "one work folder");
  assert.equal(projectBusy({ merging: null, leased: null, runs: [heldRun("t-stop")] }), true);
});

test("the reply of a held task goes: its own place does not block it, and it goes before an earlier reply", () => {
  const one: QueuedFacts = { merging: null, runs: [heldRun("t-stop")], leased: null, checkout: null, replies: [{ task: "t-stop", at: 9 }] };
  assert.equal(chooseQueued(one), "t-stop", "one work folder");
  assert.equal(chooseQueued({ ...one, replies: [{ task: "b", at: 1 }] }), null, "the reply of another task waits");
  assert.equal(chooseQueued({ ...one, replies: [{ task: "b", at: 1 }, { task: "t-stop", at: 9 }] }), "t-stop", "before an earlier reply");
  assert.equal(chooseQueued({ ...one, runs: [run("t-1"), heldRun("t-stop")] }), null, "a run of another task uses the one folder");
  // After a restart two stops can hold one folder: they do not wait for each other.
  assert.equal(chooseQueued({ ...one, runs: [heldRun("t-stop"), heldRun("t-2")] }), "t-stop");
  const two: QueuedFacts = { ...one, slots: 2, runs: [run("t-1"), heldRun("t-stop")] };
  assert.equal(chooseQueued(two), "t-stop", "two work folders");
  assert.equal(chooseQueued({ ...two, replies: [{ task: "b", at: 2, folder: null }, { task: "t-stop", at: 9 }] }), "t-stop", "before an earlier reply, with two work folders");
  assert.equal(chooseQueued({ ...two, replies: [{ task: "t-stop", at: 9, folder: "t-1" }] }), "t-stop", "its own place does not count, so a folder is free for it");
  assert.equal(chooseQueued({ ...two, runs: [run("t-1"), run("t-2")], replies: [{ task: "t-stop", at: 9, folder: "t-1" }] }), null, "other tasks use all folders");
  for (const busy of [{ merging: "m" }, { leased: "l" }, { checkout: "t-other" }]) {
    assert.equal(chooseQueued({ ...one, ...busy }), null, JSON.stringify(busy));
    assert.equal(chooseQueued({ ...two, ...busy }), null, JSON.stringify(busy));
  }
});

test("main.ts: the own place of a held task holds neither its reply nor the words of its card", () => {
  assert.match(body("replyHolder"), /others\.length >= slotsOf\(task\.project\)/);
  assert.match(body("folderHolders"), /others\.length >= slots/);
  assert.match(body("earlierApproval"), /errorHeld\(task\)/);
});

// Ticket a-queue-view-shows-the-order-of-all: one rule for the step of the poll and for the Queue view.
const stepFacts = (more: Partial<StepFacts> = {}): StepFacts => ({
  merging: null, runs: [], slots: 2, leased: null, night: false, auto: false, plain: false, autoMerge: false, gate: true, checkout: null, approvals: [], replies: [], starts: [], merges: [], ...more,
});
const approved = (task: string, at: number, more: { blocked?: boolean; waits?: boolean; refused?: boolean } = {}) => ({ task, at, blocked: false, waits: false, ...more });
const runOf = (task: string, held = false): WorkRun => ({ task, held });
const names = (steps: Step[]) => steps.map((step) => step.task);

test("nextStep: a merge goes first, then a reply, then a start", () => {
  const facts = stepFacts({ autoMerge: true, merges: [waiting("m")], replies: [{ task: "r", at: 1 }], approvals: [approved("a", 2)] });
  assert.deepEqual(nextStep(facts), { kind: "merge", task: "m" });
  assert.deepEqual(nextStep({ ...facts, autoMerge: false }), { kind: "reply", task: "r" });
  assert.deepEqual(nextStep({ ...facts, autoMerge: false, replies: [] }), { kind: "start", task: "a", start: "queued" });
  assert.equal(nextStep(stepFacts()), null);
});

// Ticket a-waiting-answer-gets-the-next-free-work: a started task goes on before a new one starts.
test("nextStep: a waiting answer goes before each new start", () => {
  const answer = { kind: "reply", task: "r" };
  const facts = stepFacts({ runs: [runOf("x")], approvals: [approved("a", 1)], replies: [{ task: "r", at: 2, folder: "x" }] });
  assert.deepEqual(nextStep(facts), answer, "the plan was approved before the answer");
  assert.deepEqual(nextStep({ ...facts, order: ["a"] }), answer, "the plan has a place, and the answer has none");
  assert.deepEqual(nextStep({ ...facts, order: ["a", "r"] }), answer, "the plan has the higher place");
  const ready = { ...facts, approvals: [], starts: [candidate("s")] };
  for (const own of [{ night: true }, { auto: true }]) {
    assert.deepEqual(nextStep({ ...ready, ...own }), answer, `the plan starts by itself: ${JSON.stringify(own)}`);
    assert.deepEqual(nextStep({ ...ready, ...own, order: ["s"] }), answer, `also with a place: ${JSON.stringify(own)}`);
  }
  // The script refused the answer for a work folder in the last minute: the folder stays free for its next try.
  const refused = { ...facts, replies: [{ task: "r", at: 2, folder: "x", waits: true, refused: true }] };
  for (const order of [[], ["a"], ["r"], ["a", "r"]]) assert.equal(nextStep({ ...refused, order }), null, `a refused answer, order ${order}`);
  assert.equal(nextStep({ ...refused, approvals: [], starts: [candidate("s")], night: true }), null, "nor a start of night mode");
  assert.equal(nextStep({ ...facts, replies: [{ task: "r", at: 2, waits: true }] })?.task, "a", "a click that runs holds no start");
  // What keeps its place before the answers.
  assert.equal(nextStep({ ...facts, order: ["a"], first: "a" })?.task, "a", "the mark First");
  const firstRefused = { ...facts, approvals: [approved("a", 1, { waits: true, refused: true }), approved("b", 2)], order: ["a"], first: "a" };
  assert.equal(nextStep(firstRefused), null, "a refused start of the first task holds the answer, and no other start takes the folder");
  assert.deepEqual(nextStep({ ...facts, autoMerge: true, merges: [waiting("m")] }), { kind: "merge", task: "m" }, "a merge");
  const lost = { ...facts, runs: [runOf("lost", true)], replies: [...facts.replies, { task: "lost", at: 9 }] };
  assert.equal(nextStep(lost)?.task, "lost", "the Continue of a stopped run that keeps its folder");
  assert.equal(nextStep({ ...facts, mergeFolder: true, merging: "r" })?.task, "a", "an answer whose own task merges lets the plan start");
  assert.equal(nextStep({ ...facts, checkout: "a" })?.task, "a", "so does an answer that waits for the checkout");
  assert.equal(nextStep({ ...facts, replies: [], pipeline: { limit: 1, tasks: ["x", "a"] } }), null, "a pipeline plan over the limit waits");
});

// Ticket the-next-part-of-a-chain-starts-next-and.
test("nextStep: the next part of a chain starts before each other plan without a place", () => {
  const facts = stepFacts({ approvals: [approved("a", 1), approved("p", 9)], next: ["p"] });
  const part = { kind: "start", task: "p", start: "queued" };
  assert.deepEqual(nextStep(facts), part, "approved last, started first");
  assert.equal(nextStep({ ...facts, next: [] })?.task, "a", "no next part: the order of the queue");
  assert.equal(nextStep({ ...facts, next: undefined })?.task, "a", "an older host gives none");
  // What goes before the next part.
  assert.deepEqual(nextStep({ ...facts, autoMerge: true, merges: [waiting("m")] }), { kind: "merge", task: "m" });
  assert.deepEqual(nextStep({ ...facts, replies: [{ task: "r", at: 99 }] }), { kind: "reply", task: "r" });
  assert.equal(nextStep({ ...facts, order: ["a"] })?.task, "a", "a task with a place");
  assert.equal(nextStep({ ...facts, order: ["a"], first: "a" })?.task, "a", "the task with the mark First");
  // A next part that starts by itself goes before a plan that the user approved with a click (user decision 3).
  const byItself = { ...facts, approvals: [approved("a", 1)], starts: [candidate("s"), candidate("p")] };
  assert.deepEqual(nextStep({ ...byItself, night: true }), { kind: "start", task: "p", start: "night" });
  assert.deepEqual(nextStep({ ...byItself, auto: true }), { kind: "start", task: "p", start: "auto" });
  assert.equal(nextStep(byItself)?.task, "a", "by day it waits for the click");
  assert.equal(nextStep({ ...byItself, night: true, approvals: [approved("a", 1), approved("q", 2)], next: ["p", "q"] })?.task, "q", "of two next parts the approved one goes first");
  // At night a part without the night box waits, and the other plan starts.
  const held = { ...facts, night: true, approvals: [], starts: [{ ...candidate("p"), nightHold: true }, candidate("s")] };
  assert.deepEqual(nextStep(held), { kind: "start", task: "s", start: "night" });
  // A next part that cannot start lets the other plan start.
  for (const more of [{ blocked: true }, { waits: true, refused: true }]) assert.equal(nextStep({ ...facts, approvals: [approved("a", 1), approved("p", 9, more)] })?.task, "a", JSON.stringify(more));
  assert.equal(nextStep({ ...facts, runs: [runOf("x")], pipeline: { limit: 1, tasks: ["x", "p"] } })?.task, "a", "a pipeline part over the limit");
  assert.equal(nextStep({ ...facts, mergeFolder: true, merging: "p" })?.task, "a", "a part that merges now");
  // The Queue view shows the same order.
  assert.deepEqual(names(takeOrder({ ...facts, slots: 1, replies: [{ task: "r", at: 99 }] })), ["r", "p", "a"]);
  assert.deepEqual(names(takeOrder({ ...facts, runs: [runOf("x"), runOf("y")] })), ["p", "a"], "also while every folder is in use");
});

test("main.ts: the next parts come from the task list, and stand first in the queue of the approvals", () => {
  assert.match(body("stepFacts"), /next: nextPartsOf\(folder\),/);
  assert.match(body("nextPartsOf"), /task\.partBefore \? \[task\.name\] : \[\]/);
  const queued = body("queuedNamesOf");
  const code = stripTypeScriptTypes(`${queued}\n}`);
  const run = new Function("queuedApprovals", "placedNames", "nextPartsOf", "userOrdered", `${code}\nreturn queuedNamesOf("k");`);
  const queue = new Map(["a", "b", "p", "q"].map((name) => [`k\n${name}`, {}]));
  assert.deepEqual(run(queue, () => [], () => ["q", "p"], userOrdered), ["p", "q", "a", "b"]);
  assert.deepEqual(run(queue, () => ["b"], () => ["p"], userOrdered), ["b", "p", "a", "q"], "a place of the user goes first");
  assert.deepEqual(run(queue, () => [], () => [], userOrdered), ["a", "b", "p", "q"]);
});

// Tickets a-work-folder-that-only-merges and new-tasks-and-answers-start-while-a: the fact goes through nextStep,
// and a running merge holds only its own task.
test("nextStep: with the merge folder a merge goes while every work folder is in use, and a start goes while a merge runs", () => {
  const facts = stepFacts({ slots: 2, runs: [runOf("a"), runOf("b")], autoMerge: true, merges: [waiting("m")], approvals: [approved("s", 1)] });
  assert.equal(nextStep(facts), null);
  assert.deepEqual(nextStep({ ...facts, mergeFolder: true }), { kind: "merge", task: "m" });
  const during = { ...facts, merging: "m", runs: [], merges: [waiting("n")] };
  assert.deepEqual(nextStep({ ...during, mergeFolder: true }), { kind: "start", task: "s", start: "queued" }, "no second merge, but the plan starts");
  assert.equal(nextStep(during), null, "switch off: a running merge holds a start");
  assert.equal(projectBusy({ merging: null, leased: null, slots: 2, runs: [runOf("a"), runOf("b")], mergeFolder: true }), true, "no work run starts in the merge folder");
});

// The fault search of 2026-12-23: a queued approval of the task that merges held each other approval and reply.
test("nextStep: with the merge folder the approval of the merging task holds no other approval and no reply", () => {
  const facts = stepFacts({ mergeFolder: true, merging: "m", approvals: [approved("m", 1), approved("b", 2)], replies: [{ task: "r", at: 3 }] });
  assert.deepEqual(nextStep(facts), { kind: "reply", task: "r" });
  assert.deepEqual(nextStep({ ...facts, approvals: [approved("m", 1)] }), { kind: "reply", task: "r" }, "the reply does not wait for the approval of the merging task");
  assert.deepEqual(nextStep({ ...facts, replies: [] }), { kind: "start", task: "b", start: "queued" });
  assert.deepEqual(nextStep(stepFacts({ mergeFolder: true, merging: "m", mergeGroup: ["m", "g"], approvals: [approved("g", 1), approved("b", 2)] })), { kind: "start", task: "b", start: "queued" }, "a task of the merging group");
  assert.equal(nextStep({ ...facts, approvals: [approved("m", 1)], replies: [] }), null, "the approval of the merging task itself waits");
  assert.deepEqual(names(takeOrder(facts)), ["r", "b", "m"], "the Queue view shows the same order; the merging task starts after its merge");
});

// Ticket new-tasks-and-answers-start-while-a.
test("a merge in the merge folder holds only its own task: a plan starts and an answer of another task goes", () => {
  for (const slots of [1, 2]) {
    const busy = { merging: "m", leased: null, slots, runs: [] };
    const start: StartFacts = { ...busy, queued: "s", auto: false, night: false, tasks: [] };
    const reply: QueuedFacts = { ...busy, checkout: null, replies: [{ task: "m", at: 1 }, { task: "r", at: 2 }] };
    const on = { mergeFolder: true };
    assert.equal(projectBusy({ ...busy, ...on }), false, `${slots}`);
    assert.deepEqual(chooseStart({ ...start, ...on }), { task: "s", kind: "queued" }, `${slots}`);
    assert.equal(chooseStart({ ...start, ...on, queued: "m" }), null, "the merging task itself waits");
    assert.deepEqual(chooseStart({ ...start, ...on, queued: null, night: true, tasks: [candidate("m"), candidate("n")] }), { task: "n", kind: "night" });
    assert.equal(chooseQueued({ ...reply, ...on }), "r", "the earlier answer of the merging task lets the next one pass");
    assert.equal(chooseQueued({ ...reply, ...on, replies: [{ task: "m", at: 1 }] }), null, "the answer of the merging task waits");
    assert.equal(chooseQueued({ ...reply, ...on, runs: [heldRun("m")], replies: [{ task: "m", at: 1 }] }), null, "also its Continue");
    // What else holds the project still does.
    assert.equal(chooseStart({ ...start, ...on, leased: "l" }), null);
    assert.equal(chooseQueued({ ...reply, ...on, leased: "l" }), null);
    const full = Array.from({ length: slots }, (_, at) => runOf(`run-${at}`));
    assert.equal(chooseStart({ ...start, ...on, runs: full }), null);
    assert.equal(chooseQueued({ ...reply, ...on, runs: full, replies: [{ task: "r", at: 2, folder: "run-0" }] }), null);
    // With the switch off a merge holds every start and every answer.
    for (const off of [{}, { mergeFolder: false }]) {
      assert.equal(projectBusy({ ...busy, ...off }), true);
      assert.equal(chooseStart({ ...start, ...off }), null);
      assert.equal(chooseQueued({ ...reply, ...off }), null);
    }
  }
  assert.equal(mergeHolder({ merging: "m", mergeFolder: true }, "a"), null);
  assert.equal(mergeHolder({ merging: "m", mergeFolder: true }, "m"), "m");
  assert.equal(mergeHolder({ merging: "m" }, "a"), "m");
  assert.equal(mergeHolder({ merging: null, mergeFolder: true }, "a"), null);
});

test("takeOrder and an order of the user: the answer of the merging task comes after the steps that go during its merge", () => {
  const facts = stepFacts({ mergeFolder: true, merging: "m", replies: [{ task: "m", at: 1 }, { task: "r", at: 2 }], approvals: [approved("s", 3)] });
  assert.deepEqual(names(takeOrder(facts)), ["r", "s", "m"]);
  assert.equal(nextStep({ ...facts, order: ["m", "s"], first: "m" })?.task, "r", "a place does not bring the merging task before its merge ends");
  assert.deepEqual(names(takeOrder({ ...facts, mergeFolder: false })), ["m", "r", "s"], "switch off: nothing goes before the merge ends");
});

test("main.ts: a merge in the merge folder holds only its own task, and the full run waits for every merge", () => {
  const poll = body("approvePlans");
  assert.match(poll, /startFullRun\(project, busy\.merging !== null \|\| projectBusy\(busy\)/);
  assert.match(poll, /startArchiveRun\(project, busy\.merging !== null, /);
  assert.match(body("earlierApproval"), /projectBusy\(\{ merging: project\.merging, mergeFolder: project\.mergeFolder, /);
  assert.match(body("nightPlanOf"), /mergeHolder\(project, task\.name\)/);
  const facts = body("waitFacts");
  assert.match(facts, /const ownMerge = mergeFolder && mergeRunning\(task\);/);
  assert.equal(facts.split(/mergeFolder,\s+ownMerge,/).length - 1, 2, "both returns give the two facts");
  // The answer waits in the queue, before the send and after a refusal of the script.
  const reply = body("replyOrQueue");
  assert.ok(reply.indexOf("task.project?.mergeFolder && mergeRunning(task)") > 0 && reply.indexOf("task.project?.mergeFolder && mergeRunning(task)") < reply.indexOf("queueReply("));
  assert.match(reply, /if \(!takeWait\(task\)\) return false;/);
  const send = body("sendQueuedReply");
  assert.match(send, /\} else if \(takeWait\(task\)\) \{[^}]*changeCard\(reply\.key, \{ reply \}\);/);
  assert.doesNotMatch(body("takeWait"), /mergeFolder/, "switch off: the answer waits in the queue too");
});

test("main.ts: the facts and the texts of a merge know the merge folder", () => {
  const body = (name: string) => MAIN.slice(MAIN.indexOf(`function ${name}(`)).split("\n}\n")[0];
  assert.match(MAIN, /mergeFolder: reply\.mergeFolder \?\? false,/, "an older host has none");
  assert.match(body("stepFacts"), /mergeFolder: project\.mergeFolder,/);
  assert.match(body("folderLabel"), /project\.mergeFolder && project\.merging === task\.name[^]*"Merge folder"/);
  for (const name of ["showFolderUse", "answerFolderOf"]) assert.match(body(name), /merging: project\.mergeFolder \? null : \(?project\.merging/, name);
  assert.match(body("mergeCard"), /merging in the merge folder/);
  assert.match(body("mergeHeld"), /project\?\.mergeFolder\) return mergeStuck\(task\) \|\| refusedHolders\(task\)\.length > 0;/);
  assert.match(body("autoMergeFacts"), /mergeFolder: !!task\.project\?\.mergeFolder,/);
});

test("nextStep: the first approval with no hold counts, in the order of the queue and not of the clicks", () => {
  const queue = [approved("dirty", 1, { blocked: true }), approved("refused", 2, { waits: true }), approved("late-click", 9), approved("early-click", 3)];
  assert.deepEqual(nextStep(stepFacts({ approvals: queue })), { kind: "start", task: "late-click", start: "queued" });
  assert.deepEqual(nextStep(stepFacts({ approvals: queue, replies: [{ task: "r", at: 5 }] })), { kind: "reply", task: "r" }, "the answer goes before each start");
  const pipeline = { limit: 1, tasks: ["p-runs", "p-next"] };
  assert.deepEqual(nextStep(stepFacts({ slots: 3, runs: [runOf("p-runs")], pipeline, approvals: [approved("p-next", 1), approved("other", 2)] })), { kind: "start", task: "other", start: "queued" }, "the limit of pipeline work runs skips an approval");
});

test("nextStep: while every folder is in use no approval holds a reply whose own folder is free", () => {
  const facts = stepFacts({ runs: [runOf("a"), runOf("b")], approvals: [approved("early", 1)], replies: [{ task: "r", at: 2 }] });
  assert.deepEqual(nextStep(facts), { kind: "reply", task: "r" });
  assert.equal(nextStep({ ...facts, replies: [{ task: "r", at: 2, folder: "a" }] }), null);
  assert.equal(nextStep({ ...facts, replies: [{ task: "r", at: 2, waits: true }] }), null, "a refusal of the last 60 s");
  assert.equal(nextStep({ ...facts, merging: "m" }), null);
});

/** The project after `step`: its task leaves the queue; its run or its merge ended before the next poll. */
function ended(facts: StepFacts, task: string): StepFacts {
  return {
    ...facts,
    approvals: facts.approvals.filter((one) => one.task !== task),
    replies: facts.replies.filter((one) => one.task !== task),
    starts: facts.starts.filter((one) => one.name !== task),
    merges: facts.merges.filter((one) => one.name !== task),
  };
}

test("takeOrder gives the same tasks as repeated calls of nextStep in a replay where each run ends", () => {
  const cases: StepFacts[] = [
    stepFacts({ approvals: [approved("a", 1), approved("b", 3)], replies: [{ task: "r", at: 2 }] }),
    stepFacts({ slots: 1, approvals: [approved("b", 3), approved("a", 1)], replies: [{ task: "r", at: 2 }, { task: "s", at: 9 }] }),
    stepFacts({ auto: true, plain: true, autoMerge: true, approvals: [approved("a", 1)], starts: [candidate("s-1"), { ...candidate("s-2"), plain: true }, { ...candidate("s-3"), hold: true }], merges: [waiting("m-2", { reportTime: 200 }), waiting("m-1", { reportTime: 100 }), waiting("m-3", { state: "failed" })] }),
    stepFacts({ night: true, replies: [{ task: "r", at: 5 }], starts: [{ ...candidate("n-1"), guess: true }, candidate("n-2")], merges: [waiting("m-1")] }),
  ];
  for (const facts of cases) {
    const replay: Step[] = [];
    let world = facts;
    for (let step = nextStep(world); step; step = nextStep(world)) {
      replay.push(step);
      world = ended(world, step.task);
    }
    assert.deepEqual(takeOrder(facts), replay);
    // The same order while two other tasks and a merge use the folders: they end before the next step.
    const full = { ...facts, runs: [runOf("x"), runOf("y")], merging: "z", replies: facts.replies.map((one) => ({ ...one, folder: "x" })) };
    assert.equal(nextStep(full), null);
    assert.deepEqual(takeOrder(full), replay);
  }
});

test("takeOrder: a step of now comes before a step that waits for a folder", () => {
  const facts = stepFacts({ runs: [runOf("x")], approvals: [approved("a", 1), approved("b", 3)], replies: [{ task: "r", at: 2, folder: "x" }] });
  assert.deepEqual(names(takeOrder(facts)), ["r", "a", "b"], "the answer takes the free folder, then the plans");
  const own = stepFacts({ runs: [runOf("x"), runOf("y")], approvals: [approved("a", 1)], replies: [{ task: "r", at: 2 }] });
  assert.deepEqual(names(takeOrder(own)), ["r", "a"], "the folder of the reply is free now");
});

test("takeOrder leaves out what a free folder does not help", () => {
  const facts = stepFacts({
    autoMerge: true,
    runs: [runOf("x"), runOf("y")],
    approvals: [approved("dirty", 1, { blocked: true }), approved("refused", 2, { waits: true })],
    merges: [waiting("m-dirty", { held: true, stuck: true }), waiting("m-folder", { held: true, reportTime: 300 }), waiting("m-tried", { tried: true })],
  });
  assert.deepEqual(takeOrder(facts), [{ kind: "merge", task: "m-folder" }, { kind: "start", task: "refused", start: "queued" }]);
});

test("takeOrder: the Continue of a run that stopped at a connection error goes first", () => {
  const facts = stepFacts({ slots: 1, runs: [runOf("lost", true)], approvals: [approved("a", 1)], replies: [{ task: "r", at: 2 }, { task: "lost", at: 9 }] });
  assert.deepEqual(names(takeOrder(facts)), ["lost", "r", "a"]);
});

test("takeOrder: a task that waits for merges joins when its last merge is done or in the list", () => {
  const facts = stepFacts({ autoMerge: true, merging: "m-now", merges: [waiting("m-next")], approvals: [approved("a", 1)] });
  assert.deepEqual(names(takeOrder(facts, [{ task: "w-now", pending: ["m-now"] }])), ["m-next", "w-now", "a"], "after the merges and before each new start");
  assert.deepEqual(names(takeOrder(facts, [{ task: "w-both", pending: ["m-now", "m-next"] }])), ["m-next", "w-both", "a"]);
  assert.deepEqual(names(takeOrder(facts, [{ task: "w-far", pending: ["m-next", "not-done"] }])), ["m-next", "a"]);
});

// Ticket the-user-sets-the-order-of-the-queue-by: the order of the user counts for a start, a reply and a merge.
test("the order of the user: of two answers for the same work folder the higher one goes out first", () => {
  const facts = stepFacts({ slots: 1, replies: [{ task: "first-click", at: 1 }, { task: "second-click", at: 2 }] });
  assert.deepEqual(names(takeOrder(facts)), ["first-click", "second-click"], "without an order: the clicks");
  const order = ["second-click", "first-click"];
  assert.deepEqual(nextStep({ ...facts, order }), { kind: "reply", task: "second-click" });
  assert.deepEqual(names(takeOrder({ ...facts, order })), order);
  // With two work folders both sessions ran in folder 1, and the running task x uses folder 2.
  const slots = { ...facts, slots: 2, runs: [runOf("x")], order };
  assert.deepEqual(nextStep(slots), { kind: "reply", task: "second-click" });
});

test("the order of the user: an answer goes before a start, also before one with a higher place", () => {
  const facts = stepFacts({ slots: 1, approvals: [approved("a", 1)], replies: [{ task: "r", at: 2 }] });
  assert.deepEqual(nextStep(facts), { kind: "reply", task: "r" }, "without an order: also before an earlier click");
  assert.deepEqual(nextStep({ ...facts, order: ["r", "a"] }), { kind: "reply", task: "r" });
  const late = { ...facts, approvals: [approved("a", 9)] };
  assert.deepEqual(nextStep(late), { kind: "reply", task: "r" }, "without an order: before a later click");
  assert.deepEqual(nextStep({ ...late, order: ["a", "r"] }), { kind: "reply", task: "r" });
  assert.deepEqual(names(takeOrder({ ...late, order: ["a", "r"] })), ["r", "a"]);
});

test("the order of the user: of two finished tasks with Auto-merge on the higher one merges first", () => {
  const facts = stepFacts({ autoMerge: true, merges: [waiting("early", { reportTime: 100 }), waiting("late", { reportTime: 200 })] });
  assert.deepEqual(nextStep(facts), { kind: "merge", task: "early" }, "without an order: the earlier report");
  assert.deepEqual(nextStep({ ...facts, order: ["late", "early"] }), { kind: "merge", task: "late" });
  assert.deepEqual(names(takeOrder({ ...facts, order: ["late", "early"] })), ["late", "early"]);
});

test("the order of the user: a start above a merge goes first when no answer waits, and a merge without a place goes before both", () => {
  const facts = stepFacts({ slots: 1, autoMerge: true, approvals: [approved("a", 1)], replies: [{ task: "r", at: 2 }], merges: [waiting("m")] });
  assert.deepEqual(names(takeOrder({ ...facts, replies: [], order: ["a", "m"] })), ["a", "m"]);
  assert.deepEqual(names(takeOrder({ ...facts, order: ["a", "m", "r"] })), ["m", "r", "a"], "the start waits for the answer");
  assert.deepEqual(names(takeOrder({ ...facts, order: ["r", "a"] })), ["m", "r", "a"], "user decision 2");
  const two = { ...facts, merges: [waiting("free", { reportTime: 1 }), waiting("m")], order: ["m", "a", "r"] };
  assert.deepEqual(names(takeOrder(two)), ["m", "free", "r", "a"], "a placed merge at the top stays at the top");
  assert.equal(nextStep({ ...two, order: ["gone", "m", "a", "r"] })?.task, "m", "a place of a task that waits for nothing lets no other merge pass");
  assert.equal(nextStep({ ...facts, order: ["m", "a"], merges: [waiting("m"), waiting("clicked", { waits: false, busy: true })] })?.task, "r", "a click that runs on any task stops every merge, as before");
});

test("the order of the user: a task that cannot go on yet keeps its place and lets the next one pass", () => {
  const order = ["top", "next"];
  const start = stepFacts({ approvals: [approved("top", 1, { waits: true }), approved("next", 2)], order });
  assert.deepEqual(nextStep(start), { kind: "start", task: "next", start: "queued" });
  assert.deepEqual(nextStep({ ...start, approvals: [approved("next", 2), approved("top", 1)] }), { kind: "start", task: "top", start: "queued" }, "it goes first again when it can");
  assert.equal(nextStep(stepFacts({ approvals: [approved("top", 1, { blocked: true }), approved("next", 2)], order }))?.task, "next", "changed files");
  assert.equal(nextStep(stepFacts({ replies: [{ task: "top", at: 1, waits: true }, { task: "next", at: 2 }], order }))?.task, "next", "a refused reply");
  assert.equal(nextStep(stepFacts({ autoMerge: true, merges: [waiting("top", { tried: true }), waiting("next")], order }))?.task, "next", "a refused merge waits for the user");
  assert.equal(nextStep(stepFacts({ autoMerge: true, merges: [waiting("top", { held: true }), waiting("next")], order }))?.task, "next", "a held merge");
  assert.equal(nextStep(stepFacts({ checkout: "next", approvals: [approved("top", 1), approved("next", 2)], order }))?.task, "next", "the checkout is on the branch of next");
  const pipeline = { limit: 1, tasks: ["p", "top"] };
  assert.equal(nextStep(stepFacts({ slots: 3, runs: [runOf("p")], pipeline, approvals: [approved("top", 1), approved("next", 2)], order }))?.task, "next", "the limit of pipeline work runs");
  // A task of the order that waits for nothing, such as a running one or one that waits for the user.
  assert.equal(nextStep(stepFacts({ approvals: [approved("next", 2)], order }))?.task, "next");
  // Two work folders: the higher task takes the free one, and no order gives a task a folder that is in use.
  assert.equal(nextStep(stepFacts({ runs: [runOf("x"), runOf("y")], approvals: [approved("top", 1)], order })), null);
  assert.equal(nextStep(stepFacts({ merging: "m", approvals: [approved("top", 1)], replies: [{ task: "next", at: 2 }], order })), null);
});

test("the order of the user: only the start of the first task holds an answer while it waits for a folder", () => {
  // The task list shows the folder of the session as free (folder: null) before the worker list shows that its run ended.
  const facts = stepFacts({ runs: [runOf("x"), runOf("y")], approvals: [approved("a", 1)], replies: [{ task: "r", at: 2, folder: null }] });
  assert.deepEqual(nextStep(facts), { kind: "reply", task: "r" }, "without an order");
  for (const order of [["a", "r"], ["a"]]) {
    assert.deepEqual(nextStep({ ...facts, order }), { kind: "reply", task: "r" }, "a place alone does not hold it");
    assert.equal(nextStep({ ...facts, order, first: "a" }), null, "the mark First does");
    assert.deepEqual(nextStep({ ...facts, order, runs: [runOf("x")] }), { kind: "reply", task: "r" });
    assert.deepEqual(nextStep({ ...facts, order, first: "a", runs: [runOf("x")] }), { kind: "start", task: "a", start: "queued" });
  }
  assert.deepEqual(nextStep({ ...facts, order: ["r", "a"] }), { kind: "reply", task: "r" }, "the higher answer goes");
  assert.equal(nextStep({ ...facts, order: ["a", "r"], first: "a", approvals: [approved("a", 1, { blocked: true })] })?.task, "r", "an approval that waits for more lets it pass");
  assert.equal(nextStep({ ...facts, order: ["a", "r"], first: "a", pipeline: { limit: 1, tasks: ["x", "a"] } })?.task, "r", "so does one over the limit of pipeline work runs");
});

// Ticket small-faults-of-the-start-and-merge: a refusal for a work folder does not take the turn away.
test("the order of the user: a start or an answer of the first task that was refused for a work folder holds the answers below it", () => {
  const refused = { waits: true, refused: true };
  const full = [runOf("x"), runOf("y")];
  for (const runs of [full, [runOf("x")]]) {
    const label = `${runs.length} of 2 folders in use`;
    const facts = stepFacts({ runs, order: ["a"], first: "a", approvals: [approved("a", 1, refused)], replies: [{ task: "r", at: 5, folder: null }], starts: [{ ...candidate("a"), busy: true }] });
    assert.equal(nextStep(facts), null, label);
    assert.equal(nextStep({ ...facts, order: ["a", "r"] }), null, `${label}: an answer with a place`);
    assert.deepEqual(nextStep({ ...facts, first: null }), { kind: "reply", task: "r" }, `${label}: a place alone does not hold it`);
    assert.equal(nextStep({ ...facts, approvals: [approved("a", 1, { waits: true })] })?.task, "r", `${label}: another wait lets it pass`);
    assert.equal(nextStep({ ...facts, approvals: [approved("a", 1, { ...refused, blocked: true })] })?.task, "r", `${label}: changed files`);
    assert.equal(nextStep({ ...facts, pipeline: { limit: 1, tasks: ["x", "a"] } })?.task, "r", `${label}: the limit of pipeline work runs`);
    assert.deepEqual(takeOrder(facts), [{ kind: "start", task: "a", start: "queued" }, { kind: "reply", task: "r" }], `${label}: the Queue view lists both`);
    const first = stepFacts({ runs, order: ["f"], first: "f", replies: [{ task: "f", at: 1, folder: "x", ...refused }, { task: "r", at: 5, folder: null }] });
    assert.equal(nextStep(first), null, `${label}: the answer of the first task`);
    assert.equal(nextStep({ ...first, first: null })?.task, "r", `${label}: only the first task holds with its answer`);
    assert.equal(nextStep({ ...first, replies: [{ task: "f", at: 1, folder: "x", waits: true }, first.replies[1]] })?.task, "r", `${label}: a click that runs`);
    assert.deepEqual(names(takeOrder(first)), ["f", "r"], label);
  }
  const holds = { planTime: 1, approvedTime: 1, ready: true, changedFiles: false, busy: false, refused: true, otherRun: () => false };
  assert.deepEqual(approvalHolds(holds), { blocked: false, ...refused }, "the hold of a refused start");
  assert.equal(approvalHolds({ ...holds, busy: true }).refused, false, "not while a click runs");
  assert.equal(approvalHolds({ ...holds, otherRun: () => true }).refused, false, "not while another run holds it");
  assert.match(body("stepFacts"), /refused: startRefused\(task\) && !busyTasks\.has\(task\) \}/);
});

test("the order of the user: the Continue of a run that keeps its folder goes before every place", () => {
  const facts = stepFacts({ slots: 1, runs: [runOf("lost", true)], approvals: [approved("a", 1)], replies: [{ task: "r", at: 2 }, { task: "lost", at: 9 }] });
  assert.deepEqual(names(takeOrder({ ...facts, order: ["r", "a", "lost"] })), ["lost", "r", "a"]);
  assert.deepEqual(names(takeOrder({ ...facts, order: ["r", "a"] })), ["lost", "r", "a"], "also without a place");
});

test("the order of the user: automatic starts and tasks without a place", () => {
  const facts = stepFacts({ auto: true, starts: [candidate("s-1"), candidate("s-2")], approvals: [approved("a", 5)], replies: [{ task: "r", at: 1 }] });
  assert.deepEqual(names(takeOrder(facts)), ["r", "a", "s-1", "s-2"]);
  assert.deepEqual(nextStep({ ...facts, order: ["s-2"] }), { kind: "reply", task: "r" }, "the answer goes before a placed automatic start");
  assert.deepEqual(names(takeOrder({ ...facts, order: ["s-2", "a"] })), ["r", "s-2", "a", "s-1"], "the others follow the places");
  assert.deepEqual(names(takeOrder({ ...facts, order: [] })), names(takeOrder(facts)), "an empty order changes nothing");
  assert.deepEqual(names(takeOrder({ ...facts, order: ["gone"] })), names(takeOrder(facts)), "nor a place of a task that waits for nothing");
});

test("the order of the user: a task that waits for merges takes its place when it can go on", () => {
  const facts = stepFacts({ autoMerge: true, slots: 1, merges: [waiting("m")], approvals: [approved("a", 1)], order: ["w", "m", "a"] });
  assert.deepEqual(names(takeOrder(facts, [{ task: "w", pending: ["m"] }])), ["m", "w", "a"]);
});

test("userOrdered: the tasks with a place first, in the order of the user", () => {
  assert.deepEqual(userOrdered(["a", "b", "c", "d"], ["d", "x", "b"]), ["d", "b", "a", "c"]);
  assert.deepEqual(userOrdered(["a", "b"], []), ["a", "b"]);
});

// Ticket a-button-do-this-first-moves-a-task-to: one task of a project goes before every other one. `placedNames`
// of main.ts puts its name on top of the order, and `first` names it.
test("the first task: the case of the ticket, its answer goes out before an answer that came earlier", () => {
  // Both sessions ran in work folder 2, which the running task y uses; x uses folder 1.
  const facts = stepFacts({ runs: [runOf("x"), runOf("y")], replies: [{ task: "early", at: 1, folder: "y" }, { task: "build-fix", at: 9, folder: "y" }], approvals: [approved("a", 2)] });
  const marked = { ...facts, order: ["build-fix"], first: "build-fix" };
  assert.equal(nextStep(marked), null, "the mark stops no running task");
  assert.deepEqual(nextStep({ ...facts, runs: [runOf("x")] }), { kind: "reply", task: "early" }, "without the mark: the earlier click");
  assert.deepEqual(nextStep({ ...marked, runs: [runOf("x")] }), { kind: "reply", task: "build-fix" }, "the next free folder is for the first task");
  assert.deepEqual(names(takeOrder(facts)), ["early", "build-fix", "a"]);
  assert.deepEqual(names(takeOrder(marked)), ["build-fix", "early", "a"]);
});

test("the first task: its approval gets the next start before older approvals, answers and places", () => {
  const facts = stepFacts({ slots: 1, approvals: [approved("old", 1), approved("late", 9)], replies: [{ task: "r", at: 2 }] });
  assert.deepEqual(nextStep({ ...facts, order: ["late"], first: "late" }), { kind: "start", task: "late", start: "queued" });
  assert.deepEqual(names(takeOrder({ ...facts, order: ["late", "r", "old"], first: "late" })), ["late", "r", "old"], "the others keep the order of the user");
  const auto = stepFacts({ auto: true, starts: [candidate("s-1"), candidate("s-2")], approvals: [approved("old", 1)] });
  assert.deepEqual(nextStep({ ...auto, order: ["s-2"], first: "s-2" }), { kind: "start", task: "s-2", start: "auto" }, "an automatic start too");
});

test("the first task: it merges before finished tasks that wait for Merge, with an older report or a place", () => {
  const facts = stepFacts({ autoMerge: true, merges: [waiting("oldest", { reportTime: 100 }), waiting("placed", { reportTime: 200 }), waiting("fix", { reportTime: 300 })] });
  assert.equal(nextStep(facts)?.task, "oldest", "without the mark: the oldest report");
  assert.deepEqual(nextStep({ ...facts, order: ["fix"], first: "fix" }), { kind: "merge", task: "fix" });
  assert.deepEqual(names(takeOrder({ ...facts, order: ["fix", "placed"], first: "fix" })), ["fix", "placed", "oldest"]);
});

test("the first task: its start and its answer go before the merge of a task without a place", () => {
  const facts = stepFacts({ slots: 1, autoMerge: true, approvals: [approved("a", 1)], replies: [{ task: "r", at: 2 }], merges: [waiting("m")] });
  assert.equal(nextStep({ ...facts, order: ["a"] })?.task, "m", "a place alone does not do that");
  assert.deepEqual(names(takeOrder({ ...facts, order: ["a"], first: "a" })), ["a", "m", "r"]);
  assert.deepEqual(names(takeOrder({ ...facts, order: ["r", "a"], first: "r" })), ["r", "m", "a"], "the second task of the order follows the old rule");
});

test("the first task: while its answer or its merge waits only for a work folder, no other answer takes the folder", () => {
  // The task list shows the folder of a session as free (folder: null) before the worker list shows that its run ended.
  const facts = stepFacts({ runs: [runOf("x"), runOf("y")], replies: [{ task: "r", at: 1, folder: null }, { task: "fix", at: 9, folder: "y" }], order: ["fix"] });
  assert.equal(nextStep(facts)?.task, "r", "a place alone does not hold it");
  assert.equal(nextStep({ ...facts, first: "fix" }), null);
  assert.equal(nextStep({ ...facts, order: ["fix", "r"], first: "fix" }), null, "nor an answer with a place");
  assert.equal(nextStep({ ...facts, first: "fix", replies: [facts.replies[0], { task: "fix", at: 9, folder: "y", waits: true }] })?.task, "r", "an answer that waits for more lets it pass");
  const merge = { ...facts, replies: [facts.replies[0]], autoMerge: true, merges: [waiting("fix", { held: true })], first: "fix" };
  assert.equal(nextStep(merge), null, "its merge");
  assert.equal(nextStep({ ...merge, merges: [waiting("fix", { held: true, stuck: true })] })?.task, "r", "a merge that changed files hold lets it pass");
  assert.equal(nextStep({ ...merge, mergeFolder: true })?.task, "r", "with a merge folder no merge waits for a work folder");
});

test("the first task: it goes round no hold, no limit and no other rule", () => {
  const first = { order: ["fix"], first: "fix" };
  assert.equal(nextStep(stepFacts({ approvals: [approved("fix", 1, { blocked: true }), approved("b", 2)], ...first }))?.task, "b", "changed files");
  assert.equal(nextStep(stepFacts({ autoMerge: true, merges: [waiting("fix", { state: "needs-decision" }), waiting("m")], ...first }))?.task, "m", "an open question");
  assert.equal(nextStep(stepFacts({ autoMerge: true, merges: [waiting("fix", { tried: true }), waiting("m")], ...first }))?.task, "m", "a check that failed");
  assert.equal(nextStep(stepFacts({ merges: [waiting("fix")], ...first })), null, "Auto-merge off: the merge stays a click of the user");
  assert.equal(nextStep(stepFacts({ auto: true, starts: [{ ...candidate("fix"), hold: true }, candidate("s")], ...first }))?.task, "s", "a choice of the user");
  assert.equal(nextStep(stepFacts({ slots: 3, runs: [runOf("p")], pipeline: { limit: 1, tasks: ["p", "fix"] }, approvals: [approved("fix", 1), approved("b", 2)], ...first }))?.task, "b", "user decision 3: the limit of pipeline work runs");
  // User decision 2: the first task waits for the user, so the free folder goes to the next task.
  assert.equal(nextStep(stepFacts({ runs: [runOf("x")], approvals: [approved("b", 2)], ...first }))?.task, "b");
  const lost = stepFacts({ slots: 1, runs: [runOf("lost", true)], approvals: [approved("fix", 1)], replies: [{ task: "lost", at: 9 }], ...first });
  assert.deepEqual(names(takeOrder(lost)), ["lost", "fix"], "a stopped run that keeps its folder goes on in it");
});

test("the first task: a mark on a task that waits for nothing changes nothing, and a second click gives the old order back", () => {
  const facts = stepFacts({ slots: 1, auto: true, autoMerge: true, starts: [candidate("s")], approvals: [approved("a", 5), approved("b", 6)], replies: [{ task: "r", at: 1 }], merges: [waiting("m")] });
  assert.deepEqual(takeOrder({ ...facts, order: ["asks"], first: "asks" }), takeOrder(facts));
  assert.deepEqual(names(takeOrder({ ...facts, order: ["b", "r", "a"], first: "b" })), ["b", "m", "r", "a", "s"]);
  assert.deepEqual(takeOrder({ ...facts, order: ["r", "a", "b"], first: null }), takeOrder({ ...facts, order: ["r", "a", "b"] }), "the places of the user stand as before");
});

test("the first task: a task that waits for merges goes on before the others when it can", () => {
  const facts = stepFacts({ autoMerge: true, slots: 1, merges: [waiting("m")], approvals: [approved("a", 1)], order: ["w"], first: "w" });
  assert.deepEqual(names(takeOrder(facts, [{ task: "w", pending: ["m"] }])), ["m", "w", "a"]);
});

test("main.ts: the poll, the Queue view, the cards and the wait texts read one order from the board", () => {
  const body = (name: string) => MAIN.slice(MAIN.indexOf(`function ${name}(`)).split("\n}\n")[0];
  assert.match(body("stepFacts"), /order: placedNames\(folder\),/);
  assert.match(body("projectQueue"), /userOrder: placedNames\(/);
  assert.match(body("nextQueued"), /of queuedNamesOf\(folder\)/);
  assert.match(body("queuedNamesOf"), /return userOrdered\(names, placedNames\(project\)\);/);
  assert.match(body("earlierApproval"), /queued\.name !== firstNameOf\(/);
  assert.match(body("takeBoard"), /if \(!has\("places", key\)\) changeCard\(key, \{ place \}\);[^]*takeFacts\(queuePlacesOf, host, placed\)/);
  assert.match(body("approvePlans"), /status === "done" \|\| ticket\?\.status === "canceled"\) changeCard\(`\$\{folderKey\}\\n\$\{name\}`, \{ place: null \}\);/, "user decision 1: until the task is done");
});

test("main.ts: the first task has one mark on the board, and both buttons change it with one function", () => {
  const body = (name: string) => MAIN.slice(MAIN.indexOf(`function ${name}(`)).split("\n}\n")[0];
  assert.match(body("placedNames"), /marked \? firstNameOf\(project\) : null/);
  assert.match(body("stepFacts"), /first: firstNameOf\(folder\),/);
  assert.match(body("projectSteps"), /marked \? \{\} : \{ order: placedNames\([^)]*\), false\), first: null \}/, "the view without the mark");
  assert.match(body("dropInQueue"), /projectQueue\(projectTasks\.get\(project\), false\)/, "a drop writes no top place for the first task");
  assert.match(body("takeBoard"), /takeFacts\(firstOf, host, firsts\)/);
  assert.match(body("approvePlans"), /changeCard\(key, \{ first: null \}\);/, "user decision 1: until the task is done");
  assert.match(body("toggleFirst"), /firstPatch\([^]*changeCard\(`\$\{project\}\\n\$\{one\}`, \{ first \}\);/);
  for (const name of ["ticketCard", "renderFocusQueue"]) assert.match(body(name), /firstButton\(/, name);
  assert.match(body("firstButton"), /toggleFirst\(key\)[^]*aria-pressed/);
  assert.match(body("ticketCard"), /queueKey\(ticketTask\)/);
});

// Ticket dispatch-starts-the-groups-and-the-cards: the tasks that merge together with one test run.
const groupMerge = (name: string, reportTime: number, more: Partial<StepMerge> = {}): StepMerge => ({ ...waiting(name, { reportTime }), base: "main", ...more });
const groupFacts = (merges: StepMerge[], more: Partial<StepFacts> = {}): StepFacts => stepFacts({ autoMerge: true, mergeFolder: true, groupSize: 10, merges, ...more });
/** The group of the merge that the poll takes now. */
const groupNow = (facts: StepFacts): string[] => {
  const step = nextStep(facts);
  assert.equal(step?.kind, "merge");
  return mergeGroupOf(facts, step!.task);
};

test("mergeGroupOf: all finished tasks that can merge now, in the order of the Queue view, the next merge first", () => {
  const facts = groupFacts([groupMerge("a", 30), groupMerge("b", 10), groupMerge("c", 20)]);
  assert.deepEqual(groupNow(facts), ["b", "c", "a"]);
  assert.deepEqual(groupNow({ ...facts, order: ["c", "a"] }), names(takeOrder({ ...facts, order: ["c", "a"] })), "the order of the user counts");
  assert.deepEqual(groupNow({ ...facts, autoMerge: false, night: true }), ["b", "c", "a"], "night mode merges groups too");
  assert.deepEqual(groupNow(groupFacts([groupMerge("a", 1)])), [], "one task alone is no group");
});

test("mergeGroupOf: the size of the group, the switch off and an older host", () => {
  const facts = groupFacts([groupMerge("a", 1), groupMerge("b", 2), groupMerge("c", 3)]);
  assert.deepEqual(groupNow({ ...facts, groupSize: 2 }), ["a", "b"]);
  assert.deepEqual(groupNow({ ...facts, groupSize: 0 }), [], "the switch off");
  assert.deepEqual(groupNow({ ...facts, groupSize: undefined }), [], "an older host gives no size");
  const steps = nextStep(facts);
  assert.deepEqual(nextStep({ ...facts, groupSize: 0 }), steps, "the next merge stays the same one");
});

test("mergeGroupOf: a task with the mark First merges alone", () => {
  const facts = groupFacts([groupMerge("a", 1), groupMerge("b", 2), groupMerge("c", 3)]);
  assert.deepEqual(groupNow({ ...facts, order: ["b"], first: "b" }), [], "as the next merge");
  assert.deepEqual(mergeGroupOf({ ...facts, order: ["b"], first: "b" }, "a"), ["a", "c"], "as a later merge");
});

test("mergeGroupOf: a held, a tried, a busy and a waiting task stay out, and a task on another base branch", () => {
  const others: [string, Partial<StepMerge>][] = [
    ["held", { held: true }],
    ["held by its files", { held: true, stuck: true }],
    ["tried", { tried: true }],
    ["busy", { busy: true }],
    ["merges alone", { alone: true }],
    ["another base", { base: "release" }],
    ["not done", { state: "needs-decision" }],
    ["no branch that waits", { waits: false }],
  ];
  for (const [why, more] of others) {
    const facts = groupFacts([groupMerge("a", 1), groupMerge("x", 2, more), groupMerge("c", 3)]);
    assert.deepEqual(mergeGroupOf(facts, "a"), ["a", "c"], why);
    assert.deepEqual(mergeGroupOf(groupFacts([groupMerge("a", 1), groupMerge("x", 2, more)]), "a"), [], `${why}: no group of one`);
    assert.deepEqual(mergeGroupOf(facts, "x"), [], `${why}: it leads no group`);
  }
  assert.deepEqual(mergeGroupOf(groupFacts([groupMerge("a", 1)]), "unknown"), []);
});

test("while a group merges, an answer to each of its tasks waits, and other tasks start", () => {
  const facts = stepFacts({ mergeFolder: true, merging: "a", mergeGroup: ["a", "b", "c"], groupSize: 10, replies: [{ task: "b", at: 1 }, { task: "c", at: 2 }], approvals: [approved("s", 3)] });
  assert.deepEqual(nextStep(facts), { kind: "start", task: "s", start: "queued" }, "both answers wait, and the approved plan starts");
  assert.deepEqual(nextStep({ ...facts, order: ["c", "s"] }), { kind: "start", task: "s", start: "queued" }, "also with an order of the user");
  assert.deepEqual(nextStep({ ...facts, replies: [...facts.replies, { task: "r", at: 2 }] }), { kind: "reply", task: "r" });
  assert.deepEqual(nextStep({ ...facts, mergeGroup: undefined }), { kind: "reply", task: "b" }, "an older host names one merging task");
  assert.deepEqual(names(takeOrder(facts)), ["s", "b", "c"], "the answers go after the merge");
  for (const task of ["a", "b", "c"]) assert.equal(mergeHolder(facts, task), "a", task);
  assert.equal(mergeHolder(facts, "s"), null);
});

test("takeOrder: a task that waits for the merge of a task in the running group goes on after it", () => {
  const facts = stepFacts({ mergeFolder: true, merging: "a", mergeGroup: ["a", "b"] });
  assert.deepEqual(takeOrder(facts, [{ task: "w", pending: ["b"] }]), [{ kind: "reply", task: "w" }]);
  assert.deepEqual(takeOrder({ ...facts, mergeGroup: [] }, [{ task: "w", pending: ["b"] }]), []);
});

// Ticket a-task-that-repeats-its-gate-holds-the: "again" checks again after a merge, so no other task merges before it.
const holdFacts = (again: Partial<StepMerge> = {}, more: Partial<StepFacts> = {}): StepFacts =>
  groupFacts([groupMerge("old", 10), groupMerge("again", 30, again), groupMerge("late", 20)], { mergeHold: "again", ...more });

test("nextStep: no other task merges while a task checks again, and answers and starts still go", () => {
  const runs = { waits: false, tried: true };
  assert.equal(nextStep(holdFacts(runs)), null);
  for (const more of [{ autoMerge: false, night: true }, { order: ["late", "old"] }, { order: ["late"], first: "late" }, { mergeFolder: false }]) {
    assert.equal(nextStep(holdFacts(runs, more)), null, JSON.stringify(more));
    assert.equal(nextStep(holdFacts(runs, { ...more, mergeHold: null }))?.kind, "merge", `${JSON.stringify(more)} without the hold`);
  }
  assert.deepEqual(nextStep(holdFacts(runs, { replies: [{ task: "r", at: 1 }] })), { kind: "reply", task: "r" });
  assert.deepEqual(nextStep(holdFacts(runs, { approvals: [approved("a", 1)] })), { kind: "start", task: "a", start: "queued" });
  assert.deepEqual(nextStep(holdFacts(runs, { order: ["late", "a"], approvals: [approved("a", 1)] })), { kind: "start", task: "a", start: "queued" });
});

test("nextStep: the task that checked again merges before an older report, then the others in the order of the reports", () => {
  assert.deepEqual(nextStep(holdFacts()), { kind: "merge", task: "again" });
  assert.deepEqual(nextStep(holdFacts({}, { order: ["late", "old"] })), { kind: "merge", task: "again" }, "also before a place of the user");
  assert.deepEqual(nextStep(holdFacts({ waits: false }, { mergeHold: null })), { kind: "merge", task: "old" }, "after the hold");
  assert.equal(nextStep(holdFacts({ waits: false }, { merges: [groupMerge("old", 10, { busy: true }), groupMerge("again", 30)] })), null, "a click that runs on another task stops every merge");
});

test("takeOrder: the held merges stand after the task that checks again", () => {
  assert.deepEqual(names(takeOrder(holdFacts())), ["again", "old", "late"]);
  assert.deepEqual(names(takeOrder(holdFacts({ waits: false, tried: true }))), ["old", "late"], "its run works: it has its own line");
  const asks = holdFacts({ waits: false, tried: true }, { slots: 1, runs: [{ task: "x" }], replies: [{ task: "again", at: 1, folder: "x" }] });
  assert.deepEqual(names(takeOrder(asks)), ["again", "old", "late"], "its request waits for a work folder");
  assert.deepEqual(names(takeOrder(holdFacts({ held: true, stuck: true }))), ["old", "late"], "its merge waits for the user");
});

test("mergeGroupOf: the task that checked again merges alone, and the others merge together after it", () => {
  assert.deepEqual(groupNow(holdFacts()), []);
  assert.deepEqual(groupNow(holdFacts({ waits: false }, { mergeHold: null })), ["old", "late"]);
  assert.deepEqual(groupNow(holdFacts({}, { mergeHold: null })), ["old", "late", "again"], "the full group without a hold");
});

// Ticket a-test-holds-the-wait-texts-of-the: the worker script says "wait" with a text, and a rule of the
// window must know each one, else a start, an answer or a merge that only had to wait shows as failed.
const SCRIPT = (() => {
  const rust = readFileSync(new URL("../src-tauri/src/core/pipeline.rs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = rust.indexOf('WORKER_SCRIPT: &str = r##"');
  assert.ok(start >= 0, "pipeline.rs has the script template");
  // Without the comment lines: they name the calls and the texts too.
  return rust.slice(start, rust.indexOf('\n"##;', start)).split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
})();

/** The one string of the script that the pattern finds. */
const scriptText = (pattern: RegExp): string => {
  const found = pattern.exec(SCRIPT)?.[1];
  assert.ok(found, `the worker script has ${pattern}`);
  return found;
};

/** Each text of the script for a value of each variable in it; a variable that the table does not have fails. */
const filled = (text: string, table: Record<string, string[]>): string[] => {
  const variable = /\$\([^()]*\)|\$\w+/.exec(text)?.[0];
  if (!variable) return [text];
  const values = table[variable];
  assert.ok(values, `no value for ${variable} in the wait text of the worker script: ${text}`);
  const [before, after] = [text.slice(0, text.indexOf(variable)), text.slice(text.indexOf(variable) + variable.length)];
  return values.flatMap((value) => filled(after, table).map((rest) => before + value + rest));
};

/** The `Refuse-Wait` calls in a script: the sentence, the kind and the words that name the tasks. A call with another form fails. */
const waitCalls = (script: string): { text: string; kind: string; tasks: string }[] =>
  script.replace("function Refuse-Wait(", "").split("Refuse-Wait").slice(1).map((call) => {
    const parts = /^ "([^"\n]*)" '([a-z]+)'(?: ([^\n}]*[^\n} ]))?/.exec(call);
    assert.ok(parts, `this test cannot read the call Refuse-Wait${call.split("\n")[0]}`);
    return { text: parts[1], kind: parts[2], tasks: parts[3] ?? "" };
  });

/** The values of the variables in the wait texts, with the words of the script where it builds them itself. */
const waitTable = (): Record<string, string[]> => {
  const FOLDERS = ["the work folder of this project", "the work folder $session of this project", "the merge folder of this project"];
  for (const name of FOLDERS) assert.ok(SCRIPT.includes(name), `the worker script names ${name}`);
  const table: Record<string, string[]> = {
    $Id: ["t-1"], $holder: ["t-1"], $owner: ["t-1"], "$($holders[0].Holder)": ["t-1"], "$($held.Holder)": ["t-1"], "$(Record-Holder 1)": ["t-1"],
    "$($names -join ', ')": ["t-1", "t-1, t-2"],
    $session: ["2"], $count: ["3"], $Limit: ["60"], "$($_.N)": ["2"], "$($_.Holder)": ["t-1"], "$($_.Blocked)": ["it has changes"],
    $current: ["task/t-1"],
    $what: ["run", "merge"], $What: ["run", "merge"],
  };
  table.$Name = FOLDERS.flatMap((name) => filled(name, table));
  table.$name = table.$Name.filter((name) => !name.includes("merge folder"));
  // The reason of "none of the ... work folders": its sentence, and one sentence for each folder.
  const parts = scriptText(/\$parts = @\(\$holders ([\s\S]*?)\n\s*\}\)/);
  const [used, git, blocked] = [...parts.matchAll(/\{ "([^"]*)" \}/g)].map((match) => filled(match[1], table)[0]);
  assert.ok(used && git && blocked, "the worker script has the three sentences of a folder that is not free");
  table["$($parts -join ' ')"] = [used, git, `${used} ${git} ${blocked}`];
  table.$why = filled(scriptText(/\$why = "(none of [^"]*)"/), table);
  return table;
};

/** The waits that the script says with a plain `Refuse`. The words after `another` are the locks that a start, an answer or a merge takes. */
const plainWaits = (table: Record<string, string[]>): string[] => {
  const locks = [...new Set([...SCRIPT.matchAll(/Enter-Lock (?:\(Merge-Lock\)|\$pick) \d+ '([^']+)'/g)].map((match) => match[1]))];
  assert.deepEqual(locks.sort(), ["merge", "work folder pick"]);
  const held = scriptText(/\$held = if \(\$Limit -gt 0\) \{ "([^"]*)" \}/);
  return [
    ...filled(scriptText(/Refuse "(another \$What of this project runs [^"]*)" \(Wait-Mark /), { ...table, $What: locks, $held: ["", ...filled(held, table)] }),
    ...filled(scriptText(/Refuse "(a merge of this project runs [^"]*)" \(Wait-Mark 'merge' /), table),
    ...filled(scriptText(/Refuse "(a work run of this project runs [^`]*)`n[^\n]*" \(Wait-Mark 'run' /), table).map((text) => `${text}\nsrc/a.ts`),
  ];
};

/** The texts of the `Refuse-Wait` calls, filled, with and without the words for a kept reply. */
const waitTexts = (table: Record<string, string[]>): string[] => {
  const kept = scriptText(/\$Why \+= '([^']*)'/);
  return [...new Set(waitCalls(SCRIPT).map((call) => call.text))].flatMap((text) => filled(text, table)).flatMap((text) => [text, text + kept]);
};

/** The line that `Refuse` of the script writes for a wait, in the form that the script text has. */
const markedLine = (text: string, kind: string, tasks: string[]): string =>
  `${filled(scriptText(/"(refused \[wait:\$Wait\]: \$Why)"/), { $Wait: [[kind, ...tasks].join(" ")], $Why: [text] })[0]}\n`;

test("a new wait sentence of the script needs no change in the window", () => {
  // The next ticket adds this call to the script: other words, and a kind that the window does not know.
  const script = `${SCRIPT}\n  if ($full) { Refuse-Wait "the disk of $holder is full; the $what goes on when it has space" 'disk' $holder }`;
  const call = waitCalls(script).at(-1)!;
  assert.deepEqual(call, { text: "the disk of $holder is full; the $what goes on when it has space", kind: "disk", tasks: "$holder" });
  const text = filled(call.text, { $holder: ["t-1"], $what: ["run"] })[0];
  assert.equal(waitOf(`refused: ${text}\n`), null, "no rule of the window knows the sentence");
  const line = markedLine(text, call.kind, ["t-1"]);
  assert.deepEqual(waitOf(line), { kind: "disk", tasks: ["t-1"] });
  assert.equal(withoutMark(line), `refused: ${text}\n`, "the user reads the sentence without the mark");
  const start = refusedStart(line);
  start.run(100);
  assert.deepEqual([start.queued.length, start.marked.length, start.actionErrors.size], [1, 1, 0], "one queued approval, no error on the card");
  assert.deepEqual((start.folderWaits.get(REFUSED) as { holders: string[] } | undefined)?.holders, [], "a pause of 60 s that names no work folder");
});

test("the wait sentences of an older script still count as a wait", () => {
  const table = waitTable();
  const kinds = ["folder", "merge", "run", "branch"];
  const texts = [...waitTexts(table), ...plainWaits(table)].map((text) => `refused: ${text}\n`);
  assert.ok(texts.length > 40, `${texts.length} texts`);
  assert.deepEqual(texts.filter((text) => !kinds.includes(waitOf(text)?.kind ?? "")), [], "the window does not know these sentences without a mark");
  assert.deepEqual(texts.filter((text) => withoutMark(text) !== text), [], "a text without a mark stays as it is");
  // The rules stay narrow: a refusal that needs the user is no wait.
  for (const text of [
    "the work folder 2 of this project is blocked: it has changes",
    filled(scriptText(/\$why = "(none of [^"]*)"/), { ...table, "$($parts -join ' ')": ["Work folder 2 is blocked: it has changes."] })[0],
    "these changes in files of this task are not committed; commit, stash or undo them first:\nM  a.ts",
    "the checkout has an unfinished merge; finish it or run git merge --abort first",
  ]) assert.equal(waitOf(`refused: ${text}\n`), null, text);
});

test("waitOf reads only the first line that starts with refused", () => {
  const wait = "refused [wait:folder t-1]: the work folder of this project is in use (task t-1); the merge starts when it is free";
  const gate = "refused: the gate command failed with exit code 1, so nothing was merged (npm test; the log is C:\\p\\t-1.log). Its last 40 lines:";
  for (const output of [wait, wait.replace(" [wait:folder t-1]", ""), "a merge of this project runs (task t-1)"]) {
    assert.equal(waitOf(`${gate}\n${output}`), null, `the output of a failed gate: ${output}`);
    assert.equal(withoutMark(`${gate}\n${output}`), `${gate}\n${output}`, "the output stays word for word");
  }
  assert.deepEqual(waitOf(`warning: a line before it\n${wait}`), { kind: "folder", tasks: ["t-1"] });
  // The mark decides, not the sentence after it.
  assert.deepEqual(waitOf("refused [wait:merge t-2]: the work folder of this project is in use (task t-1)"), { kind: "merge", tasks: ["t-2"] });
  assert.deepEqual(waitOf("refused [wait:folder]: a git command still runs"), { kind: "folder", tasks: [] });
  // The group result of an older script has no `refused`.
  assert.deepEqual(waitOf("the work folder of this project is in use (task t-8); the merge starts when it is free"), { kind: "folder", tasks: ["t-8"] });
  assert.equal(waitOf("no other task of its group can merge now; t-1 waits for its next merge"), null, "else the same group comes again at each poll");
});

test("pauseOf: only a used work folder names its tasks, and a merge needs no pause", () => {
  assert.deepEqual(pauseOf({ kind: "folder", tasks: ["t-1", "t-2"] }), ["t-1", "t-2"]);
  assert.deepEqual(pauseOf({ kind: "branch", tasks: ["t-1"] }), []);
  assert.deepEqual(pauseOf({ kind: "disk", tasks: ["t-1"] }), [], "the card must not say that t-1 uses a work folder");
  assert.equal(pauseOf({ kind: "merge", tasks: ["t-1"] }), null);
});

test("the reader of the wait texts fails for a variable or a call that it does not know", () => {
  assert.deepEqual(waitCalls('function Refuse-Wait([string]$Why) {\n  Refuse-Wait "a (task $x)" \'run\' $x'), [{ text: "a (task $x)", kind: "run", tasks: "$x" }]);
  assert.throws(() => waitCalls("  Refuse-Wait $why"), /cannot read the call/);
  assert.throws(() => waitCalls('  Refuse-Wait "a wait without a kind"'), /cannot read the call/);
  assert.throws(() => filled("a (task $x)", {}), /no value for \$x/);
});

test("waitOf: another merge and another pick of a work folder name their task, another check run is no old wait", () => {
  assert.deepEqual(waitOf("refused: another merge of this project runs (task t-2); it held the lock for longer than the limit of 60 s\n"), { kind: "merge", tasks: ["t-2"] });
  assert.deepEqual(waitOf("refused: another work folder pick of this project runs (task t-2); it held the lock for longer than the limit of 60 s\n"), { kind: "folder", tasks: ["t-2"] });
  assert.equal(waitOf("another full check run of this project runs (task t-2)"), null);
});

/** The task of `refusedStart`. */
const REFUSED = { name: "t-9" };

/** `queueRefused` of main.ts with the helpers that it asks, after a start that the script refused with `error`. */
const refusedStart = (error: string) => {
  const world = { queued: [] as unknown[][], marked: [] as unknown[][], failed: [] as unknown[][], actionErrors: new Map([[REFUSED, error]]), folderWaits: new Map<typeof REFUSED, unknown>() };
  const helpers = MAIN.slice(MAIN.indexOf("function takeWait("), MAIN.indexOf("function runWaitOf("));
  const stubs: Record<string, unknown> = {
    ...world, runWaits: new Map(), waitOf, pauseOf, queueRefusedRule: queueRefused, renderChats: () => {},
    queueKey: (task: { name: string }) => task.name,
    queueApproval: (...args: unknown[]) => world.queued.push(args),
    markApproval: (task: { name: string }, time: number) => world.marked.push([task.name, time]),
    startFailed: (task: { name: string }, written: number | null) => world.failed.push([task.name, written]),
  };
  const code = stripTypeScriptTypes(`${helpers.slice(0, helpers.lastIndexOf("\n}\n") + 3)}${body("queueRefused")}\n}`);
  const run = new Function(...Object.keys(stubs), `${code}\nreturn queueRefused;`)(...Object.values(stubs)) as (task: unknown, started: boolean, written: number | null) => void;
  return { ...world, run: (written: number | null) => run(REFUSED, false, written) };
};

test("queueRefused: a start that the script refused with a wait text waits in the queue, without an error on the card", () => {
  const table = waitTable();
  const texts = [...waitTexts(table), ...plainWaits(table)].filter((text) => !/the merge starts|another merge/.test(text));
  assert.ok(texts.some((text) => text.startsWith("a merge of this project runs")));
  const stuck = texts.filter((text) => {
    const start = refusedStart(`refused: ${text}\n`);
    start.run(100);
    return start.queued.length !== 1 || start.marked.length !== 1 || start.failed.length !== 0 || start.actionErrors.size !== 0;
  });
  assert.deepEqual(stuck, [], "a start with these texts does not go back into the queue");
  // The checkout on another branch pauses the start for 60 s and names no holder.
  const other = refusedStart("refused: the checkout is on task/t-1, the branch of another task; Dispatch switches back");
  other.run(100);
  assert.deepEqual((other.folderWaits.get(REFUSED) as { holders: string[] } | undefined)?.holders, []);
  const real = refusedStart("refused: the checkout has an unfinished merge");
  real.run(100);
  assert.deepEqual([real.queued, real.marked, real.actionErrors.size], [[], [], 1], "a text that is no wait stays on the card");
  assert.deepEqual(real.failed, [["t-9", 100]], "and counts as a start that failed");
  const unwritten = refusedStart("refused: a merge of this project runs (task t-1); try again when it has ended");
  unwritten.run(null);
  assert.deepEqual([unwritten.queued, unwritten.actionErrors.size], [[], 1], "without a written plan nothing waits");
  assert.deepEqual(unwritten.failed, [["t-9", null]]);
});

test("main.ts: each start, answer and automatic merge asks the one reader of the waits", () => {
  const poll = body("approvePlans");
  const queued = poll.slice(poll.indexOf('step.start === "queued"'), poll.indexOf('step.start === "night"'));
  assert.match(queued, /!takeWait\(task\)\) return startFailed\(/);
  assert.equal(poll.split("queueRefused(task, started, written)").length - 1, 3, "the night, plain and automatic starts");
  assert.match(body("approveOrQueue"), /!takeWait\(task\)\) return false;/);
  assert.equal(MAIN.split("takeWait(task)").length - 1, 5, "a queued and a clicked start, a queued and a clicked reply, and queueRefused");
  const merge = body("mergeTask");
  assert.match(merge, /const wait = waitOf\(refused\);/);
  assert.match(merge, /if \(wait\) nightDone\.delete\(mergeTryKey\(task\)\);/, "a wait is no try of auto-merge");
  assert.match(merge, /if \(!wait \|\| by === "click"\) actionErrors\.set\(/, "only a click shows it");
  assert.match(body("stepFacts"), /held: mergeHeld\(task\) \|\| startRefused\(task\),/, "a wait without a task name holds the merge for 60 s too");
});

// Ticket fully-autonomous-merges-every-finished: the switch merges each finished task, also without a merge test.
const autonomousMerge = (tasks: MergeCandidate[], more: Partial<MergeFacts> = {}) => mergeNight(tasks, { autonomous: true, gate: false, ...more });

test("Fully autonomous merges a done task without a gate command; Night and Auto-merge wait", () => {
  assert.equal(chooseNightMerge(autonomousMerge([waiting("a")])), "a");
  assert.equal(chooseNightMerge(autonomousMerge([waiting("a")], { gate: true })), "a");
  assert.equal(chooseNightMerge(autonomousMerge([waiting("a")], { night: false })), "a", "the switch alone is enough");
  assert.equal(chooseNightMerge(autonomousMerge([waiting("a")], { autonomous: false })), null, "only Night on");
  assert.equal(chooseNightMerge(autonomousMerge([waiting("a")], { autonomous: false, auto: true })), null, "Auto-merge finished tasks on");
});

test("Fully autonomous: a task with changed files of the user is skipped, and it merges when it is free", () => {
  assert.equal(chooseNightMerge(autonomousMerge([waiting("a", { held: true }), waiting("b", { reportTime: 200 })])), "b");
  assert.equal(chooseNightMerge(autonomousMerge([waiting("a", { held: true })])), null, "no try, so it stays the next one");
  assert.equal(chooseNightMerge(autonomousMerge([waiting("a", { held: false }), waiting("b", { reportTime: 200 })])), "a");
  // The Queue view: the hold of a task that the user's changes hold ends, and the others come.
  const held = stepFacts({ night: true, autonomous: true, gate: false, mergeHold: "x", merges: [waiting("x", { held: true, stuck: true } as Partial<StepMerge>), waiting("m")] });
  assert.deepEqual(names(takeOrder(held)), ["m"]);
});

test("Fully autonomous: a tried task, a report that is not done, a busy project and a click still give no merge", () => {
  assert.equal(chooseNightMerge(autonomousMerge([waiting("a", { tried: true })])), null, "one try per report");
  assert.equal(chooseNightMerge(autonomousMerge([waiting("a", { waits: false })])), null);
  for (const state of ["failed", "needs-decision", "working", null]) assert.equal(chooseNightMerge(autonomousMerge([waiting("a", { state })])), null, String(state));
  for (const busy of [{ merging: "b" }, { runs: [{ task: "b", files: [] }] }, { leased: "b" }]) assert.equal(chooseNightMerge(autonomousMerge([waiting("a")], busy)), null, JSON.stringify(busy));
  assert.equal(chooseNightMerge(autonomousMerge([waiting("a"), { ...waiting("b"), waits: false, busy: true }])), null, "a click of another task runs");
});

test("Fully autonomous without a gate command: the poll, the Queue view and the groups take the merge, with and without an order", () => {
  for (const order of [[], ["a"]]) {
    const facts = stepFacts({ night: true, autonomous: true, gate: false, order, merges: [waiting("a")] });
    const step = { kind: "merge", task: "a" };
    assert.deepEqual(nextStep(facts), step);
    assert.deepEqual(takeOrder(facts), [step]);
    for (const off of [{ autonomous: false }, { autonomous: false, autoMerge: true }]) {
      assert.equal(nextStep({ ...facts, ...off }), null, "the finished task waits for Merge");
      assert.deepEqual(takeOrder({ ...facts, ...off }), []);
    }
    const group = groupFacts([groupMerge("a", 1), groupMerge("b", 2), groupMerge("c", 3, { held: true })], { autoMerge: false, night: true, autonomous: true, gate: false, order });
    assert.deepEqual(groupNow(group), ["a", "b"], "the task with changed files stays out");
    assert.equal(nextStep({ ...group, autonomous: false }), null);
  }
});
