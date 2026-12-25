// Tests of the automatic replies that go out once (src/sendonce.ts, ticket
// a-send-that-failed-can-go-out-again): the answer of night mode and the Continue after a merge. A send
// that failed goes out again one minute later; a send that went, waits in the queue or was taken back
// does not. `page` runs the real functions of src/main.ts with stubs for the lists and the call of the
// worker script. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { ownAnswer, replySending, replyText, wordsReply } from "../src/answers.ts";
import { isErrorContinue } from "../src/errorstop.ts";
import { autoContinueLine, isAutoContinue } from "../src/mergewait.ts";
import * as nightRules from "../src/night.ts";
import { type AnsweredReport, answeredRecord, type QueuedReply, sentRecord } from "../src/repeat.ts";
import { RETRY_AFTER_MS, SendOnce } from "../src/sendonce.ts";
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
  workers: { id: string; state: string }[];
  info: { report: { modified: number }; questions: (typeof QUESTION)[] };
  project: object;
}

const FUNCTIONS = ["nightAnswerKey", "mergeContinueKey", "sendFailed", "userAnswers", "nightDefaults", "continueMergeWaits", "sendQueuedReply", "replyOrQueue", "otherReplyWaits", "queueReply", "takeBackReply", "sendOwnWords", "takeWait", "startRefused"];

/** One project with one task whose report waits: for an answer (`night`) or for a merge that is done (`merge`). */
function page(kind: "night" | "merge", results: string[]) {
  const project = { host: "local", cwd: "D:/dev/project" };
  const task: TestTask = { name: "t-1", workers: [{ id: "w-1", state: "done" }], info: { report: { modified: 100 }, questions: kind === "night" ? [QUESTION] : [] }, project };
  const world = { now: 1_000_000, otherBranch: false };
  const reads = { tasks: 0, workers: 0 };
  const sends: string[] = [];
  const others: TestTask[] = [];
  const queuedReplies = new Map<string, QueuedReply>();
  const answeredReports = new Map<string, AnsweredReport>();
  const sendingReplies = new Map<string, { modified: number; sentAt: number | null }>();
  const busyTasks = new Set<TestTask>();
  const actionErrors = new Map<TestTask, string>();
  const queueKey = (one: TestTask) => `${project.cwd}\n${one.name}`;
  /** The report waits: no reply to it waits, goes out or went, and no worker runs (`reportWaits`, `mergeWaitOf`). */
  const waits = (one: TestTask): boolean => {
    const modified = one.info.report.modified;
    const live = one.workers.some((worker) => worker.state === "working");
    return !live && queuedReplies.get(queueKey(one))?.record.modified !== modified && !replySending(sendingReplies.get(queueKey(one)), modified, live, world.now) && answeredReports.get(queueKey(one))?.modified !== modified;
  };
  const nothing = () => {};
  const stubs: Record<string, unknown> = {
    ...nightRules,
    Date: { now: () => world.now },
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
    openQuestions: (one: TestTask) => (waits(one) ? one.info.questions : []),
    mergeWaitOf: (one: TestTask) => (kind === "merge" && waits(one) ? { kind: "ready", tasks: [{ name: "t-0" }] } : null),
    projectTaskList: () => [task, ...others],
    replyStands: () => true,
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
    taskAction: async (one: TestTask, _command: string, args: { text: string }) => {
      busyTasks.add(one);
      actionErrors.delete(one);
      sends.push(args.text);
      const error = results.shift() ?? "";
      await null;
      if (error) actionErrors.set(one, error);
      busyTasks.delete(one);
      poll();
      return !error;
    },
    cancelKeptReply: nothing, renderChats: nothing, requestDraw: nothing, dropAnswerDrafts: nothing,
    isMergeMessage: () => false,
    replyText, wordsReply, ownAnswer, answeredRecord, sentRecord, isAutoContinue, isErrorContinue, autoContinueLine, waitOf, pauseOf,
  };
  const main = new Function(...Object.keys(stubs), `${stripTypeScriptTypes(FUNCTIONS.map(source).join("\n"))}\nreturn { ${FUNCTIONS.join(", ")} };`)(...Object.values(stubs));
  /** The part of `approvePlans` that sends the two automatic replies and the waiting reply. */
  function poll(): void {
    if (kind === "night") main.nightDefaults(project, [task]);
    main.continueMergeWaits(project, [task]);
    const reply = queuedReplies.get(queueKey(task));
    if (reply && !world.otherBranch && !busyTasks.has(task) && !main.startRefused(task)) void main.sendQueuedReply(task, reply);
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
  return { forget, world, others, queueKey, reads, task, sends, queuedReplies, answeredReports, sendingReplies, actionErrors, main, check, key: queueKey(task) };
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
