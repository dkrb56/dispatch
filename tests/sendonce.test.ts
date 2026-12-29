// Tests of the automatic replies that go out once (src/sendonce.ts, ticket
// a-send-that-failed-can-go-out-again): the answer of night mode and the Continue after a merge. A send
// that failed goes out again one minute later; a send that went, waits in the queue or was taken back
// does not. `page` runs the real functions of src/main.ts with stubs for the lists and the call of the
// worker script. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { newWaits } from "../src/alerts.ts";
import { autonomousReply, ownAnswer, replySending, replyText, wordsReply } from "../src/answers.ts";
import { WORKER_DECIDES } from "../src/discuss.ts";
import { isErrorContinue } from "../src/errorstop.ts";
import { autoContinueLine, isAutoContinue } from "../src/mergewait.ts";
import * as nightRules from "../src/night.ts";
import { idleRun, limitStop, newestWorker, planLost as planLostRule, workLost } from "../src/overview.ts";
import { queueRefused as queueRefusedRule, replyStands as replyStandsRule } from "../src/pollrules.ts";
import { type AnsweredReport, answeredRecord, answerStands, type QueuedReply, repeatCardText, repeatedQuestions, sentRecord } from "../src/repeat.ts";
import { RETRY_AFTER_MS, SendOnce } from "../src/sendonce.ts";
import { quietWorker, stuckWorker, waitingWorker } from "../src/stuck.ts";
import * as stopRules from "../src/stoppedrun.ts";
import { pauseOf, waitOf } from "../src/waitmark.ts";
import { chooseQueued } from "../src/workstart.ts";

const MAIN = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** A function of main.ts as it stands there. */
function source(name: string): string {
  const at = MAIN.search(new RegExp(`^(async )?function ${name}\\(`, "m"));
  assert.ok(at >= 0, `main.ts has the function ${name}`);
  return `${MAIN.slice(at, MAIN.indexOf("\n}\n", at))}\n}\n`;
}

const LOST = "Error: the connection to the host was lost";
const FOLDERS_FULL = "refused: all 2 work folders of this project are in use (tasks t-a, t-b)";
const QUESTION = { number: 1, text: "Which color?", options: ["Blue", "Red"] };
const MINUTE = 60_000;

interface TestTask {
  name: string;
  workers: ({ id: string; state: string } & Record<string, unknown>)[];
  info: { report: { modified: number }; header: { needs: string }; questions: (typeof QUESTION)[]; state?: string; plan?: { modified: number } | null; decisions?: unknown[] };
  project: object;
}

/** A task whose run stopped (ticket fully-autonomous-starts-a-stopped-run): its state, its plan and the worker, all without a report. */
interface Stopped {
  state: string;
  plan?: number;
  worker?: Record<string, unknown>;
}

/** 29 Dec 2026, 14:00 local time. */
const AT = new Date(2026, 11, 29, 14, 0).getTime();

const FUNCTIONS = ["nightAnswerKey", "mergeContinueKey", "sendFailed", "userAnswers", "nightDefaults", "continueMergeWaits", "sendQueuedReply", "replyOrQueue", "otherReplyWaits", "queueReply", "takeBackReply", "sendOwnWords", "takeWait", "startRefused",
  "autonomousTurn", "autonomousAnswers", "reportWaits", "openQuestions", "repeatedQuestionsOf", "permissionWaits", "emptyDecisionWaits", "currentWaits", "permissionCard", "emptyDecisionCard", "mergeWaitCard", "repeatCard",
  "retryStops", "endStoppedRun", "startFailed", "decisionsWritten", "startAgain", "stopFactsOf", "runStopOf", "stopContinueWaits", "runStopGoesOn", "tryStop", "stopTried", "stopSent", "userRestarts", "endedByDispatch", "stopTime", "queueRefused", "replyStands", "lostWorkers", "limitStopOf", "workLostOf", "planLost", "planReady", "approvalQueued", "queuedReplyOf", "autoContinueOf", "taskStatus", "taskAttentionWait"];

/** What the report of the task asks (ticket fully-autonomous-answers-every-question). */
interface Asks {
  needs: string;
  questions?: (typeof QUESTION)[];
  /** The result of the wait for the merge. */
  wait?: unknown;
}

/** An element of a card as the tests need it: its text, its parts and its click. */
interface FakeElement {
  textContent: string;
  parts: FakeElement[];
  click?: () => void;
}

function fakeElement(): FakeElement {
  const made: FakeElement & Record<string, unknown> = { textContent: "", parts: [], dataset: {} };
  made.append = (...parts: FakeElement[]) => made.parts.push(...parts);
  made.addEventListener = (_event: string, click: () => void) => (made.click = click);
  return made;
}

/** Clicks the button of a card with this text. */
function press(card: FakeElement, text: string): void {
  const all = (one: FakeElement): FakeElement[] => [one, ...one.parts.flatMap(all)];
  const button = all(card).find((one) => one.click && one.textContent === text);
  assert.ok(button, `the card has the button ${text}`);
  button.click!();
}

/**
 * One project with one task whose report waits: for an answer (`night`) or for a merge that is done
 * (`merge`). `asks` turns the switch "Fully autonomous" on, with this first report.
 * `stopped` gives a task without a report whose run stopped, with the switch on.
 */
function page(kind: "night" | "merge", results: string[], asks?: Asks, stopped?: Stopped) {
  const project = { host: "local", cwd: "D:/dev/project", tickets: [] as { id: string; task: string; status: string }[] };
  const task: TestTask = { name: "t-1", workers: [{ id: "w-1", state: "done" }], info: { report: { modified: 100 }, header: { needs: asks?.needs ?? (kind === "night" ? "decision" : "merge") }, questions: asks ? (asks.questions ?? []) : kind === "night" ? [QUESTION] : [], state: "approved" }, project };
  if (stopped) {
    task.workers = stopped.worker ? [{ id: "w-1", state: "done", ...stopped.worker }] : [];
    Object.assign(task.info, { report: null, header: null, questions: [], state: stopped.state, plan: stopped.plan ? { modified: stopped.plan } : null, decisions: [] });
  }
  const world = { now: stopped ? AT : 1_000_000, errorStop: null as unknown, written: 60 as number | null, otherBranch: false, autonomous: !!asks || !!stopped, wait: stopped ? null : asks ? (asks.wait ?? null) : kind === "merge" ? { kind: "ready", tasks: [{ name: "t-0" }] } : null, held: new Set<string>() };
  const reads = { tasks: 0, workers: 0 };
  const sends: string[] = [];
  const others: TestTask[] = [];
  /** Whether each automatic start wrote the decisions. */
  const decided: boolean[] = [];
  const queuedReplies = new Map<string, QueuedReply>();
  const answeredReports = new Map<string, AnsweredReport>();
  const sendingReplies = new Map<string, { modified: number; sentAt: number | null }>();
  const busyTasks = new Set<TestTask>();
  const actionErrors = new Map<TestTask, string>();
  const workerList: Record<string, unknown>[] = [];
  /** The approvals in the queue, the automatic starts and the answers of the worker script to a start. */
  const queuedApprovals = new Map<string, { planTime: number }>();
  const autoApproved = new Map<TestTask, number>();
  const queueKey = (one: TestTask) => `${project.cwd}\n${one.name}`;
  /** The report waits: no reply to it waits, goes out or went, and no worker runs (`reportWaits`, `mergeWaitOf`). */
  const waits = (one: TestTask): boolean => {
    const modified = one.info.report?.modified ?? 0;
    const live = one.workers.some((worker) => worker.state === "working");
    return !live && queuedReplies.get(queueKey(one))?.record.modified !== modified && !replySending(sendingReplies.get(queueKey(one)), modified, live, world.now) && answeredReports.get(queueKey(one))?.modified !== modified;
  };
  const nothing = () => {};
  /** The status and the wait of each draw of the card of a stopped run. */
  const draws: string[] = [];
  const draw = (): void => void (stopped && draws.push(`${main.taskStatus(task).text} | ${main.taskAttentionWait(task)?.kind ?? "no wait"}`));
  const stubs: Record<string, unknown> = {
    ...nightRules,
    // The class stays whole: `stopTime` makes a date, and an end is read with `Date.parse`.
    Date: class extends Date {
      constructor(time?: number) {
        super(time ?? world.now);
      }
      static now = () => world.now;
    },
    sendOnce: new SendOnce(),
    claimedReplies: new Set<string>(),
    folderWaits: new Map(),
    runWaits: new Map(),
    questionChoices: new Map(),
    confirmDrafts: new Map(),
    mergeDrafts: new Map(),
    queuedReplies, answeredReports, sendingReplies, busyTasks, actionErrors, queueKey,
    projectKey: (_host: string, cwd: string) => cwd,
    leaseReads: () => ({ ...reads }),
    mergeWaitOf: (one: TestTask) => (waits(one) ? world.wait : null),
    replySendingOf: (one: TestTask) => replySending(sendingReplies.get(queueKey(one)), one.info.report?.modified ?? 0, one.workers.some((worker) => worker.state === "working"), world.now),
    ...stopRules,
    runStops: new Map(), failedStarts: new Map(), endedRuns: new Map(), stopCalls: new Set(), queuedApprovals, autoApproved,
    idleRun, limitStop, newestWorker, planLostRule, workLost, queueRefusedRule, replyStandsRule, quietWorker, stuckWorker, waitingWorker,
    workerRun: (one: TestTask, worker: { run?: string }) => worker.run ?? (one.info.state === "planning" ? "plan" : "work"),
    taskHost: () => project.host, taskCwd: () => project.cwd, clockTime: (time: number) => `${new Date(time).getHours()}:${String(new Date(time).getMinutes()).padStart(2, "0")}`, chatTime: String,
    errorStopOf: () => world.errorStop,
    queueApproval: (key: string, planTime: number) => queuedApprovals.set(key, { planTime }), markApproval: () => {},
    startingOf: () => null, awayPlan: () => false, awayRun: () => false, projectReadFailed: new Set(), nightPlanOf: () => null, guardedOf: () => null, replyReason: () => null,
    mergeCheckOf: () => null, mergeWaits: () => false, autoMergeComes: () => false, reportUnverified: () => false, mergeWaitShort: () => "", workerKey: (worker: { id: string }) => worker.id, workerTask: () => "", projectFor: () => project, projectTickets: () => [], projectFolderOf: String,
    lostError: (one: TestTask) => newestWorker(one.workers as never[])?.["error"] ?? null, limitStopText: (run: string) => `${run} at the limit`, stuckStatus: () => "hangs", errorStopStatus: () => ({ kind: "done", text: "connection" }), PLAN_ERROR_TEXT: "plan error", WORK_ERROR_TEXT: "work error", WORK_LOST_TEXT: "work lost", SENDING_STATUS: "sending", ERROR_STOP_TEXT: "connection",
    errorHeld: (one: TestTask) => world.held.has(one.name),
    autonomousOf: () => world.autonomous,
    nightOf: () => true,
    autonomousReply, answerStands, repeatedQuestions, WORKER_DECIDES,
    projectTasks: new Map([["p", project]]),
    questionWaitTasks: new Map(), blockedBefore: new Set(), promptCounts: new Map(), workerList, workersShown: "",
    ticketTitle: () => "", projectName: () => "project", startHolder: () => null, pickAtMerge: () => false, taskPickState: () => null,
    document: { createElement: fakeElement }, permissionStopControls: () => null, permissionStopArmed: new Map(), repeatStopArmed: new Set(), actionError: () => null,
    mergeWaitTitle: () => "", mergeWaitLines: () => [], mergeWaitText: () => "", repeatCardText,
    projectTaskList: () => [task, ...others],
    mergeRunning: () => false,
    otherCheckout: () => world.otherBranch,
    replyFolderHolder: () => null,
    foldersFull: () => false,
    runFacts: () => ({}),
    changeCard: (key: string, change: { reply?: QueuedReply | null; answered?: AnsweredReport }) => {
      if (change.reply) queuedReplies.set(key, change.reply);
      if (change.reply === null) queuedReplies.delete(key);
      if (change.answered) answeredReports.set(key, change.answered);
    },
    claimReply: async (reply: QueuedReply) => queuedReplies.delete(reply.key),
    markAnswered: (one: TestTask, record: AnsweredReport) => answeredReports.set(queueKey(one), record),
    // The call of the worker script: the next result, "" for a send that went. As in main.ts it reads the
    // lists before it returns, and that read runs the poll.
    taskAction: async (one: TestTask, command: string, args: { text?: string }) => {
      busyTasks.add(one);
      actionErrors.delete(one);
      sends.push(args.text ?? command);
      const error = results.shift() ?? "";
      await null;
      if (error) actionErrors.set(one, error);
      else if (command === "task_stop") {
        one.info.state = "stopped";
        for (const worker of one.workers) worker.state = "stopped";
      }
      busyTasks.delete(one);
      poll();
      draw();
      return !error;
    },
    cancelKeptReply: nothing, renderChats: draw, requestDraw: nothing, dropAnswerDrafts: nothing,
    isMergeMessage: () => false,
    replyText, wordsReply, ownAnswer, answeredRecord, sentRecord, isAutoContinue, isErrorContinue, autoContinueLine, waitOf, pauseOf,
  };
  const main = new Function(...Object.keys(stubs), `${stripTypeScriptTypes(FUNCTIONS.map(source).join("\n"))}\nreturn { ${FUNCTIONS.join(", ")} };`)(...Object.values(stubs));
  /** The part of `approvePlans` that sends the two automatic replies and the waiting reply. */
  function poll(): void {
    if (world.autonomous) main.autonomousAnswers(project, [task]);
    else if (kind === "night") main.nightDefaults(project, [task]);
    main.continueMergeWaits(project, [task]);
    if (world.autonomous) main.retryStops([task]);
    start();
    const reply = queuedReplies.get(queueKey(task));
    if (reply && !world.otherBranch && !busyTasks.has(task) && !main.startRefused(task)) void main.sendQueuedReply(task, reply);
  }
  /** The starts of `approvePlans`: an approval that waits, else one automatic start per plan, which writes `world.written` first. */
  function start(): void {
    const plan = task.info.plan?.modified;
    if (!plan || task.info.state !== "planning" || busyTasks.has(task)) return;
    const approval = queuedApprovals.get(queueKey(task));
    if (!approval && autoApproved.get(task) === plan) return;
    autoApproved.set(task, plan);
    queuedApprovals.delete(queueKey(task));
    // As in main.ts, the start keeps the task as the list gave it before the decisions went into the plan.
    const before = { ...task, info: { ...task.info } };
    let written: number | null = approval ? approval.planTime : null;
    if (!approval) {
      decided.push(!main.decisionsWritten(task));
      written = world.written;
      if (written) {
        autoApproved.set(task, written);
        task.info.plan = { modified: written };
      }
    }
    if (written === null) return void Promise.resolve().then(() => main.queueRefused(before, false, null));
    void (stubs.taskAction as (one: TestTask, command: string, args: object) => Promise<boolean>)(task, "task_approve", {}).then((started) => {
      if (started) task.info.state = "approved";
      else if (approval) main.startFailed(task, approval.planTime);
      else main.queueRefused(before, false, written);
    });
  }
  /** `after` ms later: a check with fresh lists, and with every call ended. */
  const check = async (after: number, fresh = true): Promise<void> => {
    world.now += after;
    if (fresh) reads.tasks = reads.workers = world.now;
    poll();
    await new Promise((done) => setImmediate(done));
  };
  /** Forgets that a reply went, so only the mark can stop a second send. */
  const forget = (): void => {
    answeredReports.clear();
    sendingReplies.clear();
  };
  /** The worker ran after the last reply and wrote its report again. */
  const rewrite = (next: Asks): void => {
    task.workers.push({ id: `w-${task.workers.length + 1}`, state: "done" });
    task.info = { report: { modified: task.info.report.modified + 100 }, header: { needs: next.needs }, questions: next.questions ?? [] };
    world.wait = next.wait ?? null;
  };
  /** The waits of the task that alert, as `updateAlerts` finds them while night mode is on. */
  const alerts = (): string[] => newWaits(main.currentWaits().waits, ["tasks|D:/dev/project"], { marks: new Set(), scopes: new Set(["tasks|D:/dev/project"]) }, true).map((wait) => wait.kind);
  /** The run of the last try stopped in the same way: a new worker, ten seconds later. */
  const stopAgain = (more: Record<string, unknown> = {}): void => {
    const old = task.workers.at(-1)!;
    task.workers = [{ ...old, id: `w-${Number(old.id.slice(2)) + 1}`, startedAt: world.now, ...(old.endedAt ? { endedAt: new Date(world.now + 10_000).toISOString() } : {}), ...more }];
  };
  const status = (): string => main.taskStatus(task).text;
  return { draws, stopAgain, status, project, workerList, autoApproved, queuedApprovals, decided, busyTasks, rewrite, alerts, forget, world, others, queueKey, reads, task, sends, queuedReplies, answeredReports, sendingReplies, actionErrors, main, check, key: queueKey(task) };
}

test("the Continue after a merge that failed goes out again at the first check after the pause", async () => {
  const { sends, check, actionErrors, task } = page("merge", [LOST]);
  await check(0);
  assert.deepEqual(sends, ["Continue"]);
  assert.equal(actionErrors.get(task), LOST, "the card shows the error");
  await check(MINUTE - 1);
  assert.deepEqual(sends, ["Continue"], "the pause holds");
  await check(1);
  assert.deepEqual(sends, ["Continue", "Continue"], "the second send");
  await check(10 * MINUTE);
  assert.equal(sends.length, 2, "it went: no third send");
});

test("SendOnce: due before the send, not after it, and again one minute after a failure with later reads", () => {
  const once = new SendOnce();
  const reads = (at: number) => ({ tasks: at, workers: at });
  assert.equal(once.due("a", 0, reads(0)), true);
  once.mark("a");
  assert.equal(once.due("a", 10 * RETRY_AFTER_MS, reads(10 * RETRY_AFTER_MS)), false);
  assert.equal(once.due("b", 0, reads(0)), true, "another key has its own mark");
  once.failed("a", 1_000);
  const later = 1_000 + RETRY_AFTER_MS;
  assert.equal(once.due("a", later - 1, reads(later - 1)), false);
  assert.equal(once.due("a", later, reads(1_000)), false, "a read that began at the failure can miss the run");
  assert.equal(once.due("a", later, { tasks: later, workers: 1_000 }), false);
  assert.equal(once.due("a", later, { tasks: 1_000, workers: later }), false);
  assert.equal(once.due("a", later, reads(1_001)), true);
  once.mark("a");
  assert.equal(once.due("a", 10 * later, reads(10 * later)), false);
});

test("an answer of night mode that failed goes out again each minute until it goes through, then no more", async () => {
  const { sends, check, forget } = page("night", [LOST, LOST, LOST, LOST]);
  await check(0);
  for (let n = 1; n <= 4; n++) {
    assert.equal(sends.length, n);
    await check(MINUTE - 1);
    assert.equal(sends.length, n, "the pause holds");
    await check(1);
  }
  assert.deepEqual(sends, Array(5).fill("Answer to question 1: Blue"));
  forget();
  await check(10 * MINUTE);
  assert.equal(sends.length, 5, "the fifth went through");
});

test("a queued answer of night mode that failed goes out again", async () => {
  const { sends, check, world, queuedReplies, key } = page("night", [LOST]);
  world.otherBranch = true;
  await check(0);
  assert.equal(sends.length, 0);
  assert.equal(nightRules.isNightAnswer(queuedReplies.get(key)!.line), true, "the queue shows who gave the answer");
  world.otherBranch = false;
  await check(5_000);
  assert.equal(sends.length, 1);
  assert.equal(queuedReplies.size, 0, "the failed reply left the queue");
  await check(MINUTE - 1);
  assert.equal(sends.length, 1);
  await check(1);
  assert.equal(sends.length, 2);
});

// Ticket a-waiting-answer-gets-the-next-free-work.
test("a new answer of night mode, and a new answer of the user, join the queue behind an older answer that waits", async () => {
  /** An answer of the task `t-0` waits for a work folder; the task `t-1` has a new question. */
  const waiting = () => {
    const made = page("night", []);
    const older: TestTask = { ...made.task, name: "t-0" };
    made.others.push(older);
    const key = made.queueKey(older);
    made.queuedReplies.set(key, { key, record: answeredRecord(100, [], new Map(), "Red"), text: "Red", line: "", at: made.world.now - MINUTE });
    return made;
  };
  const next = (made: ReturnType<typeof page>) => {
    const replies = [...made.queuedReplies].map(([key, reply]) => ({ task: key.split("\n")[1], at: reply.at }));
    return chooseQueued({ merging: null, runs: [], leased: null, checkout: null, replies });
  };
  const night = waiting();
  night.reads.tasks = night.reads.workers = night.world.now;
  night.main.nightDefaults(night.task.project, [night.task]);
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(night.sends, [], "nothing went out directly");
  assert.deepEqual([...night.queuedReplies.keys()], [night.queueKey(night.others[0]), night.key], "both answers wait");
  assert.equal(nightRules.isNightAnswer(night.queuedReplies.get(night.key)!.line), true);
  assert.equal(next(night), "t-0", "the older answer goes first");
  const user = waiting();
  await user.main.sendOwnWords(user.task, [QUESTION], 100, { text: "Green", images: [] });
  assert.deepEqual(user.sends, [], "an answer of the user waits too");
  assert.equal(next(user), "t-0");
});

test("a send that went through is not repeated", async () => {
  for (const kind of ["night", "merge"] as const) {
    const { sends, check, forget } = page(kind, []);
    await check(0);
    await check(MINUTE);
    forget();
    await check(MINUTE);
    await check(60 * MINUTE);
    assert.equal(sends.length, 1, kind);
  }
});

test("a reply that a work folder refused waits in the queue and goes out from there", async () => {
  for (const kind of ["night", "merge"] as const) {
    const { sends, check, queuedReplies, main, task } = page(kind, [FOLDERS_FULL]);
    await check(0);
    assert.equal(sends.length, 1);
    assert.equal(queuedReplies.size, 1, `${kind}: it waits in the queue`);
    main.takeBackReply(task);
    await check(10 * MINUTE);
    assert.equal(sends.length, 1, `${kind}: the refusal kept the mark, so Take back holds`);
    assert.equal(queuedReplies.size, 0);
  }
  const { sends, check } = page("night", [FOLDERS_FULL]);
  await check(0);
  await check(MINUTE);
  await check(10 * MINUTE);
  assert.equal(sends.length, 2, "one refused call, one send that went");
});

test("a waiting reply is not doubled, and after Take back Dispatch sends none", async () => {
  for (const kind of ["night", "merge"] as const) {
    const { sends, check, world, queuedReplies, main, task } = page(kind, []);
    world.otherBranch = true;
    await check(0);
    // The poll of the Continue sends from the queue; the other branch holds it there.
    assert.equal(queuedReplies.size, 1, kind);
    await check(10 * MINUTE);
    assert.equal(queuedReplies.size, 1, kind);
    main.takeBackReply(task);
    world.otherBranch = false;
    await check(10 * MINUTE);
    assert.equal(sends.length, 0, kind);
  }
});

test("after a click of the user night mode does not answer, also when the click failed", async () => {
  const { sends, check, main, task } = page("night", [LOST, LOST]);
  await check(0);
  assert.equal(sends.length, 1, "night mode failed first");
  await main.sendOwnWords(task, [QUESTION], 100, { text: "Green", images: [] });
  assert.equal(sends.length, 2);
  assert.match(sends[1], /Green/);
  await check(10 * MINUTE);
  assert.equal(sends.length, 2, "the question waits for the user");
});

test("a queued answer of the user that failed keeps night mode off the question", async () => {
  const { sends, check, world, main, task } = page("night", [LOST]);
  world.otherBranch = true;
  await main.sendOwnWords(task, [QUESTION], 100, { text: "Green", images: [] });
  world.otherBranch = false;
  await check(0);
  assert.equal(sends.length, 1);
  await check(10 * MINUTE);
  assert.equal(sends.length, 1);
});

test("a new report is due at once, also in the pause of the old one", async () => {
  const { sends, check, task } = page("night", [LOST]);
  await check(0);
  task.info.report = { modified: 200 };
  await check(1_000);
  assert.equal(sends.length, 2);
});

test("after the pause, old lists hold the second send; a run that did start stops it", async () => {
  const { sends, check, task } = page("merge", [LOST]);
  await check(0);
  await check(10 * MINUTE, false);
  assert.equal(sends.length, 1, "the lists are older than the failure");
  // The call reached the worker before the connection was lost: the fresh lists show its run.
  task.workers.push({ id: "w-2", state: "working" });
  await check(1_000);
  assert.equal(sends.length, 1);
  task.workers[1].state = "done";
  await check(1_000);
  assert.equal(sends.length, 2, "fresh lists without a run and with the same report");
});

test("main.ts: each click that answers a question marks it for night mode before the send", () => {
  const clicks = MAIN.split("\n").map((line, at, lines) => ({ line, before: lines[at - 1] })).filter(({ line }) => /^\s+(void )?sendAnswers\(task, /.test(line));
  const byHand = clicks.filter(({ line }) => !line.includes("report.modified"));
  assert.equal(byHand.length, 3, "the question card, the confirm card and the Questions window");
  for (const { line, before } of byHand) assert.match(before, /^\s+userAnswers\(task, (modified|questionsModified)\);$/, line);
  assert.doesNotMatch(source("confirmDefaults"), /userAnswers|sendOnce/, "the automatic confirm is no click");
});

// Ticket fully-autonomous-answers-every-question: the switch answers what night mode leaves open.
const OPEN: typeof QUESTION = { number: 1, text: "How should it look?", options: [] };
const PROBLEM = { kind: "problem", tasks: [], problems: [{ task: { name: "t-9" }, reason: "This task failed." }] };
/** The cases with a reply to the first report, and the start of that reply. A repeat has its own test: it needs an answer first. */
const CASES: { name: string; asks: Asks; first: RegExp; card: "emptyDecisionCard" | "mergeWaitCard" | null; button: string }[] = [
  { name: "a question without options", asks: { needs: "decision", questions: [OPEN] }, first: new RegExp(`^Answer to question 1: ${WORKER_DECIDES}$`), card: null, button: "" },
  { name: "a report that asks nothing", asks: { needs: "decision" }, first: /^Your report needs a decision but asks no question\. .*decide yourself/, card: "emptyDecisionCard", button: "Continue" },
  { name: "a wait that cannot end", asks: { needs: "merge", wait: PROBLEM }, first: /^The wait for the merge cannot end\. t-9: This task failed\. .*decide yourself/, card: "mergeWaitCard", button: "Go on now" },
];
const END = /End this task now: .*state: failed/;

test("Fully autonomous: each case gets one reply per report, the third one ends the task, and the fourth report waits with an alert", async () => {
  for (const { name, asks, first } of CASES) {
    const { sends, check, forget, rewrite, alerts, answeredReports, key } = page("night", [], asks);
    for (let report = 1; report <= 3; report++) {
      assert.deepEqual(alerts(), [], `${name}: Dispatch answers, so nothing alerts`);
      await check(MINUTE);
      await check(MINUTE);
      assert.equal(sends.length, report, `${name}: one reply to report ${report}`);
      assert.equal(answeredReports.get(key)?.alone, report, `${name}: the count`);
      const record = answeredReports.get(key)!;
      forget();
      await check(10 * MINUTE);
      assert.equal(sends.length, report, `${name}: the mark holds without the record`);
      answeredReports.set(key, record);
      rewrite(asks);
    }
    assert.match(sends[0], first, name);
    assert.doesNotMatch(sends[1], END, name);
    assert.match(sends[1], /decide yourself/, name);
    assert.match(sends[2], END, name);
    await check(10 * MINUTE);
    assert.equal(sends.length, 3, `${name}: the fourth report gets no reply`);
    assert.deepEqual(alerts(), ["unanswered"], name);
  }
});

test("Fully autonomous: an answered question that comes back gets two replies with the answer, then the end", async () => {
  const asks = { needs: "decision", questions: [QUESTION] };
  const { sends, check, rewrite, alerts, answeredReports, key } = page("night", [], asks);
  for (let report = 1; report <= 5; report++) {
    await check(MINUTE);
    await check(10 * MINUTE);
    assert.equal(sends.length, Math.min(report, 4), `report ${report}`);
    assert.deepEqual(alerts(), report === 5 ? ["unanswered"] : []);
    if (report === 1) assert.equal("alone" in answeredReports.get(key)!, false, "the reply of night mode has no count");
    rewrite(asks);
  }
  assert.equal(sends[0], "Answer to question 1: Blue");
  assert.equal(sends[1], sends[2], "the second repeat does not hold the first reply");
  assert.match(sends[1], /asks again.*decide yourself.* Answer to question 1: Blue$/);
  assert.match(sends[3], END);
});

test("Fully autonomous: one reply answers both kinds of question, and a new question starts the count again", async () => {
  const { sends, check, rewrite, answeredReports, key } = page("night", [], { needs: "decision", questions: [QUESTION, { ...OPEN, number: 2 }] });
  await check(0);
  assert.deepEqual(sends, [`Answer to question 1: Blue Answer to question 2: ${WORKER_DECIDES}`]);
  assert.deepEqual(answeredReports.get(key)?.questions.map((question) => question.options), [["Blue", "Red"], []], "the record keeps the questions of the report");
  for (let n = 1; n <= 4; n++) {
    rewrite({ needs: "decision", questions: [{ ...OPEN, text: `How should part ${n} look?` }] });
    await check(MINUTE);
    assert.equal(sends[n], `Answer to question 1: ${WORKER_DECIDES}`);
    assert.equal(answeredReports.get(key)?.alone, 1);
  }
});

test("Fully autonomous: a failed send goes out again with the same count, and after a click of the user it does not", async () => {
  for (const { name, asks, card, button } of CASES) {
    const failed = page("night", [LOST], asks);
    await failed.check(0);
    await failed.check(MINUTE - 1);
    assert.equal(failed.sends.length, 1, `${name}: the pause holds`);
    await failed.check(1);
    assert.equal(failed.sends.length, 2, name);
    assert.equal(failed.sends[0], failed.sends[1], name);
    assert.equal(failed.answeredReports.get(failed.key)?.alone, 1, name);
    const { sends, check, main, task, world } = page("night", [LOST, LOST], asks);
    await check(0);
    if (card) press(main[card](task, world.wait), button);
    else await main.sendOwnWords(task, [OPEN], 100, { text: "Green", images: [] });
    await check(10 * MINUTE);
    await check(10 * MINUTE);
    assert.equal(sends.length, 2, `${name}: the report waits for the user`);
    assert.match(sends[1], card ? /^Continue$/ : /Green/, name);
  }
});

test("Fully autonomous: a click on the repeat card stops the reply and starts the count again", async () => {
  const asks = { needs: "decision", questions: [OPEN] };
  for (const click of ["", LOST]) {
    const { sends, check, rewrite, main, task, answeredReports, key } = page("night", ["", LOST, click], asks);
    await check(0);
    rewrite(asks);
    await check(0);
    assert.equal(sends.length, 2, "the reply to the repeat failed");
    press(main.repeatCard(task, main.repeatedQuestionsOf(task)), "Continue");
    await check(10 * MINUTE);
    await check(10 * MINUTE);
    assert.equal(sends.length, 3, "no reply after the click, also when the click failed");
    assert.equal(sends[2], "Continue");
    if (!click) assert.equal("alone" in answeredReports.get(key)!, false);
  }
});

test("Fully autonomous: a refused permission gets no reply and alerts, also with an open question or a repeat", async () => {
  for (const questions of [[], [OPEN], [QUESTION, { ...OPEN, number: 2 }]]) {
    const { sends, check, alerts, main, task, queuedReplies } = page("night", [], { needs: "permission", questions });
    await check(0);
    await check(10 * MINUTE);
    assert.deepEqual(sends, [], `${questions.length} questions`);
    assert.equal(queuedReplies.size, 0);
    assert.deepEqual(alerts(), ["permission"]);
    if (questions.length > 0) continue;
    assert.equal(main.permissionWaits(task), true, "the card of the permission shows");
    press(main.permissionCard(task), "Continue");
    await check(MINUTE);
    assert.deepEqual(sends, ["Continue"], "the click of the user goes out");
  }
  const { sends, check, rewrite, alerts } = page("night", [], { needs: "permission", questions: [QUESTION] });
  await check(0);
  assert.deepEqual(sends, ["Answer to question 1: Blue"], "a question with options gets the reply of night mode");
  rewrite({ needs: "permission", questions: [QUESTION] });
  await check(10 * MINUTE);
  assert.equal(sends.length, 1);
  assert.deepEqual(alerts(), ["permission"]);
});

test("Fully autonomous: a task at a connection error is not given up while Dispatch still sends it Continue", async () => {
  const { sends, check, world, others, task } = page("night", [], { needs: "merge", wait: PROBLEM });
  others.push({ ...task, name: "t-9", info: { ...task.info, header: { needs: "nothing" } } });
  world.held.add("t-9");
  await check(0);
  await check(10 * MINUTE);
  assert.deepEqual(sends, []);
  world.held.clear();
  await check(MINUTE);
  assert.equal(sends.length, 1);
});

test("Night alone gives the old replies: a case of the switch gets none, and a mixed report only its options", async () => {
  const night = (asks: Asks) => {
    const made = page("night", [], asks);
    made.world.autonomous = false;
    return made;
  };
  for (const asks of [{ needs: "decision" }, { needs: "merge", wait: PROBLEM }, { needs: "permission" }]) {
    const { sends, check, alerts } = night(asks);
    await check(0);
    await check(10 * MINUTE);
    assert.deepEqual(sends, [], JSON.stringify(asks));
    assert.deepEqual(alerts(), asks.needs === "permission" ? ["permission"] : [], "the alerts stay");
  }
  const { sends, check, rewrite, alerts } = night({ needs: "decision", questions: [QUESTION, { ...OPEN, number: 2 }] });
  await check(0);
  assert.deepEqual(sends, ["Answer to question 1: Blue"]);
  rewrite({ needs: "decision", questions: [QUESTION] });
  await check(10 * MINUTE);
  assert.equal(sends.length, 1, "a repeat waits for the user");
  assert.deepEqual(alerts(), []);
  assert.match(source("approvePlans"), /if \(autonomousOf\(project\.host, project\.cwd\)\) autonomousAnswers\(project, tasks\);\n    else if \(night\) nightDefaults\(project, tasks\);/);
});

// Ticket fully-autonomous-starts-a-stopped-run: a stopped run goes on, three tries at most.
const ENDED = { startedAt: AT - 5 * MINUTE, endedAt: new Date(AT).toISOString(), result: false, finished: true };
const HANGS = { state: "working", startedAt: AT - 60 * MINUTE, stuck: { task: "cmd-1", command: "npm test", output: null, since: AT - 31 * MINUTE } };
const LIMIT = { ...ENDED, error: "You've hit your session limit · resets 3pm (Europe/Ljubljana)", errorKind: "rate_limit" };
/** The cases with a worker: what one try sends, the pause before it, and whether the end stops the task. */
const STOPS: { name: string; stopped: Stopped; sends: string; pause: number; old: string; stops?: boolean }[] = [
  { name: "a plan run without a plan", stopped: { state: "planning", worker: ENDED }, sends: "task_replan", pause: 3 * MINUTE, old: "failed · the plan run ended without a plan" },
  { name: "a plan run at an error", stopped: { state: "planning", worker: { ...ENDED, error: "API Error: 500" } }, sends: "Continue", pause: 3 * MINUTE, old: "plan error" },
  { name: "a failed plan run", stopped: { state: "planning", worker: { ...ENDED, state: "failed" } }, sends: "Continue", pause: 3 * MINUTE, old: "failed · the plan run ended without a plan" },
  { name: "a work run without a report", stopped: { state: "approved", plan: 50, worker: ENDED }, sends: "Continue", pause: 3 * MINUTE, old: "work lost" },
  { name: "a run at a usage limit", stopped: { state: "approved", plan: 50, worker: LIMIT }, sends: "Continue", pause: 62 * MINUTE, old: "work at the limit" },
  { name: "an idle run", stopped: { state: "approved", plan: 50, worker: { state: "working", idle: true, startedAt: AT - 5 * MINUTE } }, sends: "Continue", pause: 3 * MINUTE, old: "Work run idle, no turn", stops: true },
  { name: "a run that hangs", stopped: { state: "approved", plan: 50, worker: HANGS }, sends: "worker_stop_command", pause: 0, old: "hangs", stops: true },
];

test("Fully autonomous: each stopped run goes on after its pause, one action per try, and ends after three", async () => {
  for (const { name, stopped, sends: action, pause, stops } of STOPS) {
    const made = page("night", [], undefined, stopped);
    const { sends, check, forget, status, stopAgain, task, main } = made;
    for (let n = 1; n <= 3; n++) {
      if (pause > 0) {
        await check(0);
        assert.equal(sends.length, n - 1, `${name}: the pause holds before try ${n}`);
        assert.match(status(), new RegExp(` · goes on at \\d+:\\d\\d · try ${n} of 3$`), name);
        assert.equal(main.taskStatus(task).kind, "done", name);
        await check(pause - 1000);
        assert.equal(sends.length, n - 1, name);
      }
      await check(15 * MINUTE);
      assert.deepEqual(sends, Array(n).fill(action), `${name}: try ${n}`);
      await check(1000);
      await check(MINUTE);
      assert.equal(sends.length, n, `${name}: one action per try`);
      forget();
      // The message of the next limit names an hour after the time now.
      stopAgain(action === "Continue" && pause > 60 * MINUTE ? { error: `resets ${new Date(made.world.now + 60 * MINUTE).getHours()}:${String(new Date(made.world.now + 60 * MINUTE).getMinutes()).padStart(2, "0")}` } : {});
    }
    assert.equal(status(), "failed · Dispatch tried 3 times", name);
    assert.equal(main.taskStatus(task).kind, "failed", name);
    await check(1000);
    await check(10 * MINUTE);
    await check(600 * MINUTE);
    assert.deepEqual(sends.slice(3), stops ? ["task_stop"] : [], `${name}: only a run that still holds its place is stopped, once`);
    if (stops) assert.equal(status(), "stopped · Dispatch tried 3 times", name);
  }
});

test("Night alone: no stopped run gets a try, and each card stays as it is", async () => {
  for (const { name, stopped, old } of STOPS) {
    const { sends, check, status, world, queuedReplies, main, task } = page("night", [], undefined, stopped);
    world.autonomous = false;
    await check(0);
    await check(200 * MINUTE);
    assert.deepEqual(sends, [], name);
    assert.equal(queuedReplies.size, 0, name);
    assert.equal(status(), old, name);
    assert.equal(main.taskAttentionWait(task)?.kind, name === "a run that hangs" ? "stuck" : undefined, name);
  }
});

test("Fully autonomous: a run that hangs waits for nobody while Dispatch tries it", () => {
  const { main, task } = page("night", [], undefined, { state: "approved", plan: 50, worker: HANGS });
  assert.equal(main.taskAttentionWait(task), null);
});

test("Fully autonomous: each draw of the card during and after a try says that Dispatch goes on", async () => {
  for (const { name, stopped, pause } of STOPS) {
    for (const fails of [false, true]) {
      const { check, draws, sends } = page("night", fails ? ["the worker script failed"] : [], undefined, stopped);
      await check(0);
      await check(pause);
      await check(1000);
      assert.equal(sends.length, 1, name);
      assert.ok(draws.length > 0, name);
      assert.deepEqual(draws.filter((one) => !/(goes on (now|at .*) · try [12] of 3|Continue goes out at the next check|sending) \| no wait$/.test(one)), [], `${name}, ${fails ? "the action fails" : "the action goes"}`);
      assert.match(draws.at(-1)!, fails ? /goes on at .* · try 2 of 3/ : /try 1 of 3|sending/, name);
    }
  }
});

test("Fully autonomous: a plan whose start failed starts again after the pause, with its decisions written once", async () => {
  const REFUSED = "the worker script failed";
  const { sends, check, status, decided, alerts, main, task } = page("night", [REFUSED, REFUSED, REFUSED, REFUSED], undefined, { state: "planning", plan: 50 });
  await check(0);
  for (let n = 1; n <= 3; n++) {
    assert.equal(sends.length, n, `start ${n}`);
    assert.match(status(), new RegExp(`^Start failed · goes on at \\d+:\\d\\d · try ${n} of 3$`));
    assert.deepEqual(alerts(), [], "the plan waits for nobody");
    assert.equal(main.taskAttentionWait(task), null);
    await check(3 * MINUTE - 1);
    assert.equal(sends.length, n, "the pause holds");
    await check(1);
  }
  assert.deepEqual(sends, Array(4).fill("task_approve"), "the first start and three tries");
  assert.deepEqual(decided, [true], "the tries write no decisions");
  await check(60 * MINUTE);
  await check(600 * MINUTE);
  assert.equal(sends.length, 4);
  assert.equal(status(), "failed · Dispatch tried 3 times");
  assert.equal(main.taskAttentionWait(task)?.kind, "plan", "the plan waits for the user again");
});

test("Fully autonomous: a start whose decisions could not be written gets a whole new start", async () => {
  const { sends, check, decided, world, task } = page("night", [], undefined, { state: "planning", plan: 50 });
  world.written = null;
  await check(0);
  assert.deepEqual([sends, decided], [[], [true]]);
  await check(2 * MINUTE);
  assert.equal(decided.length, 1, "the pause holds");
  world.written = 60;
  await check(MINUTE);
  await check(1000);
  assert.deepEqual(decided, [true, true]);
  assert.deepEqual(sends, ["task_approve"]);
  assert.equal(task.info.state, "approved");
});

test("a start that failed with only Night on stays with the user", async () => {
  const { sends, check, world } = page("night", ["the worker script failed"], undefined, { state: "planning", plan: 50 });
  world.autonomous = false;
  await check(0);
  await check(60 * MINUTE);
  assert.equal(sends.length, 1);
});

test("Fully autonomous: a worker at a permission prompt gets no try and alerts", async () => {
  for (const { name, stopped } of STOPS) {
    const { sends, check, task, main, workerList, world } = page("night", [], undefined, stopped);
    task.workers = [{ ...task.workers[0], state: "blocked" }];
    workerList.push({ id: "w-1", state: "blocked", host: "local", cwd: "D:/dev/project", name: "t-1 [work]" });
    const kinds = newWaits(main.currentWaits().waits, ["workers"], { marks: new Set(), scopes: new Set(["workers"]) }, true).map((wait) => wait.kind);
    assert.deepEqual(kinds, ["prompt"], name);
    assert.equal(main.taskAttentionWait(task)?.kind, "prompt", name);
    await check(0);
    await check(200 * MINUTE);
    assert.deepEqual(sends, [], name);
    assert.ok(world.autonomous);
  }
});

test("Fully autonomous: a task that the user stopped, a closed ticket and a stop with its own rule get no try", async () => {
  for (const { name, stopped } of STOPS) {
    const own = page("night", [], undefined, stopped);
    own.task.info.state = "stopped";
    const closed = ["done", "canceled"].map((status) => {
      const made = page("night", [], undefined, stopped);
      made.project.tickets.push({ id: "t-1", task: "", status });
      return made;
    });
    const connection = page("night", [], undefined, stopped);
    connection.world.errorStop = { step: "wait", at: AT + MINUTE, count: 1 };
    for (const { sends, check, queuedReplies } of [own, ...closed, connection]) {
      await check(0);
      await check(200 * MINUTE);
      assert.deepEqual(sends, [], name);
      assert.equal(queuedReplies.size, 0, name);
    }
    assert.notEqual(own.status(), "stopped · Dispatch tried 3 times", "the stop of the user keeps its words");
  }
});

test("Fully autonomous: a Continue that failed is one try, and the same stop gets the next one after the pause", async () => {
  const { sends, check, status } = page("night", [LOST, LOST, LOST], undefined, { state: "approved", plan: 50, worker: ENDED });
  await check(3 * MINUTE);
  assert.equal(sends.length, 1);
  assert.match(status(), /try 2 of 3$/);
  await check(3 * MINUTE - 1);
  assert.equal(sends.length, 1, "the pause holds");
  await check(1);
  assert.equal(sends.length, 2);
  await check(3 * MINUTE);
  assert.equal(sends.length, 3);
  assert.equal(status(), "failed · Dispatch tried 3 times");
  await check(60 * MINUTE);
  assert.equal(sends.length, 3);
});

test("Fully autonomous: after Take back the task waits for the user, also when the Continue waited long", async () => {
  for (const worker of [ENDED, { state: "working", idle: true, startedAt: AT - 5 * MINUTE }]) {
    const { sends, check, status, world, queuedReplies, main, task } = page("night", [], undefined, { state: "approved", plan: 50, worker });
    world.otherBranch = true;
    await check(0);
    await check(3 * MINUTE);
    assert.equal(queuedReplies.size, 1);
    assert.equal(status(), "Run stopped · Continue goes out at the next check", "not the words for a merge");
    await check(60 * MINUTE);
    assert.equal(queuedReplies.size, 1, "the reply stands, also for an idle run");
    main.takeBackReply(task);
    world.otherBranch = false;
    await check(60 * MINUTE);
    assert.deepEqual(sends, []);
    assert.doesNotMatch(status(), /try/);
  }
});

test("a click of the user starts the count again and gets no second Continue from Dispatch", async () => {
  const { sends, check, forget, status, stopAgain, main, task } = page("night", [], undefined, { state: "approved", plan: 50, worker: ENDED });
  for (let n = 1; n <= 3; n++) {
    await check(4 * MINUTE);
    forget();
    stopAgain();
  }
  assert.equal(status(), "failed · Dispatch tried 3 times");
  // The click of Continue in `continueParts`.
  main.userRestarts(task);
  await main.replyOrQueue(task, answeredRecord(0, [], new Map(), "Continue"), "Continue");
  assert.equal(sends.length, 4);
  forget();
  await check(MINUTE);
  assert.equal(sends.length, 4, "the click counts, so Dispatch waits for its effect");
  stopAgain();
  await check(0);
  assert.match(status(), /try 1 of 3$/);
});

test("Fully autonomous: a wait for a stopped task holds while that task still gets a try", async () => {
  const { sends, check, others, task, world } = page("night", [], { needs: "merge", wait: PROBLEM });
  world.now = AT;
  others.push({ name: "t-9", project: task.project, workers: [{ id: "w-9", state: "failed", ...ENDED, run: "work" }], info: { ...task.info, report: null as never, state: "approved", plan: { modified: 50 } } });
  await check(0);
  assert.deepEqual(sends, [], "Dispatch still tries t-9");
  // An older stop than 24 hours stays asleep, so nothing brings t-9 back.
  others[0].workers[0].endedAt = new Date(AT - 25 * 60 * MINUTE).toISOString();
  await check(MINUTE);
  assert.equal(sends.length, 1);
  assert.match(sends[0], /cannot end/);
});

test("main.ts: only the switch starts stopped runs, and each start that failed is recorded once", () => {
  const poll = source("approvePlans");
  assert.match(poll, /\n    continueErrorStops\(project, tasks\);\n.*\n    if \(autonomousOf\(project\.host, project\.cwd\)\) retryStops\(tasks\);/);
  assert.match(poll, /if \(!takeWait\(task\)\) return startFailed\(task, approval\.planTime\);/);
  assert.match(poll, /decisionsWritten\(task\) \? \[\] : \(task\.info\.decisions \?\? \[\]\)/);
  assert.match(source("mergeWaitOf"), /runStopOf\(other\)\?\.step === "end"/);
  assert.match(source("limitStops"), /if \(stopGoesOn\(runStopOf\(task\)\)\) return \[\];/);
  assert.doesNotMatch(source("runStopOf") + source("stopFactsOf"), /projectTaskList|taskList\(/, "the status asks it, and the list sorts by the status");
  for (const name of ["approveOrQueue", "resumeRow", "replanRow", "continueParts", "stuckRow"]) assert.match(source(name), /userRestarts\(task\);/, name);
  for (const name of ["resumeRow", "replanRow", "continueRow", "idleRow", "stuckRow", "planCard"]) assert.match(source(name), /stopTryLine\(task\)/, name);
});
