// Tests of the phone page (ticket i-need-an-iphone-app-with-just-overview): the key from the address,
// the link of the code in Options, the status of a task and the plain data of the project cards.
// Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { doneTasks, listedTasks, runStarting } from "../src/overview.ts";
import { phoneLink, phonePinOk, phoneSetup } from "../src/phonelink.ts";
import { replyText } from "../src/answers.ts";
import { confirmChoice, confirmQuestion } from "../src/confirm.ts";
import { defaultChoice, failedChecks, pickState } from "../src/checks.ts";
import { countsMerged, mergeWait } from "../src/mergewait.ts";
import { isConnectionError } from "../src/errorstop.ts";
import { NOTHING, nowText, phoneLine } from "../src/nowline.ts";
import { waitName } from "../src/stuck.ts";
import { addedKeyText, pathKey, allRows, approvalQueued, hostFromText, hostsFromAddress, hostsFromText, hostsToText, inChoice, newPlanRow, PLAN_CHANGED, PLAN_NEW_TEXT, keyHost, normalKey, phoneLabel, phoneProjectKey, type PhoneProject, startHosts, homeScreenHint, inProgressPlace, keyAddress, keyBytes, pasteBytes, PHONE_KEYS, terminalLabel, keyFromAddress, keyFromHash, keyFromText, oldKeyText, phoneAnswer, PIN_ERRORS, pinMessage, phoneNeedsSteps, phoneReplan, phoneApproval, phoneFirstPicks, phoneBoards, phoneCards, phoneLost, phoneNumbers, phonePhase, phonePlan, phoneReply, phoneStatus, phoneTasks, type PhoneTicket, planMark, reportMark, rowAction, rowTile, screenRow, showAllKey, shownRoots, ticketProjects, ticketTask, toggleColumn, toggleRoot, viewFromText, viewToText, type PhoneRow, type PhoneTask, type PhoneTaskInfo, type PhoneTools, type PhoneWorker, workerInProject } from "../src/phonemodel.ts";
import { boardTickets, type BoardColumn, columnCards, type InProgressView, COLUMNS, countText, type Ticket } from "../src/tickets.ts";
import { taskTldr } from "../src/tldr.ts";
import { groupCount } from "../src/topbar.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const KEY = "ab".repeat(32);
const ROOT = "D:\\work\\alpha";
/** The computer the page came from. */
const HERE = "100.64.0.1:7470";

const tools: PhoneTools = {
  listedTasks,
  doneTasks: (tasks, view, time) => doneTasks(tasks, view, time),
  runStarting,
  taskTldr,
  groupCount,
  countText: (tickets) => countText(tickets as readonly Pick<Ticket, "status">[]),
  columns: COLUMNS,
  columnTickets: (tickets, status, view, place) =>
    boardTickets(tickets as Ticket[], status as BoardColumn, view as (ticket: Ticket) => InProgressView, place as ((ticket: Ticket) => { rank: number; time: number }) | undefined),
  columnCards: (cards, status, showAll) => columnCards(cards, status as BoardColumn, false, showAll),
  confirmQuestion,
  replyText,
  confirmChoice,
  defaultChoice,
  phoneLine,
  clock: (time) => `T${time}`,
  waitName,
  mergeWait,
  countsMerged,
  pickState,
  failedChecks,
  isConnectionError,
};

function info(name: string, fields: Partial<PhoneTaskInfo> = {}): PhoneTaskInfo {
  return { name, state: "", plan: null, summary: [], report: null, header: null, questions: [], about: "", did: "", ...fields };
}

function worker(name: string, state: string, fields: Partial<PhoneWorker> = {}): PhoneWorker {
  return { id: `id-${name}`, name, cwd: ROOT, startedAt: 10, state, ...fields };
}

/** A project of the computer of the page; another computer with `host`. */
function project(fields: Pick<PhoneProject, "list" | "error">, workers: PhoneWorker[] = [], host = HERE, root = ROOT, hostName = ""): PhoneProject {
  return { root, host, hostName, key: phoneProjectKey(host, root, HERE), workers, ...fields };
}

function task(fields: Partial<PhoneTaskInfo> | null, workers: PhoneWorker[] = []): PhoneTask {
  return { name: "t", workers, info: fields ? info("t", fields) : null };
}

const NOW = 35 * 60_000 + 10;
/** The status line of a task as one text, 35 minutes after a worker of the tests started; its clock shows `T<ms>`. */
function lineOf(one: PhoneTask, sent: ReadonlySet<string> = new Set(), merging: string | null = null, others: PhoneTaskInfo[] = [], tickets: PhoneTicket[] = []): string {
  const workers = one.workers.map((each) => ({ ...each, name: each.name ?? one.name }));
  const tasks = one.info ? [one.info, ...others] : others;
  const row = allRows(phoneCards([project({ list: { tasks, tickets, merging }, error: "" }, workers)], tools, sent)).find((each) => each.name === one.name);
  return nowText(row!.line, NOW);
}

const FILE = { modified: 5 };
const REPORT = (state: string, needs: string) => ({ report: FILE, header: { state, needs } });

test("the key comes from the address fragment or from a pasted text", () => {
  assert.equal(keyFromHash(`#key=${KEY}`), KEY);
  assert.equal(keyFromHash(`#key=${KEY.toUpperCase()}`), KEY);
  assert.equal(keyFromHash("#key=abc"), null);
  assert.equal(keyFromHash(""), null);
  assert.equal(keyFromHash(`#other=${KEY}`), null);
  assert.equal(keyFromText(`http://100.64.0.1:7470/#key=${KEY}`), KEY);
  assert.equal(keyFromText(` ${KEY}\n`), KEY);
  assert.equal(keyFromText("short"), null);
});

test("the link takes the first address that is not 127.x", () => {
  assert.equal(phoneLink(["127.0.0.1:7470", "100.64.0.1:7470"], KEY), `http://100.64.0.1:7470/#key=${KEY}`);
  assert.equal(phoneLink(["100.64.0.1:7470", "127.0.0.1:7470"], KEY), `http://100.64.0.1:7470/#key=${KEY}`);
  assert.equal(phoneLink(["127.0.0.1:7470"], KEY), null, "no tailnet address");
  assert.equal(phoneLink([], KEY), null);
  assert.equal(phoneLink(["100.64.0.1:7470"], null), null, "no key");
});

test("the key of the address: the fragment first, then the query, with the same check", () => {
  const other = "cd".repeat(32);
  assert.equal(keyFromAddress("", `#key=${KEY}`), KEY);
  assert.equal(keyFromAddress(`?key=${KEY}`, ""), KEY);
  assert.equal(keyFromAddress(`?key=${KEY.toUpperCase()}`, ""), KEY);
  assert.equal(keyFromAddress(`?a=1&key=${KEY}`, ""), KEY);
  assert.equal(keyFromAddress(`?key=${other}`, `#key=${KEY}`), KEY, "a new scan wins over the saved address");
  assert.equal(keyFromAddress(`?key=${KEY}`, "#key=abc"), KEY, "a bad fragment does not hide the query");
  assert.equal(keyFromAddress("?key=abc", ""), null);
  assert.equal(keyFromAddress(`?key=${KEY}0`, ""), null, "65 characters");
  assert.equal(keyFromAddress(`?other=${KEY}`, ""), null);
  assert.equal(keyFromAddress("", ""), null);
  assert.equal(keyAddress(KEY), `/?key=${KEY}`);
  assert.equal(keyFromAddress(keyAddress(KEY).slice(1), ""), KEY, "the address that the page writes gives the key back");
});

test("the Home Screen hint shows only in Safari on an iPhone, until Got it", () => {
  assert.equal(homeScreenHint(false, false), true);
  assert.equal(homeScreenHint(false, true), false, "after Got it");
  assert.equal(homeScreenHint(true, false), false, "already the icon");
  assert.equal(homeScreenHint(undefined, false), false, "another browser");
});

test("a refused key tells an icon to replace itself", () => {
  assert.ok(oldKeyText(true).includes("Options, tab Phone"));
  assert.ok(oldKeyText(true).includes("Home Screen again") && oldKeyText(true).includes("delete this icon"));
  for (const standalone of [false, undefined]) {
    assert.ok(oldKeyText(standalone).includes("Options, tab Phone"));
    assert.ok(!oldKeyText(standalone).includes("delete this icon"));
  }
});

test("each step of the phone setup", () => {
  const addresses = ["127.0.0.1:7470", "100.64.0.1:7470"];
  const link = `http://100.64.0.1:7470/#key=${KEY}`;
  assert.deepEqual(phoneSetup(false, addresses, KEY, false, true), { step: "start", link: null }, "host off");
  assert.deepEqual(phoneSetup(false, addresses, KEY, true, true), { step: "start", link: null }, "host off, the window still lists it");
  assert.deepEqual(phoneSetup(true, ["127.0.0.1:7470"], KEY, true, true), { step: "tailscale", link: null }, "no tailnet address");
  assert.deepEqual(phoneSetup(true, addresses, null, true, true), { step: "tailscale", link: null }, "no phone key");
  assert.deepEqual(phoneSetup(true, addresses, KEY, false, true), { step: "connect", link }, "this window does not use the host");
  assert.deepEqual(phoneSetup(true, addresses, KEY, false, false), { step: "connect", link }, "the window comes before the PIN");
  assert.deepEqual(phoneSetup(true, addresses, KEY, true, false), { step: "pin", link }, "no PIN yet: the code shows already");
  assert.deepEqual(phoneSetup(true, addresses, KEY, true, true), { step: "scan", link });
});

// Ticket a-pin-unlocks-the-phone-page: the PIN rule of Options and the texts of the PIN screen.
test("the PIN rule of Options: at least 6 digits, nothing else", () => {
  for (const good of ["123456", "000000", "123456789012"]) assert.ok(phonePinOk(good), good);
  for (const bad of ["12345", "", "12345a", "a23456", "12 3456", "123456\n", "１２３４５６", "-123456", "1.23456"]) assert.ok(!phonePinOk(bad), JSON.stringify(bad));
});

test("the texts of the PIN screen per host error", () => {
  assert.deepEqual(pinMessage("", false), { text: "Enter the PIN of this phone.", form: true });
  assert.deepEqual(pinMessage(PIN_ERRORS.needed, false), { text: "Enter the PIN of this phone.", form: true }, "the unlock ended");
  assert.deepEqual(pinMessage("", true), { text: "Enter the PIN to type into the terminal.", form: true });
  assert.deepEqual(pinMessage(PIN_ERRORS.terminal, false), { text: "Enter the PIN to type into the terminal.", form: true });
  assert.deepEqual(pinMessage(PIN_ERRORS.noPin, false), { text: "Set a PIN on the computer first: Options, tab Phone, Set PIN.", form: false }, "nothing to type without a PIN");
  assert.deepEqual(pinMessage(PIN_ERRORS.locked, true), { text: "The phone is locked after 5 wrong PINs. Unlock it on the computer in Options, tab Phone.", form: true });
  assert.deepEqual(pinMessage(`${PIN_ERRORS.wrong}; 3 tries left`, false), { text: "Wrong PIN. 3 tries left.", form: true });
  assert.deepEqual(pinMessage(`${PIN_ERRORS.wrong}; 1 tries left`, true), { text: "Wrong PIN. 1 try left.", form: true });
  assert.deepEqual(pinMessage(PIN_ERRORS.wrong, false), { text: "Wrong PIN.", form: true }, "an older host without the count");
  assert.deepEqual(pinMessage("the connection ended", false), { text: "Enter the PIN of this phone.", form: true }, "any other error asks for the PIN");
  const host = read("../src-tauri/src/host/phone.rs");
  for (const text of Object.values(PIN_ERRORS)) assert.ok(host.includes(`"${text}"`), `the host has the text: ${text}`);
  const page = read("../src/phone/main.ts");
  assert.ok(!page.includes("localStorage.setItem(UNLOCK_STORE") && page.includes("sessionStorage.setItem(UNLOCK_STORE + `:${link.id}`"), "the token lives only while the app lives, one per computer");
  assert.ok(!/(localStorage|sessionStorage)\.setItem\([^)]*pin/i.test(page), "the page never stores the PIN");
});

test("each status of a task", () => {
  const cases: [PhoneTask, string, string, string, string][] = [
    [task({ state: "planning", plan: FILE }), "waits", "plan-ready", "The plan is ready since T5. Read it, then tap Approve or Reject.", "plan-ready"],
    [task({ ...REPORT("needs-decision", "decision"), questions: [{ number: 1, text: "Which?", options: ["A"] }] }), "waits", "question", "The worker has a question for you since T5. Tap to answer.", "question"],
    [task(REPORT("needs-decision", "permission")), "waits", "permission", "The worker may not do a step, since T5. Change the rule and continue it on the computer.", "permission"],
    [task(REPORT("needs-decision", "decision")), "waits", "no-question", "The worker waits but asks no question, since T5. Tap to write a reply.", "question"],
    [task({ state: "planning" }, [worker("t [plan]", "working")]), "working", "run", "The plan run writes the plan, 35 min so far. You need to do nothing.", "planning"],
    [task({ state: "working" }, [worker("t [work]", "working")]), "working", "run", "The work run does the approved plan, 35 min so far. You need to do nothing.", "working"],
    [task({ state: "working" }, [worker("t [work]", "blocked")]), "waits", "prompt", "The work run waits for your permission. Answer it on the computer.", "prompt"],
    [task(null, [worker("t", "working")]), "working", "run", "The worker works, 35 min so far. You need to do nothing.", "none"],
    [task({ ...REPORT("done", "nothing"), branch: { exists: true, merge: "" } }), "waits", "merge", "The work is done since T5. Merge it on the computer.", "merge"],
    [task({ state: "working", elsewhere: true }), "waits", "away", "This task ran on another computer. Get its result from there.", "elsewhere"],
    [task({ state: "stopped" }), "failed", "stopped", "This task is stopped. You need to do nothing.", "stopped"],
    [task({ state: "working" }, [worker("t [work]", "failed")]), "failed", "ended", "The work run stopped before it was done. Tap Continue.", "failed"],
    // A work run that ended without a report (ticket a-work-run-that-ended-without-a-report).
    [task({ state: "working", plan: FILE }, [worker("t [plan]", "done", { startedAt: 5, result: true }), worker("t [work]", "done", { result: false, finished: true })]), "failed", "ended", "The work run stopped before it was done. Tap Continue.", "failed"],
    // The seconds after Approve: only the plan run is listed.
    [task({ state: "approved", plan: FILE }, [worker("t [plan]", "done", { result: true })]), "done", "work-starts", "The plan is approved, and the work run starts now. You need to do nothing.", "starting"],
    [task({ state: "working", plan: FILE }, [worker("t [work]", "done", { result: false, finished: false })]), "done", "work-starts", "The plan is approved, and the work run starts now. You need to do nothing.", "starting"],
    [task({ ...REPORT("working", "nothing"), unverified: [] }), "waits", "unverified", "The report is not proved: the work run ran no command. Read it and take it as done on the computer.", "unverified"],
    [task({ ...REPORT("working", "nothing"), unverified: ["a", "b"] }), "waits", "unverified", "The report is not proved: 2 chosen checks did not run. Read it and take it as done on the computer.", "unverified"],
    [task({ ...REPORT("done", "nothing"), taken: { at: 1 } }), "done", "done", "The work is done since T5. You need to do nothing.", "done"],
    [task(REPORT("done", "nothing")), "done", "done", "The work is done since T5. You need to do nothing.", "done"],
    [task(REPORT("failed", "nothing")), "failed", "failed", "The work failed, T5. Read the report on the computer.", "failed"],
  ];
  for (const [one, kind, state, text, phase] of cases) {
    assert.deepEqual(phoneStatus(one), { kind, state }, text);
    assert.equal(lineOf(one), text);
    assert.equal(phonePhase(one), phase, text);
  }
  const merging = task({ ...REPORT("done", "nothing"), branch: { exists: true, merge: "" } });
  assert.deepEqual(phoneStatus(merging, "t"), { kind: "waits", state: "merge-runs" });
  assert.equal(phoneStatus(task({ ...REPORT("needs-decision", "decision"), state: "stopped" })).state, "stopped", "a stopped task asks nothing");
});

// Ticket the-phone-page-shows-the-same-status: the line of the card on the computer, with the action of the phone.
const WAIT = { task: "b1", description: "Full network test", command: "npm test\nsecond line", output: null, since: 10 };
const DONE = REPORT("done", "nothing");
const BRANCH = { exists: true, merge: "", base: "main" };
const RUN = (state: string, fields: Partial<PhoneWorker> = {}) => worker("t [work]", state, fields);
// Ticket the-phone-page-says-stopped-connection: a work run that stopped at a connection error.
const OFFLINE = "API Error: Request timed out";
const LOST = RUN("done", { error: OFFLINE, endedAt: "1970-01-01T00:00:09Z" });
const LOST_LINE = "The connection to Claude stopped the work run, T9000. Tap Continue.";

/** The states with a time, a name or a count that the older cases do not have: the task, its line, and its kind (unchanged by the ticket). */
const LINES: [PhoneTask, string, string][] = [
  [task({ state: "working" }, [RUN("working", { quiet: WAIT })]), "“Full network test” is running, 35 min so far. You need to do nothing.", "working"],
  // Ticket the-task-card-shows-when-a-long-test-can: the time from the start of the command, and its last time.
  [task({ state: "working" }, [RUN("working", { waits: { ...WAIT, since: 99, started: 10, last: 58 * 60_000 } })]), "“Full network test” is running, 35 min so far, last time 58 min. You need to do nothing.", "working"],
  [task({ state: "working" }, [RUN("working", { quiet: { ...WAIT, since: 99, started: 10, last: 34 * 60_000 } })]), "“Full network test” is running, 35 min so far, longer than the last time (34 min). You need to do nothing.", "working"],
  [task({ state: "working" }, [RUN("working", { waits: { ...WAIT, started: 10, last: null } })]), "“Full network test” is running, 35 min so far. End time not known. You need to do nothing.", "working"],
  [task({ state: "working" }, [RUN("working", { stuck: { ...WAIT, started: 5, last: 58 * 60_000 } })]), "“Full network test” has done nothing for 35 min. Stop the command or the run on the computer.", "working"],
  [task({ state: "working" }, [RUN("working", { stuck: WAIT })]), "“Full network test” has done nothing for 35 min. Stop the command or the run on the computer.", "working"],
  [task({ state: "working" }, [RUN("working", { stuck: { ...WAIT, description: null } })]), "A long command (npm test) has done nothing for 35 min. Stop the command or the run on the computer.", "working"],
  [task({ state: "working" }, [RUN("working", { idle: true })]), "The work run stopped before it was done. Continue it on the computer.", "working"],
  [task({ state: "planning" }, [worker("t [plan]", "working", { idle: true })]), "The plan run stopped before it was done. Continue it on the computer.", "working"],
  [task({ state: "working" }, [RUN("working", { idle: true, error: "Limit", errorKind: "rate_limit" })]), "The usage limit of Claude stopped the work run. Continue it on the computer when the limit is over.", "working"],
  [task({ state: "working" }, [RUN("done", { error: "Limit", errorKind: "rate_limit" })]), "The usage limit of Claude stopped the work run. Tap Continue when the limit is over.", "failed"],
  [task({ state: "planning" }, [worker("t [plan]", "done", { error: "Limit", errorKind: "rate_limit" })]), "The usage limit of Claude stopped the plan run. Tap Continue when the limit is over.", "failed"],
  [task({ state: "working" }, [RUN("working", { startedAt: null })]), "The work run does the approved plan. You need to do nothing.", "working"],
  [task({ state: "planning" }), "The plan run starts now. You need to do nothing.", "done"],
  [task({ state: "planning", plan: FILE, decisions: [{ number: 1, title: "Which?", hold: true, options: [] }] }), "The plan is ready since T5. Read it and choose, then tap Approve.", "waits"],
  [task({ state: "planning", plan: FILE, starting: { folder: 1 } }), "The plan is approved, and the work run starts now. You need to do nothing.", "waits"],
  [task({ state: "planning", plan: FILE, approved: 5, approvedAt: 7 }), "The plan is approved and waits for the computer, since T7. You need to do nothing.", "done"],
  [task({ state: "planning", plan: FILE, approved: 5 }), "The plan is approved and waits for the computer. You need to do nothing.", "done"],
  [task({ ...REPORT("needs-decision", "decision"), questions: [1, 2, 3].map((number) => ({ number, text: "Which?", options: ["A", "B"] })) }), "The worker has 3 questions for you since T5. Tap to answer.", "waits"],
  [task({ ...REPORT("needs-decision", "decision"), questions: [{ number: 1, text: "Agree?", options: ["Keep", "Change"] }], checkResult: ["- a: yes"] }), "A check result waits for you since T5. Tap to confirm, or write what to change.", "waits"],
  [task({ ...DONE, branch: { ...BRANCH, merge: "done abc 1" } }), "The work is done since T5. You need to do nothing.", "done"],
  [task({ ...REPORT("failed", "nothing"), branch: BRANCH }), "The work failed, T5. Read the report on the computer.", "waits"],
  [task({ ...DONE, state: "stopped", branch: BRANCH }), "This task is stopped. Merge it on the computer.", "waits"],
  [task({ state: "stopped", branch: BRANCH }, [RUN("stopped", { endedAt: "1970-01-01T00:00:09Z" })]), "This task is stopped since T9000. Resume it or merge it on the computer.", "waits"],
  [task({ state: "stopped" }, [RUN("stopped")]), "This task is stopped. Resume it on the computer.", "failed"],
  [task({ state: "" }, [RUN("failed")]), "The work failed. Open the run on the computer and read why.", "failed"],
  [task({ ...DONE, checksOpen: true }), "Dispatch picks the checks for this work now. You need to do nothing.", "done"],
  [task({ ...DONE, checksOpen: true, branch: BRANCH }), "Dispatch picks the checks for this work now. You need to do nothing.", "waits"],
  [task({ ...DONE, checksOpen: true, picked: { report: 5 } }), "The checks for this work are picked. Run them on the computer.", "done"],
  [task({ ...DONE, checksOpen: true, picked: { report: 5 }, checked: { started: "1970-01-01T00:00:00.010Z", ended: null, results: [] } }), "The checks are running, 35 min so far. You need to do nothing.", "done"],
  [task({ ...DONE, checksOpen: true, picked: { report: 5 }, checked: { started: "", ended: "x", results: [{ name: "build", exit: 1 }, { name: "lint", exit: 0 }] } }), "This check failed: build. Read the result on the computer.", "done"],
  [task({ state: "working" }, [LOST]), LOST_LINE, "failed"],
  [task({ state: "working", ...DONE, branch: BRANCH }, [LOST]), LOST_LINE, "failed"],
];

test("the phone line of each state with a time, a name or a count, and its kind as before", () => {
  for (const [one, text, kind] of LINES) {
    assert.equal(lineOf(one), text);
    assert.equal(phoneStatus(one).kind, kind, text);
  }
  assert.equal(lineOf(task({ ...DONE, branch: BRANCH }), new Set(), "t"), "The work goes into main now. You need to do nothing.");
});

test("a long command without a description is cut on the phone", () => {
  const wait = { ...WAIT, description: null, command: `npm run net-test -- ${"x".repeat(480)}` };
  const line = lineOf(task({ state: "working" }, [RUN("working", { stuck: wait })]));
  assert.equal(line, `A long command (npm run net-test -- ${"x".repeat(39)}…) has done nothing for 35 min. Stop the command or the run on the computer.`);
});

test("a guarded file: the phone gives the reason of the card and asks for Approve", () => {
  const decisions = [{ number: 1, title: "Which?", hold: true, options: [], answered: { text: "A", own: true, option: null } }];
  const text = (fields: Partial<PhoneTaskInfo>) => lineOf(task({ state: "planning", plan: FILE, ...fields }));
  assert.equal(
    text({ decisions, guarded: ["scripts/nettest.ps1"] }),
    "Your answers are saved, and the plan waits for you since T5, because it changes the guarded file scripts/nettest.ps1. Tap Approve to start the work run.",
  );
  assert.equal(
    text({ guarded: ["scripts/nettest.ps1"] }),
    "The plan waits for you since T5, because it changes the guarded file scripts/nettest.ps1. Tap Approve to start the work run.",
  );
  assert.equal(text({ decisions, guarded: [] }), "The plan is ready since T5. Read it and choose, then tap Approve.", "nothing guarded: as before");
});

test("the phone line of a task that waits for the merge of others", () => {
  const waiting = (waitsFor: string[], branch = true) => task({ ...REPORT("waiting", "merge"), waitsFor, ...(branch ? { branch: BRANCH } : {}) });
  const others = [info("a", { state: "working" }), info("b", { state: "working", about: "Red dots" }), info("c", { state: "stopped", about: "Old one" }), info("d", { ...DONE })];
  const tickets = [ticket("a", "in-progress", { title: "Blue buttons" })];
  const text = (one: PhoneTask) => lineOf(one, new Set(), null, others, tickets);
  assert.equal(text(waiting(["a", "b"])), "This task waits for the merge of Blue buttons and Red dots, since T5. You need to do nothing.");
  assert.equal(text(waiting(["a"], false)), "This task waits for the merge of Blue buttons, since T5. You need to do nothing.");
  assert.equal(text(waiting(["d"])), "The other tasks are merged, and this task goes on soon. You need to do nothing.");
  assert.equal(text(waiting(["c"])), "This task waits for Old one, which cannot finish. Go on or stop it on the computer.");
  assert.equal(text(waiting(["gone"])), "This task waits for a task that cannot finish. Go on or stop it on the computer.");
  assert.deepEqual(phoneStatus(waiting(["a"])), { kind: "waits", state: "merge-wait" }, "the kind stays");
});

test("a send from this phone wins over the state", () => {
  const ask = task({ ...REPORT("needs-decision", "decision"), questions: [{ number: 1, text: "Which?", options: ["A"] }] });
  const ready = task({ state: "planning", plan: FILE });
  const text = "Your answer waits for the computer. You need to do nothing.";
  assert.equal(lineOf(ask, new Set([reportMark(ask)])), text);
  assert.equal(lineOf(ready, new Set([planMark(ready)])), text, "a Reject");
});

test("each phone line names no click and no place below, and ends with an action or no need to act", () => {
  const code = read("../src/phone/main.ts");
  for (const [one, text] of LINES) {
    assert.doesNotMatch(text, /click|below/i);
    assert.match(text, /(\b[Tt]ap [^.]*|on the computer[^.]*|You need to do nothing)\.$/, text);
    assert.equal(/Tap Continue/.test(text), phoneLost(one, new Set()) !== null, `Continue only with its button: ${text}`);
  }
  const fn = (name: string) => code.slice(code.indexOf(`function ${name}(`), code.indexOf("\n}\n", code.indexOf(`function ${name}(`)));
  for (const name of ["tileElement", "rowElement"]) assert.ok(fn(name).includes("lineElement("), name);
  const css = read("../src/phone/phone.css");
  for (const name of ["tile-line", "status"]) {
    const rule = new RegExp(`\\n\\.${name} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
    assert.match(rule, /overflow-wrap: anywhere/, name);
    assert.doesNotMatch(rule, /nowrap|ellipsis|hidden/, name);
  }
});

test("a card lists the tasks in work, 5 finished tasks and the ticket count", () => {
  const finished = Array.from({ length: 7 }, (_, at) => info(`done-${at}`, { ...REPORT("done", "nothing"), report: { modified: at }, about: `Finished ${at}`, did: "It works" }));
  const tasks = [
    info("plan", { state: "planning", plan: { modified: 100 }, summary: ["A summary"], about: "New page" }),
    info("run", { state: "working", about: "Busy" }),
    info("ask", { ...REPORT("needs-decision", "decision"), questions: [{ number: 1, text: "Which one?", options: [] }] }),
    ...finished,
  ];
  const workers = [worker("run [work]", "working")];
  const list = { tasks, tickets: [{ status: "new" }, { status: "new" }, { status: "backlog" }, { status: "done" }], merging: null };
  const [card] = phoneCards([project({ list, error: "" }, workers)], tools);
  assert.equal(card.name, "alpha");
  assert.equal(card.loaded, true);
  assert.deepEqual(card.count, { text: "2 wait", kind: "waits" });
  assert.deepEqual(new Set(card.inWork.map((row) => row.name)), new Set(["plan", "ask", "run"]));
  assert.equal(card.inWork.at(-1)?.name, "run", "what waits for the user comes first");
  const plan = card.inWork.find((row) => row.name === "plan")!;
  assert.deepEqual([nowText(plan.line, NOW), plan.about, plan.now], ["The plan is ready since T100. Read it, then tap Approve or Reject.", "New page", "Plan: A summary"]);
  assert.equal(card.inWork.find((row) => row.name === "ask")?.now, "Asks: Which one?");
  assert.deepEqual(card.done.map((row) => row.name), ["done-6", "done-5", "done-4", "done-3", "done-2"]);
  assert.equal(card.done[0].now, "Done: It works");
  assert.equal(card.tickets, "Tickets · 2 scheduled · 1 in backlog");
});

// Ticket no-task-ids-in-the-texts-that-the-user.
test("a row has the title of its ticket, found by the id or by the task name, else none", () => {
  const tasks = [info("t-1", { state: "working" }), info("other", { state: "working" }), info("t-3", { state: "working" })];
  const tickets = [{ status: "new" }, { id: "t-1", title: " First ", status: "in-progress" }, { id: "t-2", task: "other", title: "Second", status: "in-progress" }];
  const [card] = phoneCards([project({ list: { tasks, tickets, merging: null }, error: "" }, [])], tools);
  assert.deepEqual(Object.fromEntries([...card.inWork, ...card.done].map((one) => [one.name, one.title])), { "t-1": "First", other: "Second", "t-3": "" });
  const page = read("../src/phone/main.ts");
  assert.equal(page.split("row.title || row.about || row.name").length - 1, 3, "the row, the tile and the screen");
});

test("a project without a reply says so, and a paused project shows it", () => {
  const [empty] = phoneCards([project({ list: null, error: "no answer" })], tools);
  assert.deepEqual([empty.loaded, empty.error, empty.tickets, empty.count.text], [false, "no answer", "Tickets", "idle"]);
  const [none] = phoneCards([project({ list: { tasks: [], tickets: [] }, error: "" })], tools);
  assert.equal(none.tickets, "Tickets · 0 scheduled · 0 in backlog");
  const [paused] = phoneCards([project({ list: { tasks: [], tickets: [], paused: true }, error: "" })], tools);
  assert.deepEqual(paused.count, { text: "paused", kind: "paused" });
});

test("the workers of another project do not count", () => {
  const other = worker("x [work]", "working", { cwd: "D:\\work\\alpha-two" });
  const below = worker("y [work]", "working", { cwd: "d:\\WORK\\alpha\\sub" });
  assert.equal(workerInProject(other, ROOT), false, "a longer folder name is another project");
  assert.equal(workerInProject(below, ROOT), true);
  assert.equal(workerInProject({ cwd: null }, ROOT), false);
  const [card] = phoneCards([project({ list: { tasks: [], tickets: [] }, error: "" }, [other, below])], tools);
  assert.deepEqual(card.count, { text: "1 working", kind: "working" });
  assert.deepEqual(card.inWork.map((row) => row.name), ["y"]);
  assert.deepEqual(phoneTasks([worker("z [plan]", "done"), worker("z [work]", "working")], []).map((one) => one.workers.length), [2], "both runs are one task");
});

test("a window sends each host only the projects of that host", () => {
  const main = read("../src/main.ts");
  const start = main.indexOf("async function publishWorkspaces(");
  assert.ok(start > 0);
  const body = main.slice(start, main.indexOf("\n}\n", start));
  assert.ok(body.includes("leaseHosts().map(async (host) =>"), "one list per host");
  assert.ok(body.includes("refs.filter((ref) => ref.host === host)"), "only the projects of that host");
  assert.ok(body.includes('call(host, "workspaces_set", { roots })'), "the list goes to that host");
});

test("the page has no manifest, which would drop the key from the saved address", () => {
  const page = read("../phone.html");
  assert.ok(!/rel=["']?manifest/i.test(page));
  assert.ok(page.includes("viewport-fit=cover") && page.includes("apple-touch-icon") && page.includes("apple-mobile-web-app-capable"));
});

test("the top of the phone home stays fixed and covers the status bar area", () => {
  const css = read("../src/phone/phone.css");
  const rule = (sel: string) => css.slice(css.indexOf(`${sel} {`), css.indexOf("}", css.indexOf(`${sel} {`)));
  const top = rule(".top");
  for (const part of ["position: sticky", "top: 0", "background: var(--bg)", "env(safe-area-inset-top)"]) assert.ok(top.includes(part), part);
  assert.ok(!rule("#app").includes("safe-area-inset-top"));
  const main = read("../src/phone/main.ts");
  const fn = main.slice(main.indexOf("function showPanel("));
  assert.ok(fn.slice(0, fn.indexOf("\n}")).includes("window.scrollTo(0, 0)"));
});

test("the phone code uses nothing that a plain http page lacks and draws no markup", () => {
  for (const path of ["../src/phone/main.ts", "../src/phonemodel.ts", "../src/phonelink.ts"]) {
    const code = read(path);
    for (const word of ["crypto.randomUUID", "navigator.clipboard", "innerHTML", "driver_state"]) assert.ok(!code.includes(word), `${path}: ${word}`);
  }
});

const BS = String.fromCharCode(92);

test("the stored view reads back what it wrote, and a broken text gives empty lists", () => {
  const view = { folded: [`d:${BS}work${BS}alpha`], hidden: ["d:/work/beta"], layout: "board" as const, open: ["new", "done"] };
  assert.deepEqual(viewFromText(viewToText(view)), view);
  const none = { folded: [], hidden: [], layout: "cards", open: ["waiting", "in-progress"] };
  for (const text of ["", "{", "null", "7", '"x"', "[]", null, undefined]) assert.deepEqual(viewFromText(text), none, String(text));
  assert.deepEqual(viewFromText('{"folded":"a","hidden":[1,"b","b",""]}'), { ...none, hidden: ["b"] }, "bad values drop out");
  assert.deepEqual(viewFromText('{"folded":[],"hidden":["b"]}'), { ...none, hidden: ["b"] }, "an older stored text: Cards, only Waiting for answer and Working open");
  assert.deepEqual(viewFromText('{"layout":"wall","open":[]}'), { ...none, open: [] }, "an unknown layout is Cards; all columns closed stays closed");
});

test("a toggle adds a root to a list and then takes it out", () => {
  const none = viewFromText(null);
  const once = toggleRoot(none, "folded", `D:${BS}Work${BS}Alpha${BS}`);
  assert.deepEqual(once, { ...none, folded: [`d:${BS}work${BS}alpha`] });
  assert.deepEqual(none, viewFromText(null), "the old view stays");
  assert.deepEqual(toggleRoot(once, "folded", `d:${BS}work${BS}alpha`), none);
  assert.deepEqual(toggleRoot(once, "hidden", ROOT).hidden, [`d:${BS}work${BS}alpha`], "the other list is separate");
});

test("the roots that show keep their order and match by path key", () => {
  const roots = [`D:${BS}work${BS}alpha`, `D:${BS}work${BS}Beta${BS}`, "D:/work/gamma"];
  const view = { folded: [], hidden: [`d:${BS}work${BS}beta`] };
  assert.deepEqual(shownRoots(roots, view), [roots[0], roots[2]]);
  assert.deepEqual(shownRoots(roots, { folded: [], hidden: [] }), roots);
  assert.deepEqual(shownRoots(roots, { folded: [`d:${BS}work${BS}alpha`], hidden: [] }), roots, "a fold hides no project");
});

test("the page reads task_list only for the projects that show, per computer", () => {
  const code = read("../src/phone/main.ts");
  const start = code.indexOf("async function round(link: Link)");
  assert.ok(start > 0, "one round per computer");
  const body = code.slice(start, code.indexOf("\n}\n", start));
  assert.ok(body.includes("for (const root of shownRoots(link.roots, choices, (root) => rootKey(link, root)))"), "the loop runs over the shown roots of that computer");
  assert.ok(!body.includes("of roots)") && !body.includes("of link.roots)"), "no loop over all roots");
  assert.equal(body.split('"task_list"').length - 1, 1, "one task_list call");
});

function ticket(id: string, status: string, fields: Partial<PhoneTicket> = {}): PhoneTicket {
  return { id, title: `Title ${id}`, type: "fix", summary: `Words of ${id}`, status, order: null, task: "", note: "", created: 1, updated: 1, ...fields };
}

const QUESTION = { number: 1, text: "Which one?", options: ["Red", "Blue"] };

test("a column opens and closes, one choice for all projects", () => {
  const first = viewFromText(null);
  const opened = toggleColumn(first, "new");
  assert.deepEqual(opened.open, ["waiting", "in-progress", "new"]);
  assert.deepEqual(first.open, ["waiting", "in-progress"], "the old view stays");
  assert.deepEqual(toggleColumn(opened, "in-progress").open, ["waiting", "new"]);
  assert.deepEqual(viewFromText(viewToText(opened)).open, ["waiting", "in-progress", "new"], "the choice survives a reload");
});

test("the board has the seven columns with their tickets in the board order, only Waiting for answer and Working open at first", () => {
  const tickets = [
    ticket("b1", "backlog", { updated: 3 }),
    ticket("n2", "new", { order: 2 }),
    ticket("n1", "new", { order: 1 }),
    ...Array.from({ length: 12 }, (_, at) => ticket(`d${at}`, "done", { updated: at, note: "done" })),
    ticket("c1", "canceled", { note: "canceled" }),
    ticket("p1", "in-progress"),
  ];
  const [board] = phoneBoards([project({ list: { tasks: [], tickets }, error: "" })], tools, viewFromText(null).open);
  assert.equal(board.name, "alpha");
  assert.deepEqual(board.columns.map((column) => [column.name, column.count, column.open]), [
    ["Backlog", 1, false],
    ["Scheduled", 2, false],
    ["Planning", 0, false],
    ["Waiting for answer", 0, true],
    ["Working", 1, true],
    ["Done", 12, false],
    ["Canceled", 1, false],
  ]);
  assert.deepEqual(board.columns[1].tickets.map((one) => one.ticket.id), ["n1", "n2"], "Scheduled goes by the queue");
  const done = board.columns[5];
  assert.deepEqual([done.tickets.length, done.hidden, done.tickets[0].ticket.id], [10, 2, "d11"], "Done shows its 10 newest");
  const [all] = phoneBoards([project({ list: { tasks: [], tickets }, error: "" })], tools, [], new Set([showAllKey(ROOT, "done")]));
  assert.deepEqual([all.columns[5].tickets.length, all.columns[5].hidden], [12, 0], "Show all shows every ticket");
  assert.equal(board.columns[4].tickets[0].row, null, "a ticket without a task shows no task");
});

test("an In progress ticket shows its task, joined by its task name or its id; what waits comes first", () => {
  const tasks = [
    info("run", { state: "working", about: "Busy" }),
    info("other-name", { ...REPORT("needs-decision", "decision"), questions: [QUESTION], about: "Asks" }),
    info("old", { ...REPORT("done", "nothing"), about: "Old" }),
  ];
  const tickets = [
    ticket("run", "in-progress", { updated: 9 }),
    ticket("ask", "in-progress", { task: "other-name", updated: 1 }),
    ticket("old", "in-progress", { updated: 5 }),
    ticket("none", "in-progress", { updated: 7 }),
  ];
  assert.equal(ticketTask(tickets[1], [{ name: "ask" }, { name: "other-name" }])?.name, "other-name", "the task name wins over the id");
  assert.equal(ticketTask(tickets[0], [{ name: "run" }])?.name, "run");
  assert.equal(ticketTask(tickets[3], [{ name: "run" }]), null);
  const [board] = phoneBoards([project({ list: { tasks, tickets }, error: "" }, [worker("run [work]", "working")])], tools, ["in-progress"]);
  const waiting = board.columns[3];
  const column = board.columns[4];
  assert.deepEqual(waiting.tickets.map((one) => one.ticket.id), ["ask"], "the question stands in Waiting for answer");
  assert.deepEqual(column.tickets.map((one) => one.ticket.id), ["run", "old", "none"], "working, ended, no task");
  assert.deepEqual([waiting.tickets[0].row?.line.action, waiting.tickets[0].row?.answer?.kind], ["Tap to answer.", "questions"]);
  assert.deepEqual([column.tickets[0].row?.line.before, column.tickets[0].row?.answer], ["The work run does the approved plan, ", null]);
  assert.deepEqual(inProgressPlace(null, { updated: 4 }), { rank: 3, time: 4 });
});

test("a ticket whose task is in its plan phase stands in Planning with its task row (ticket ticket-board-update-update-to-columns)", () => {
  const tasks = [info("plan", { state: "planning", plan: FILE, about: "Plan" }), info("work", { state: "working", about: "Busy" })];
  const tickets = [ticket("plan", "in-progress", { updated: 3 }), ticket("work", "in-progress", { updated: 2 }), ticket("n1", "new", { order: 1 })];
  const [board] = phoneBoards([project({ list: { tasks, tickets }, error: "" }, [worker("plan [plan]", "working")])], tools, ["planning", "in-progress"]);
  const planning = board.columns.find((column) => column.status === "planning")!;
  const progress = board.columns.find((column) => column.status === "in-progress")!;
  assert.deepEqual([planning.name, planning.count, planning.open], ["Planning", 1, true]);
  assert.deepEqual(planning.tickets.map((one) => one.ticket.id), ["plan"], "the planning ticket stands in Planning");
  assert.notEqual(planning.tickets[0].row, null, "it shows its task row");
  assert.deepEqual(progress.tickets.map((one) => one.ticket.id), ["work"], "and not in In progress");
  assert.deepEqual(board.columns[1].tickets.map((one) => one.ticket.id), ["n1"], "Scheduled keeps the queue");
});

test("a stale planning state with a working work run stands in In progress, not Planning (ticket when-i-approve-decision-ticket-jumps)", () => {
  const tasks = [info("x", { state: "planning", plan: FILE, about: "Approved" })];
  const tickets = [ticket("x", "in-progress", { updated: 3 })];
  const workers = [worker("x [plan]", "done"), worker("x [work]", "working")];
  const [board] = phoneBoards([project({ list: { tasks, tickets }, error: "" }, workers)], tools, ["planning", "in-progress"]);
  const planning = board.columns.find((column) => column.status === "planning")!;
  const progress = board.columns.find((column) => column.status === "in-progress")!;
  assert.deepEqual(planning.tickets.map((one) => one.ticket.id), [], "not in Planning");
  assert.deepEqual(progress.tickets.map((one) => one.ticket.id), ["x"], "in In progress");
});

test("a ticket whose task waits for a reply stands in Waiting for answer with its task row (ticket add-another-column-between-planning-and)", () => {
  const tasks = [
    info("ask", { ...REPORT("needs-decision", "decision"), questions: [QUESTION], about: "Asks" }),
    info("allow", { ...REPORT("needs-decision", "permission"), about: "Needs a rule" }),
    info("prompt", { state: "working", about: "At a prompt" }),
    info("plan", { state: "planning", plan: FILE, about: "Plan" }),
    info("work", { state: "working", about: "Busy" }),
    info("writing", { state: "planning", plan: FILE, about: "Writes a plan" }),
  ];
  const tickets = ["ask", "allow", "prompt", "plan", "work", "writing"].map((id) => ticket(id, "in-progress"));
  const workers = [worker("prompt [work]", "blocked"), worker("work [work]", "working"), worker("writing [plan]", "working")];
  const [board] = phoneBoards([project({ list: { tasks, tickets }, error: "" }, workers)], tools, viewFromText(null).open);
  const column = (status: string) => board.columns.find((one) => one.status === status)!;
  const waiting = column("waiting");
  assert.deepEqual([waiting.name, waiting.open], ["Waiting for answer", true], "open at first (user decision 5)");
  assert.deepEqual(waiting.tickets.map((one) => one.ticket.id).sort(), ["allow", "ask", "plan", "prompt"], "a question, a permission, a prompt and a plan ready for Approve wait");
  assert.ok(waiting.tickets.every((one) => one.row !== null), "each shows its task row");
  assert.deepEqual(column("planning").tickets.map((one) => one.ticket.id), ["writing"], "Planning holds only a ticket whose plan run works");
  assert.deepEqual(column("in-progress").tickets.map((one) => one.ticket.id), ["work"], "and the running task stands in Working");
  // After the answer the worker runs again: the ticket goes back to Working.
  const [after] = phoneBoards([project({ list: { tasks, tickets }, error: "" }, [...workers, worker("ask [work]", "working", { startedAt: 20 })])], tools, []);
  assert.ok(!after.columns.find((one) => one.status === "waiting")!.tickets.some((one) => one.ticket.id === "ask"), "the answered ticket leaves Waiting for answer");
  assert.ok(after.columns.find((one) => one.status === "in-progress")!.tickets.some((one) => one.ticket.id === "ask"), "and stands in Working");
});

test("the answer block: the open questions, or the confirm of a check result", () => {
  const ask = task({ ...REPORT("needs-decision", "decision"), questions: [QUESTION, { number: 2, text: "Why?", options: [] }] });
  const block = phoneAnswer(ask, tools, new Set())!;
  assert.deepEqual([block.kind, block.questions.length, block.sent, block.mark], ["questions", 2, false, "t:5"]);
  const check = task({ ...REPORT("needs-decision", "decision"), questions: [{ number: 1, text: "Agree?", options: ["Keep", "Change"] }], checkResult: ["- a: yes", ""] });
  const confirm = phoneAnswer(check, tools, new Set())!;
  assert.deepEqual([confirm.kind, confirm.result], ["confirm", ["- a: yes"]]);
  assert.equal(phoneAnswer(task({ ...REPORT("needs-decision", "decision"), questions: [QUESTION] }, [worker("t [work]", "working")]), tools, new Set()), null, "no block while a worker runs");
  assert.equal(phoneAnswer(task({ ...REPORT("needs-decision", "permission") }), tools, new Set()), null, "a permission has nothing to answer");
  assert.equal(phoneAnswer(task(REPORT("done", "nothing")), tools, new Set()), null, "a report that does not wait");
  assert.equal(phoneAnswer(ask, tools, new Set([reportMark(ask)]))?.sent, true, "after a send for the same report");
  const newer = task({ ...REPORT("needs-decision", "decision"), report: { modified: 6 }, questions: [QUESTION] });
  assert.equal(phoneAnswer(newer, tools, new Set([reportMark(ask)]))?.sent, false, "a new report asks again");
  const [card] = phoneCards([project({ list: { tasks: [info("t", { ...REPORT("needs-decision", "decision"), questions: [QUESTION] })], tickets: [] }, error: "" })], tools);
  assert.equal(card.inWork[0].answer?.kind, "questions", "the Cards view has the same block");
});

test("the reply: the chosen options, the words of a confirm, or any words as written", () => {
  const ask = phoneAnswer(task({ ...REPORT("needs-decision", "decision"), questions: [QUESTION, { number: 2, text: "Size?", options: ["S", "L"] }, { number: 3, text: "Why?", options: [] }] }), tools, new Set())!;
  assert.equal(phoneReply(ask, new Map([[1, "Red"], [2, "L"]]), "", tools), "Answer to question 1: Red Answer to question 2: L");
  assert.equal(phoneReply(ask, new Map([[1, "Red"]]), " ", tools), null, "a question without a choice");
  assert.equal(phoneReply(ask, new Map(), "Do it\nyour way ", tools), "Do it your way", "words go as written, on one line");
  const words = phoneAnswer(task({ ...REPORT("needs-decision", "decision"), questions: [{ number: 1, text: "Why?", options: [] }] }), tools, new Set())!;
  assert.equal(phoneReply(words, new Map(), "", tools), null, "no options and no words");
  const confirm = phoneAnswer(task({ ...REPORT("needs-decision", "decision"), questions: [{ number: 1, text: "Agree?", options: ["Keep", "Change"] }], checkResult: ["- a"] }), tools, new Set())!;
  assert.equal(phoneReply(confirm, new Map(), "", tools), "Answer to question 1: Keep");
  assert.equal(phoneReply(confirm, new Map(), "drop a\nadd b", tools), "Answer to question 1: Change: drop a add b");
});

test("the phone sends a reply, an approval and a rejection only with its own calls, and only from a tap", () => {
  const code = read("../src/phone/main.ts");
  for (const call of ["task_reply", "task_approve_queue", "task_approve_cancel", "task_reject"]) assert.ok(code.includes(`call(link, "${call}", { cwd: `), `${call} names the computer and the project`);
  for (const word of ['"task_approve"', "task_decide", "task_checks", "task_work", "task_stop"]) assert.ok(!code.includes(word), word);
});

// Ticket approve-or-reject-a-plan-from-the-phone: the plan block, the approval and its waiting state.
const DECISIONS = [
  { number: 1, title: "Colour", hold: false, options: [{ kind: "default", choice: "Blue", reason: "Recommended: calm." }, { kind: "other", choice: "Red", reason: "Not recommended: loud." }] },
  { number: 2, title: "Size", hold: true, options: [{ kind: "hold", choice: "Large", reason: "" }, { kind: "other", choice: "Small", reason: "" }] },
];
const CHECKS = [
  { name: "unit", command: "cargo test", always: true, recommended: true, reason: "", chosen: null },
  { name: "lint", command: "npx tsc", always: false, recommended: false, reason: "no types change", chosen: null },
];
const READY = { state: "planning", plan: FILE, summary: ["Adds a colour."], tldr: ["The card gets a colour."], decisions: DECISIONS, checks: CHECKS, workChoice: { model: "opus", effort: "high" } };

test("the plan block: the summary, the plain-words lines, the decisions, the default checks and the work advice", () => {
  const ready = task(READY);
  const plan = phonePlan(ready, tools, new Set())!;
  assert.deepEqual([plan.task, plan.mark, plan.state], ["t", "t:plan:5", "ready"]);
  assert.deepEqual([plan.summary, plan.tldr], [["Adds a colour."], ["The card gets a colour."]]);
  assert.deepEqual(plan.decisions.map((one) => one.options.map((option) => option.choice)), [["Blue", "Red"], ["Large", "Small"]]);
  assert.deepEqual(plan.checks.map((check) => [check.name, check.checked]), [["unit", true], ["lint", false]], "the recommended check starts ticked");
  assert.deepEqual(plan.work, { model: "opus", effort: "high" });
  assert.equal(phonePlan(task(READY, [worker("t [plan]", "working")]), tools, new Set()), null, "no block while a worker runs");
  assert.equal(phonePlan(task({ ...READY, plan: null }), tools, new Set()), null, "no block without a plan");
  assert.equal(phonePlan(task({ ...READY, state: "working" }), tools, new Set()), null, "no block out of planning");
  assert.equal(phonePlan(ready, tools, new Set([planMark(ready)]))?.state, "sent", "after a Reject for the same plan");
  assert.equal(phonePlan(task({ ...READY, plan: { modified: 6 } }), tools, new Set([planMark(ready)]))?.state, "ready", "a new plan asks again");
  const old = phonePlan(task({ state: "planning", plan: FILE, summary: [] }), tools, new Set())!;
  assert.deepEqual([old.decisions, old.checks, old.tldr, old.work], [[], [], [], null], "an older host sends no decisions and no checks");
  const [card] = phoneCards([project({ list: { tasks: [info("t", READY)], tickets: [] }, error: "" })], tools);
  assert.equal(card.inWork[0].plan?.decisions.length, 2, "the Cards view has the same block");
});

test("an approval of the phone waits only for its own plan, and shows as queued", () => {
  const queued = task({ ...READY, approved: 5 });
  assert.ok(approvalQueued(queued));
  assert.ok(!approvalQueued(task({ ...READY, approved: 4 })), "a marker of another plan time");
  assert.ok(!approvalQueued(task({ ...READY, approved: null })));
  assert.ok(!approvalQueued(task(READY)), "an older host sends no marker");
  assert.ok(!approvalQueued(task({ ...READY, approved: 5 }, [worker("t [work]", "working")])), "the work run started");
  assert.deepEqual(phoneStatus(queued), { kind: "done", state: "approval-waits" });
  assert.equal(phonePhase(queued), "queued");
  assert.equal(phonePlan(queued, tools, new Set())?.state, "approved");
  const tasks = [info("q", { ...READY, approved: 5, about: "Queued" }), info("r", { ...READY, about: "Ready" })];
  const [card] = phoneCards([project({ list: { tasks, tickets: [] }, error: "" })], tools);
  assert.deepEqual(card.inWork.map((row) => row.name).sort(), ["q", "r"], "a queued approval stays in work");
  assert.equal(card.count.text, groupCount({ waits: 1, working: 0 }).text, "only the ready plan waits for the user");
  const tickets = [ticket("q", "in-progress"), ticket("r", "in-progress")];
  const [board] = phoneBoards([project({ list: { tasks, tickets }, error: "" })], tools, viewFromText(null).open);
  assert.deepEqual(board.columns.find((one) => one.status === "in-progress")!.tickets.map((one) => one.ticket.id), ["q"], "a queued approval stands in Working");
  assert.deepEqual(board.columns.find((one) => one.status === "waiting")!.tickets.map((one) => one.ticket.id), ["r"]);
});

// Ticket the-decisions-window-shows-which-options: the phone says before Approve which answers send the
// plan back to planning, with the same result as the window on the computer.
test("phoneReplan: the decisions whose answer needs planning, the same as in the window", () => {
  const main = read("../src/main.ts");
  const start = main.indexOf("function needsPlanSteps(");
  const code = stripTypeScriptTypes(main.slice(start, main.indexOf("\n}\n", start) + 2));
  const needs = new Function(`${code}\nreturn needsPlanSteps;`)() as (task: unknown, choices: unknown[]) => boolean;
  const options = [
    { kind: "default", choice: "Link them.", reason: "", steps: false },
    { kind: "other", choice: "Copy them", reason: "", steps: false },
    { kind: "other", choice: "Buy them", reason: "", steps: true },
  ];
  const now = { number: 3, title: "Files", hold: false, options };
  const older = { ...now, options: options.map(({ kind, choice, reason }) => ({ kind, choice, reason })) };
  const cases: [string, typeof now | typeof older, string, string, boolean][] = [
    ["the first option", now, "Link them.", "", false],
    ["an option with steps", now, "Buy them", "", false],
    ["an option without steps", now, "Copy them", "", true],
    ["typed words", now, "Buy them", "Copy two of them", true],
    ["the first option typed", now, "Copy them", " Link \n them ", false],
    ["an option with steps typed with a dot", now, "Copy them", "Buy them.", false],
    ["an older host", older, "Copy them", "", false],
    ["typed words on an older host", older, "Copy them", "Copy two", false],
  ];
  for (const [name, decision, pick, words, expected] of cases) {
    const found = phoneReplan({ decisions: [decision] }, new Map([[3, pick]]), new Map([[3, words]]));
    assert.deepEqual(found, expected ? [3] : [], name);
    assert.equal(needs({ info: { state: "planning" } }, [{ decision, answer: words.trim() || pick }]), expected, `${name}: the window`);
  }
  assert.deepEqual(options.map((option) => phoneNeedsSteps(now, option.choice)), [false, true, false], "the marks");
  assert.deepEqual(older.options.map((option) => phoneNeedsSteps(older, option.choice)), [false, false, false], "no mark on an older host");
  assert.deepEqual(phoneReplan({ decisions: [now] }, new Map(), new Map()), [], "no answer yet");
  const two = { decisions: [{ ...now, number: 1 }, now] };
  assert.deepEqual(phoneReplan(two, new Map([[1, "Buy them"], [3, "Copy them"]]), new Map()), [3], "only the decision that causes it");
});

test("the Plan screen of the phone draws the mark and changes the line at each tap and typed word", () => {
  const page = read("../src/phone/main.ts");
  const plan = page.slice(page.indexOf("function planElement("), page.indexOf("\n}\n", page.indexOf("function planElement(")));
  assert.match(plan, /if \(phoneNeedsSteps\(decision, option\.choice\)\) [^\n]*REPLAN_MARK/);
  assert.match(plan, /replanNote\(phoneReplan\(plan, state\.picks, state\.own\)\)/);
  assert.equal(plan.match(/showReplan\(\);/g)?.length, 3, "at the draw, at a tap and at a typed word");
});

test("the approval: a tapped option or own words per decision, and the checked checks in list order", () => {
  const plan = phonePlan(task(READY), tools, new Set())!;
  const checked = new Set(["lint", "unit"]);
  assert.deepEqual(phoneApproval(plan, new Map([[1, "Red"], [2, "Large"]]), new Map(), checked), {
    time: 5,
    decisions: [{ number: 1, answer: "Red", own: false }, { number: 2, answer: "Large", own: false }],
    checks: ["unit", "lint"],
  });
  assert.deepEqual(phoneApproval(plan, new Map([[1, "Red"]]), new Map([[2, " Medium,\nplease "]]), new Set())?.decisions[1], { number: 2, answer: "Medium, please", own: true }, "own words, on one line");
  assert.equal(phoneApproval(plan, new Map([[1, "Red"], [2, "Large"]]), new Map([[1, "Green"]]), new Set())?.decisions[0].answer, "Green", "words win over the tapped option");
  assert.equal(phoneApproval(plan, new Map([[1, "Red"]]), new Map([[2, "  "]]), new Set()), null, "a decision without an answer");
  assert.equal(phoneApproval(plan, new Map([[1, "Red"], [2, "Huge"]]), new Map(), new Set()), null, "an option that the plan does not have");
  assert.deepEqual(phoneApproval({ ...plan, decisions: [] }, new Map(), new Map(), new Set()), { time: 5, decisions: [], checks: [] }, "a plan without decisions");
});

// Ticket approve-on-the-phone-counts-only-for-the.
test("the approval carries the time of the plan that the phone showed", () => {
  const picks = new Map([[1, "Red"], [2, "Large"]]);
  const at = (modified: number) => phonePlan(task({ ...READY, plan: { modified } }), tools, new Set())!;
  assert.equal(phoneApproval(at(5), picks, new Map(), new Set())?.time, 5);
  assert.equal(phoneApproval(at(6), picks, new Map(), new Set())?.time, 6);
  assert.ok(read("../src/phone/main.ts").includes('call(link, "task_approve_queue", { cwd: root, id: plan.task, ...approval,'), "the page sends the whole approval");
  assert.ok(read("../src-tauri/src/host/calls.rs").includes('a.opt::<u64>("time")'), "the host reads it under the same name");
});

test("a changed plan: the phone finds the new plan of the task and says that it is new", () => {
  const rows = (...tasks: PhoneTaskInfo[]) => allRows(phoneCards([project({ list: { tasks, tickets: [] }, error: "" })], tools));
  const fresh = info("t", { ...READY, plan: { modified: 6 } });
  assert.equal(newPlanRow(rows(info("t-1", READY), fresh), "t:plan:5")?.plan?.mark, "t:plan:6");
  assert.equal(newPlanRow(rows(fresh), "t:plan:6"), null, "the plan on the screen is no new plan");
  assert.equal(newPlanRow(rows(info("t-1", READY)), "t:plan:5"), null, "the plan of another task");
  assert.equal(newPlanRow(rows({ ...fresh, approved: 6 }), "t:plan:5"), null, "an approved plan waits no more");
  assert.equal(newPlanRow(rows({ ...fresh, state: "working" }), "t:plan:5"), null, "the task left planning");
  assert.ok(read("../src-tauri/src/core/pipeline.rs").includes(`const PLAN_CHANGED: &str = "${PLAN_CHANGED}";`), "the refusal of the host, word for word");
  assert.match(PLAN_NEW_TEXT, /^The plan is new: .* Nothing started\./);
});

// Ticket the-decisions-window-and-the-card-mark: the phone starts with the answers that stand in the plan.
test("the phone starts with the earlier answers and sends them unchanged", () => {
  const size = { ...DECISIONS[1], number: 3 };
  const decisions = [
    { ...DECISIONS[0], answered: { text: "Red", own: false, option: 1 } },
    { ...DECISIONS[1], answered: { text: "large.", own: true, option: 0 } },
    { ...size, answered: { text: "Medium", own: true, option: null } },
    { ...size, number: 4 },
    { ...size, number: 5, answered: { text: "Huge", own: false, option: null } },
  ];
  const plan = phonePlan(task({ ...READY, decisions }), tools, new Set())!;
  const first = phoneFirstPicks(plan.decisions);
  assert.deepEqual([...first.picks], [[1, "Red"], [2, "Large"], [3, "Large"], [4, "Large"], [5, "Large"]]);
  assert.deepEqual([...first.own], [[3, "Medium"]]);
  assert.deepEqual(phoneApproval(plan, first.picks, first.own, new Set())?.decisions, [
    { number: 1, answer: "Red", own: false },
    { number: 2, answer: "large.", own: true },
    { number: 3, answer: "Medium", own: true },
    { number: 4, answer: "Large", own: false },
    { number: 5, answer: "Large", own: false },
  ]);
  assert.deepEqual(phoneApproval(plan, new Map([...first.picks, [2, "Small"]]), first.own, new Set())?.decisions[1], { number: 2, answer: "Small", own: false }, "a tap on another option");
  // The host takes a choice only in the exact words of an option.
  const dot = [{ ...DECISIONS[0], answered: { text: "Red.", own: false, option: 1 } }];
  assert.deepEqual(phoneApproval({ ...plan, decisions: dot }, phoneFirstPicks(dot).picks, new Map(), new Set())?.decisions, [{ number: 1, answer: "Red", own: false }]);
  // Without earlier answers: the first option of each decision, as before; a decision without options has none.
  assert.deepEqual([...phoneFirstPicks([...DECISIONS, { ...size, options: [] }]).picks], [[1, "Blue"], [2, "Large"]]);
  assert.equal(phoneFirstPicks(DECISIONS).own.size, 0);
});

test("the Plan screen of the phone marks the earlier answers", () => {
  const page = read("../src/phone/main.ts");
  assert.match(page, /phoneFirstPicks\(plan\.decisions\)/);
  const plan = page.slice(page.indexOf("function planElement("), page.indexOf("\n}\n", page.indexOf("function planElement(")));
  for (const name of ["ANSWERED_MARK", "OPEN_MARK", "EARLIER_MARK", "earlierLine(decision)"]) assert.ok(plan.includes(name), name);
});

// Ticket the-phone-page-follows-the-new-mobile: what a row offers, the row of an open screen, the projects of the New ticket screen.
const LINE = { before: "This is the line.", since: null, after: "", action: NOTHING };
function row(fields: Partial<PhoneRow>): PhoneRow {
  return { name: "t", title: "", kind: "waits", line: LINE, about: "", now: "", answer: null, plan: null, lost: null, place: null, ...fields };
}

// Ticket the-phone-shows-the-merge-number-of-each: the numbers of the computer, in the cards and in the board.
test("a task shows its merge number and its mark in Cards and in Board, and a task without a number shows none", () => {
  const tasks = [info("run", { state: "working" }), info("ask", { ...REPORT("needs-decision", "decision"), questions: [QUESTION] }), info("new", { state: "planning" })];
  const list = { tasks, tickets: tasks.map(({ name }) => ticket(name, "in-progress")).concat(ticket("idea", "backlog")) };
  const numbers = phoneNumbers({ run: { number: 1, waits: false, at: 5 }, ask: { number: 2, waits: true, at: 5 } });
  const places = (fields: Partial<PhoneProject>) => {
    const one = { ...project({ list, error: "" }, [worker("run [work]", "working")]), ...fields };
    const [card] = phoneCards([one], tools);
    const [board] = phoneBoards([one], tools, []);
    const cards = Object.fromEntries([...card.inWork, ...card.done].map((row) => [row.name, row.place]));
    const items = board.columns.flatMap((column) => column.tickets);
    assert.equal(items.find((item) => item.ticket.id === "idea")?.row, null, "a ticket without a started task has no row");
    assert.deepEqual(Object.fromEntries(items.flatMap((item) => (item.row ? [[item.row.name, item.row.place]] : []))), cards, "the board shows the same as the cards");
    return cards;
  };
  assert.deepEqual(places({ numbers }), { run: { number: 1, waits: false }, ask: { number: 2, waits: true }, new: null });
  assert.deepEqual(places({}), { run: null, ask: null, new: null }, "an older host gives no numbers");
});

test("the numbers of the host: a broken entry has no number, and any other reply gives none", () => {
  const reply = { a: { number: 3, at: 1 }, b: { number: "3", waits: true }, c: null, d: 4, e: { waits: true, at: 1 }, f: { number: 1, waits: "yes" } };
  assert.deepEqual([...phoneNumbers(reply)], [["a", { number: 3, waits: false }], ["f", { number: 1, waits: false }]]);
  for (const other of [null, undefined, "x", 3, []]) assert.equal(phoneNumbers(other).size, 0, String(other));
});

test("the page reads the numbers per shown project, drops them after a failed read and draws them once per task", () => {
  const code = read("../src/phone/main.ts");
  const start = code.indexOf("async function round(link: Link)");
  const body = code.slice(start, code.indexOf("\n}\n", start));
  assert.equal(body.split('"merge_numbers"').length - 1, 1, "one merge_numbers call");
  assert.ok(body.indexOf('"merge_numbers"') > body.indexOf('"task_list"'), "after the tasks of the project");
  assert.equal(body.split("link.numbers.delete(root)").length - 1, 2, "after a failed read, and for a project that no longer shows");
  const fn = (name: string) => code.slice(code.indexOf(`function ${name}(`), code.indexOf("\n}\n", code.indexOf(`function ${name}(`)));
  for (const name of ["tileElement", "rowElement", "ticketElement"]) assert.ok(fn(name).includes("placeElements(row"), name);
});

test("a row offers Review plan, Cancel approval, Answer or Confirm, and nothing after a send", () => {
  const ready = phonePlan(task(READY), tools, new Set())!;
  assert.deepEqual(rowAction(row({ plan: ready })), { kind: "plan", label: "Review plan" });
  const approved = phonePlan(task({ ...READY, approved: 5 }), tools, new Set())!;
  assert.deepEqual(rowAction(row({ plan: approved })), { kind: "cancel", label: "Cancel approval" });
  const rejected = phonePlan(task(READY), tools, new Set([planMark(task(READY))]))!;
  assert.equal(rowAction(row({ plan: rejected })), null, "the status line alone says it (user decision 1)");
  const ask = task({ ...REPORT("needs-decision", "decision"), questions: [QUESTION] });
  assert.deepEqual(rowAction(row({ answer: phoneAnswer(ask, tools, new Set()) })), { kind: "answer", label: "Answer" });
  assert.equal(rowAction(row({ answer: phoneAnswer(ask, tools, new Set([reportMark(ask)])) })), null);
  const check = task({ ...REPORT("needs-decision", "decision"), questions: [{ number: 1, text: "Agree?", options: ["Keep", "Change"] }], checkResult: ["- a: yes"] });
  assert.deepEqual(rowAction(row({ answer: phoneAnswer(check, tools, new Set()) })), { kind: "answer", label: "Confirm" });
  assert.equal(rowAction(row({})), null, "a plain row offers nothing");
});

test("a tile of In work has the colour of its kind, the status line of the row and the screen that a tap opens", () => {
  const ready = phonePlan(task(READY), tools, new Set())!;
  assert.equal(ready.decisions.length, 2);
  assert.deepEqual(rowTile(row({ plan: ready })), { tone: "wait", line: LINE, opens: { kind: "plan", mark: ready.mark } });
  const approved = phonePlan(task({ ...READY, approved: 5 }), tools, new Set())!;
  assert.deepEqual(rowTile(row({ kind: "done", plan: approved })), { tone: "plain", line: LINE, opens: null });
  const rejected = phonePlan(task(READY), tools, new Set([planMark(task(READY))]))!;
  assert.deepEqual(rowTile(row({ plan: rejected })), { tone: "wait", line: LINE, opens: null });
  const ask = task({ ...REPORT("needs-decision", "decision"), questions: [QUESTION] });
  const question = phoneAnswer(ask, tools, new Set())!;
  assert.deepEqual(rowTile(row({ answer: question })), { tone: "wait", line: LINE, opens: { kind: "answer", mark: question.mark } });
  assert.deepEqual(rowTile(row({ answer: phoneAnswer(ask, tools, new Set([reportMark(ask)])) })), { tone: "wait", line: LINE, opens: null });
  const check = task({ ...REPORT("needs-decision", "decision"), questions: [{ number: 1, text: "Agree?", options: ["Keep", "Change"] }], checkResult: ["- a: yes"] });
  const confirm = phoneAnswer(check, tools, new Set())!;
  assert.deepEqual(rowTile(row({ answer: confirm })), { tone: "wait", line: LINE, opens: { kind: "answer", mark: confirm.mark } });
  assert.deepEqual(rowTile(row({ kind: "working" })), { tone: "work", line: LINE, opens: null });
  assert.deepEqual(rowTile(row({})), { tone: "wait", line: LINE, opens: null });
  assert.deepEqual(rowTile(row({ kind: "failed" })), { tone: "fail", line: LINE, opens: null });
  assert.deepEqual(rowTile(row({ kind: "done" })), { tone: "plain", line: LINE, opens: null });
});

test("the row of an open screen is found by its plan mark or its report mark, over cards and boards", () => {
  const tasks = [info("plan", { ...READY, about: "Plan" }), info("ask", { ...REPORT("needs-decision", "decision"), questions: [QUESTION], about: "Asks" }), info("old", { ...REPORT("done", "nothing"), about: "Old" })];
  const cards = phoneCards([project({ list: { tasks, tickets: [] }, error: "" })], tools);
  const fromCards = allRows(cards);
  assert.deepEqual(fromCards.map((one) => one.name).sort(), ["ask", "old", "plan"], "the rows in work and done");
  assert.equal(screenRow(fromCards, "plan:plan:5")?.about, "Plan", "by the plan mark");
  assert.equal(screenRow(fromCards, "ask:5")?.about, "Asks", "by the report mark");
  assert.equal(screenRow(fromCards, "gone:5"), null, "a mark that no row has");
  const tickets = [ticket("plan", "in-progress"), ticket("ask", "in-progress"), ticket("n1", "new")];
  const boards = phoneBoards([project({ list: { tasks, tickets }, error: "" })], tools, viewFromText(null).open);
  const fromBoards = allRows(boards);
  assert.deepEqual(fromBoards.map((one) => one.name).sort(), ["ask", "plan"], "the row of each In progress ticket, in the open and the closed columns");
  assert.equal(screenRow(fromBoards, "plan:plan:5")?.plan?.state, "ready");
  assert.equal(screenRow(fromBoards, "ask:5")?.answer?.kind, "questions");
  assert.equal(screenRow(allRows([]), "ask:5"), null, "no project");
});

// Ticket a-run-that-stopped-at-a-login-or-limit: a run that stopped at an error of Claude Code.
const LOGIN = "Login reached its time limit · Please run /login";
const PLANNED = worker("t [plan]", "done", { id: "p1", startedAt: 5, result: true });

test("a run that stopped at an error shows its status on the phone, also after its session ended", () => {
  const work = "The work run stopped before it was done. Tap Continue.";
  const cases: [PhoneTask, string][] = [
    [task({ state: "working", plan: FILE }, [PLANNED, worker("t [work]", "stopped", { error: LOGIN })]), work],
    [task({ state: "approved", plan: FILE }, [PLANNED, worker("t [work]", "done", { result: false, finished: null, error: LOGIN })]), work],
    [task({ state: "planning" }, [worker("t [plan]", "stopped", { error: LOGIN })]), "The plan run stopped before it was done. Tap Continue."],
    [task({ state: "planning" }, [worker("t [plan]", "done", { result: false, finished: true })]), "The plan run stopped before it was done. Plan it again on the computer."],
  ];
  for (const [one, text] of cases) {
    assert.deepEqual(phoneStatus(one), { kind: "failed", state: "ended" }, text);
    assert.equal(lineOf(one), text);
    assert.equal(phonePhase(one), "failed", text);
  }
  // Without an error a stopped work run is no lost run; the user's Stop says stopped.
  assert.equal(phoneStatus(task({ state: "working", plan: FILE }, [PLANNED, worker("t [work]", "stopped")])).state, "work-starts");
  assert.equal(phoneStatus(task({ state: "stopped", plan: FILE }, [PLANNED, worker("t [work]", "stopped", { error: LOGIN })])).state, "stopped");
});

test("the row of a run that stopped at an error has the message and Continue, and no button after the send", () => {
  const work = task({ state: "working", plan: FILE }, [PLANNED, worker("t [work]", "stopped", { id: "w1", error: LOGIN })]);
  const lost = phoneLost(work, new Set())!;
  assert.deepEqual(lost, { run: "work", message: LOGIN, mark: "t:continue:w1", sent: false });
  assert.deepEqual(rowAction(row({ lost })), { kind: "continue", label: "Continue" });
  assert.deepEqual(rowTile(row({ kind: "failed", lost })), { tone: "fail", line: LINE, opens: null });
  const sent = phoneLost(work, new Set([lost.mark]))!;
  assert.equal(sent.sent, true);
  assert.equal(rowAction(row({ lost: sent })), null);
  assert.equal(lineOf(work, new Set([lost.mark])), "Your answer waits for the computer. You need to do nothing.");
  // The plan run that stopped at an error, and a work run that ended without a report with the reason of its state file.
  assert.deepEqual(phoneLost(task({ state: "planning" }, [worker("t [plan]", "stopped", { id: "p2", error: LOGIN })]), new Set()), { run: "plan", message: LOGIN, mark: "t:continue:p2", sent: false });
  const ended = task({ state: "working", plan: FILE }, [PLANNED, worker("t [work]", "done", { id: "w2", result: false, finished: true, reason: "login required" })]);
  assert.deepEqual(phoneLost(ended, new Set()), { run: "work", message: "login required", mark: "t:continue:w2", sent: false });
  // A failed plan run has Continue too (ticket a-failed-plan-run-or-work-run-gives-a).
  assert.deepEqual(phoneLost(task({ state: "planning" }, [worker("t [plan]", "failed")]), new Set()), { run: "plan", message: "", mark: "t:continue:id-t [plan]", sent: false });
  // No Continue for a plan run that ended without a plan and without an error (Plan again is on the computer), a stopped task, or a run that works.
  assert.equal(phoneLost(task({ state: "planning" }, [worker("t [plan]", "done", { result: false, finished: true })]), new Set()), null);
  assert.equal(phoneLost(task({ state: "stopped", plan: FILE }, [PLANNED, worker("t [work]", "stopped", { error: LOGIN })]), new Set()), null);
  assert.equal(phoneLost(task({ state: "working", plan: FILE }, [PLANNED, worker("t [work]", "working", { error: LOGIN })]), new Set()), null);
  // The card row carries it.
  const cards = phoneCards([project({ list: { tasks: [info("t", { state: "working", plan: FILE })], tickets: [] }, error: "" }, [{ ...PLANNED, name: "t [plan]" }, worker("t [work]", "stopped", { id: "w1", error: LOGIN })])], tools);
  assert.deepEqual(allRows(cards).find((one) => one.name === "t")?.lost, lost);
});

// Ticket a-failed-plan-run-or-work-run-gives-a: a run that Claude Code marks failed.
test("a failed work run or plan run shows its status and Continue on the phone, with the time the session died", () => {
  const reaped = "2026-11-23T07:49:15.671Z";
  const failed = task({ state: "working", plan: FILE }, [PLANNED, worker("t [work]", "failed", { id: "w3" })]);
  assert.deepEqual(phoneStatus(failed), { kind: "failed", state: "ended" });
  assert.equal(phonePhase(failed), "failed");
  assert.deepEqual(phoneLost(failed, new Set()), { run: "work", message: "", mark: "t:continue:w3", sent: false });
  assert.deepEqual(rowAction(row({ lost: phoneLost(failed, new Set()) })), { kind: "continue", label: "Continue" });
  const said = task({ state: "working", plan: FILE }, [PLANNED, worker("t [work]", "failed", { id: "w4", error: LOGIN })]);
  assert.deepEqual(phoneStatus(said), { kind: "failed", state: "ended" });
  assert.deepEqual(phoneLost(said, new Set()), { run: "work", message: LOGIN, mark: "t:continue:w4", sent: false });
  // The daemon found the session dead: the line says when, in local time.
  const died = phoneLost(task({ state: "working", plan: FILE }, [PLANNED, worker("t [work]", "failed", { id: "w5", reapedAt: reaped })]), new Set())!;
  const at = new Date(Date.parse(reaped));
  const two = (n: number) => String(n).padStart(2, "0");
  const time = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
  assert.deepEqual(died, { run: "work", message: "", died: `The session died while it worked, at ${time}.`, mark: "t:continue:w5", sent: false });
  // An error wins over the time of the death.
  assert.equal(phoneLost(task({ state: "working", plan: FILE }, [PLANNED, worker("t [work]", "failed", { id: "w6", error: LOGIN, reapedAt: reaped })]), new Set())?.died, undefined);
  const plan = task({ state: "planning" }, [worker("t [plan]", "failed", { id: "p3", reapedAt: reaped })]);
  assert.deepEqual(phoneStatus(plan), { kind: "failed", state: "ended" });
  assert.equal(phoneLost(plan, new Set())?.run, "plan");
  // A report or a stopped task: no Continue.
  assert.equal(phoneLost(task({ state: "working", plan: FILE, report: { modified: 20 }, header: { state: "done", needs: "nothing" } }, [PLANNED, worker("t [work]", "failed")]), new Set()), null);
  assert.equal(phoneLost(task({ state: "stopped", plan: FILE }, [PLANNED, worker("t [work]", "failed")]), new Set()), null);
});

// Ticket the-phone-page-says-stopped-connection: the stop shows with and without an older report.
const stopRow = (one: PhoneTask) => {
  const workers = one.workers.map((each) => ({ ...each, name: each.name ?? one.name }));
  return allRows(phoneCards([project({ list: { tasks: [one.info!], tickets: [] }, error: "" }, workers)], tools)).find((each) => each.name === one.name)!;
};
const ASK = { ...REPORT("needs-decision", "decision"), questions: [{ number: 1, text: "Which?", options: ["A", "B"] }] };
const OLDER: Partial<PhoneTaskInfo>[] = [{}, ASK, { ...REPORT("waiting", "merge"), waitsFor: ["a"], branch: BRANCH }, { ...DONE, branch: BRANCH }];

test("a connection error shows on the phone with Continue, also with an older report", () => {
  for (const fields of OLDER) {
    const one = task({ state: "working", ...fields }, [LOST]);
    const what = JSON.stringify(fields);
    assert.equal(lineOf(one), LOST_LINE, what);
    assert.deepEqual(phoneStatus(one), { kind: "failed", state: "ended" }, what);
    assert.equal(phonePhase(one), "failed", what);
    const row = stopRow(one);
    assert.equal(row.answer, null, what);
    assert.deepEqual(rowAction(row), { kind: "continue", label: "Continue" }, what);
  }
  // A report of this run is newer than its start: it shows, without Continue.
  const newer = task({ state: "working", report: { modified: 20 }, header: { state: "done", needs: "nothing" } }, [LOST]);
  assert.equal(lineOf(newer), "The work is done since T20. You need to do nothing.");
  assert.equal(phoneLost(newer, new Set()), null);
});

test("a login error and a usage limit keep their texts on the phone, also with an older report", () => {
  const cases: [Partial<PhoneWorker>, string][] = [
    [{ error: LOGIN }, "The work run stopped before it was done. Tap Continue."],
    [{ error: "Limit", errorKind: "rate_limit" }, "The usage limit of Claude stopped the work run. Tap Continue when the limit is over."],
  ];
  for (const [stop, text] of cases) {
    for (const fields of OLDER) {
      const one = task({ state: "working", ...fields }, [RUN("done", stop)]);
      assert.equal(lineOf(one), text, JSON.stringify(fields));
      assert.deepEqual(rowAction(stopRow(one)), { kind: "continue", label: "Continue" }, text);
    }
  }
  // A plan run keeps its text at a connection error.
  assert.equal(lineOf(task({ state: "planning" }, [worker("t [plan]", "done", { error: OFFLINE })])), "The plan run stopped before it was done. Tap Continue.");
});

test("the phone page passes the rule of the connection errors", () => {
  assert.match(read("../src/phone/main.ts"), /const tools: PhoneTools = \{(?:(?!\n\};)[^])*\bisConnectionError,/);
});

test("the phone page and the desktop window show the message and send Continue", () => {
  const page = read("../src/phone/main.ts");
  const block = page.slice(page.indexOf("function continueElements("), page.indexOf("function rowElement("));
  assert.match(block, /Claude Code says: \$\{lost\.message\}/);
  assert.match(block, /call\(link, "task_reply", \{ cwd: root, id: task, text: "Continue" \}\)/);
  assert.match(block, /link\.sent\.add\(lost\.mark\)/);
  assert.ok(page.slice(page.indexOf("function rowElement("), page.indexOf("function part(")).split("continueElements(").length === 3, "the row and the tile show it");
  const main = read("../src/main.ts");
  const status = main.slice(main.indexOf("function taskStatus("), main.indexOf("function taskAttentionWait("));
  assert.ok(status.includes("PLAN_ERROR_TEXT") && status.includes("WORK_ERROR_TEXT"));
  const overview = read("../src/overview.ts");
  assert.ok(overview.includes('WORK_ERROR_TEXT = "failed · the work run stopped at an error"'));
  assert.ok(overview.includes('PLAN_ERROR_TEXT = "failed · the plan run stopped at an error"'));
  // The plan run that stopped at an error has Continue beside Plan again (user decision 1).
  const replan = main.slice(main.indexOf("function replanRow("), main.indexOf("function workLostOf("));
  assert.match(replan, /continueParts\(task, "plan"\)/);
  assert.ok(replan.includes('"Plan again"'));
  // A failed plan run has Continue too (ticket a-failed-plan-run-or-work-run-gives-a, user decision 1).
  assert.match(replan, /state === "failed"/);
  // The phone shows the time the session died without the prefix of a message (user decision 3).
  assert.match(block, /lost\.died/);
});

test("the New ticket screen picks the project of the last ticket when it shows, else the first one", () => {
  const roots = [`D:${BS}work${BS}alpha`, "D:/work/beta"];
  assert.deepEqual(ticketProjects(roots, "d:/work/beta/"), { roots, picked: "D:/work/beta" }, "the last root, matched by path key");
  assert.deepEqual(ticketProjects(roots, "D:/work/gone"), { roots, picked: roots[0] }, "a hidden or closed last root: the first one");
  assert.deepEqual(ticketProjects(roots, null), { roots, picked: roots[0] });
  assert.deepEqual(ticketProjects([], "D:/work/beta"), { roots: [], picked: null }, "no project shows");
});

test("the New ticket button of the phone home is filled accent blue with a plus sign", () => {
  const css = read("../src/phone/phone.css");
  const rule = (selector: string) => css.split("\n\n").find((block) => block.startsWith(`${selector} {`)) ?? "";
  const home = rule(".home-bar > .primary");
  assert.match(home, /background: var\(--accent\)/);
  assert.match(home, /color: var\(--bg\)/);
  assert.match(home, /min-height: 52px/);
  const shared = css.slice(css.indexOf(".screen-bar > .primary,"), css.indexOf("}", css.indexOf(".screen-bar > .primary,")));
  assert.doesNotMatch(shared, /background:/, "the shared rule of the screen bar keeps its look");
  assert.match(read("../src/phone/main.ts"), /element\("span", "plus", "\+"\)/, "the button has a plus sign");
});

test("the Terminal view: the bytes of each key button, of a paste and the name of the terminal", () => {
  const keys = PHONE_KEYS.map((name) => [name, keyBytes(name, false), keyBytes(name, true)]);
  assert.deepEqual(keys, [
    ["Enter", "\r", "\r"],
    ["Esc", "\x1b", "\x1b"],
    ["Tab", "\t", "\t"],
    ["Up", "\x1b[A", "\x1bOA"],
    ["Down", "\x1b[B", "\x1bOB"],
    ["Left", "\x1b[D", "\x1bOD"],
    ["Right", "\x1b[C", "\x1bOC"],
    ["Ctrl+C", "\x03", "\x03"],
  ]);
  assert.equal(pasteBytes("one\ntwo\r\nthree", false), "one\rtwo\rthree", "line ends as the Enter key");
  assert.equal(pasteBytes("fix it", true), "\x1b[200~fix it\x1b[201~", "wrapped when the program asks for it");
  assert.equal(pasteBytes("", false), "");
  assert.equal(terminalLabel("D:\\Work\\Alpha\\"), "project-terminal:d:\\work\\alpha", "the label of the window: no slash at the end, lower case");
});

// Ticket the-phone-page-shows-the-projects-of: one page, the projects of more than one computer.
const OTHER = "cd".repeat(32);
const B = "100.64.0.2:7470";

test("the hosts of the page come from the address, a stored key or a pasted link", () => {
  const b = { id: B, address: B, key: OTHER, name: "" };
  assert.equal(keyAddress(KEY, []), `/?key=${KEY}`, "no other computer: the old address");
  assert.equal(keyAddress(null), "/");
  const address = keyAddress(KEY, [b]);
  const cut = address.indexOf("#");
  const search = address.slice(1, cut);
  const hash = address.slice(cut);
  assert.equal(keyFromAddress(search, hash), KEY, "the key of the computer of the page stays in the query");
  assert.equal(search, `?key=${KEY}`);
  assert.ok(!search.includes("hosts"), "the query holds no other key");
  assert.ok(hash.startsWith("#hosts="), "the other computers sit after #");
  assert.deepEqual(hostsFromAddress("", hash), [b], "the address gives the added computer back");
  assert.deepEqual(hostsFromAddress(`?key=${KEY}`), [], "an old address has no added computer");
  assert.deepEqual(hostsFromAddress(`?key=${KEY}&hosts=${encodeURIComponent(`${B}|${OTHER}`)}`, ""), [b], "an older icon holds them in the query");
  const C = "100.64.0.3:7470";
  assert.deepEqual(hostsFromAddress(`?hosts=${encodeURIComponent(`${B}|${OTHER}`)}`, `#hosts=${encodeURIComponent(`${C}|${OTHER}`)}`).map((host) => host.id), [C], "the part after # wins");
  assert.deepEqual(hostsFromAddress(`?hosts=${encodeURIComponent(`bad|${OTHER},${B}|short,${B.toUpperCase()}|${OTHER},${B}|${KEY}`)}`), [{ ...b, address: B.toUpperCase() }], "bad items drop out, each computer once");
  // The pasted link of the Phone tab, the address of an icon, a bare key (user decision 4).
  assert.deepEqual(hostFromText(` http://${B}/#key=${OTHER}\n`, HERE), b);
  assert.deepEqual(hostFromText(`http://${B}/?key=${OTHER}`, HERE), b);
  assert.deepEqual(hostFromText(OTHER, HERE), { id: HERE, address: HERE, key: OTHER, name: "" }, "a bare key is a key of the computer of the page");
  assert.equal(hostFromText(`http://${B}/`, HERE), null, "a link without a key");
  assert.equal(hostFromText("not a link", HERE), null);
  // The storage reads back what it wrote; a broken text gives none.
  const named = { ...b, name: "ComputerB" };
  assert.deepEqual(hostsFromText(hostsToText([named, b])), [named]);
  for (const text of ["", "{", "null", "{}", '[{"address":"x"}]', null]) assert.deepEqual(hostsFromText(text), [], String(text));
  // The start: the key of the address, else the stored key, else the key of an older page.
  const here = { id: HERE, address: HERE, key: OTHER, name: "PC" };
  assert.deepEqual(startHosts(HERE, KEY, [], [here], null), { key: KEY, others: [] }, "a new scan wins");
  assert.deepEqual(startHosts(HERE, null, [], [here], KEY), { key: OTHER, others: [] }, "the stored key");
  assert.deepEqual(startHosts(HERE, null, [], [], KEY), { key: KEY, others: [] }, "the key of an older page");
  assert.deepEqual(startHosts(HERE, null, [], [], null), { key: null, others: [] });
  const newer = { ...b, key: KEY };
  assert.deepEqual(startHosts(HERE, KEY, [b], [{ ...named, key: KEY }], null).others, [{ ...named, key: KEY }], "the stored key wins over the address for an added computer");
  assert.deepEqual(startHosts(HERE, KEY, [b], [here], null).others, [], "a computer removed after the icon was made stays removed");
  assert.deepEqual(startHosts(HERE, KEY, [b], [], null).others, [], "an empty storage is stored: nothing comes back");
  assert.deepEqual(startHosts(HERE, KEY, [b], null, null).others, [b], "nothing stored yet: the computers of the address");
  assert.deepEqual(startHosts(HERE, KEY, [], [{ ...here, key: OTHER }], null).key, KEY, "the key of the address still wins for the first computer");
  assert.deepEqual(startHosts(HERE, KEY, [], [named], null).others, [named], "an icon keeps the stored computers");
  assert.ok(addedKeyText("ComputerB").includes("ComputerB") && addedKeyText("ComputerB").includes("Add computer"));
});

test("a project is named with its computer when the page has several", () => {
  assert.equal(phoneLabel("E:\\gamedev\\git-repos\\Starminer", "ComputerB", true), "Starminer · ComputerB");
  assert.equal(phoneLabel("E:\\gamedev\\git-repos\\Starminer", "ComputerB", false), "Starminer", "one computer: the folder name alone");
  assert.equal(phoneLabel(ROOT, "", true), "alpha", "no name: the folder name");
  const cards = phoneCards([project({ list: null, error: "" }, [], HERE, ROOT, "PC"), project({ list: null, error: "" }, [], B, "E:\\Starminer", "ComputerB")], tools, new Set(), true);
  assert.deepEqual(cards.map((card) => [card.name, card.label]), [["alpha", "alpha · PC"], ["Starminer", "Starminer · ComputerB"]]);
  const [alone] = phoneCards([project({ list: null, error: "" }, [], HERE, ROOT, "PC")], tools);
  assert.equal(alone.label, "alpha");
  const [board] = phoneBoards([project({ list: null, error: "" }, [], B, "E:\\Starminer", "ComputerB")], tools, [], new Set(), new Set(), true);
  assert.equal(board.label, "Starminer · ComputerB");
});

test("the choices of the phone are keyed by computer and folder", () => {
  assert.equal(phoneProjectKey(HERE, `${ROOT}${BS}`, HERE), `d:${BS}work${BS}alpha`, "the computer of the page keeps the old key");
  assert.equal(phoneProjectKey(B, ROOT, HERE), `${B}|d:${BS}work${BS}alpha`);
  assert.equal(keyHost(`${B}|d:/x`, HERE), B);
  assert.equal(keyHost("d:/x", HERE), HERE, "a key without a computer belongs to the computer of the page");
  assert.equal(normalKey(`${B.toUpperCase()}|D:/X/`), `${B}|d:/x`);
  const onB = phoneProjectKey(B, ROOT, HERE);
  const hidden = toggleRoot(viewFromText(null), "hidden", onB);
  assert.deepEqual(hidden.hidden, [onB]);
  assert.ok(inChoice(hidden, "hidden", onB) && !inChoice(hidden, "hidden", ROOT), "the same folder on another computer is another project");
  const refs = [{ host: HERE, root: ROOT }, { host: B, root: ROOT }];
  const key = (ref: { host: string; root: string }) => phoneProjectKey(ref.host, ref.root, HERE);
  assert.deepEqual(shownRoots(refs, hidden, key), [refs[0]]);
  assert.deepEqual(shownRoots(refs, toggleRoot(viewFromText(null), "hidden", `D:${BS}Work${BS}Alpha`), key), [refs[1]], "an old stored folder hides only the project of the computer of the page");
  assert.deepEqual(viewFromText(viewToText(hidden)).hidden, [onB], "the choice survives a reload");
  assert.deepEqual(toggleRoot(hidden, "hidden", onB.toUpperCase()).hidden, [], "a second toggle takes it out");
  assert.notEqual(showAllKey(onB, "done"), showAllKey(ROOT, "done"));
  assert.deepEqual(ticketProjects(refs, onB, key).picked, refs[1], "the New ticket screen keeps the computer of the last ticket");
  assert.deepEqual(ticketProjects(refs, ROOT, key).picked, refs[0]);
});

test("the cards and the boards keep the computer of each project", () => {
  // Two computers, the same folder: each card takes only the workers of its own computer.
  const tasks = [info("run", { state: "working", about: "Busy" })];
  const here = project({ list: { tasks, tickets: [ticket("run", "in-progress")] }, error: "" }, [worker("run [work]", "working")], HERE, ROOT, "PC");
  const other = project({ list: { tasks, tickets: [ticket("run", "in-progress")] }, error: "" }, [], B, ROOT, "ComputerB");
  const cards = phoneCards([here, other], tools, new Set(), true);
  assert.deepEqual(cards.map((card) => [card.host, card.key, card.label]), [[HERE, pathKey(ROOT), "alpha · PC"], [B, `${B}|${pathKey(ROOT)}`, "alpha · ComputerB"]]);
  assert.deepEqual(cards.map((card) => card.count.text), ["1 working", "idle"], "the worker of this PC does not count on ComputerB");
  const boards = phoneBoards([here, other], tools, ["in-progress"], new Set(), new Set(), true);
  assert.deepEqual(boards.map((board) => [board.host, board.key, board.label]), [[HERE, pathKey(ROOT), "alpha · PC"], [B, other.key, "alpha · ComputerB"]]);
  assert.equal(boards[0].columns[4].tickets[0].row?.line.before, "The work run does the approved plan, ");
  assert.notEqual(boards[1].columns[4].tickets[0].row?.line.before, "The work run does the approved plan, ", "no worker of this PC on ComputerB");
  // The page: one record per computer, the calls go to the computer of the project.
  const page = read("../src/phone/main.ts");
  assert.ok(page.includes("function call<T>(link: Link, command: string"), "a call names its computer");
  assert.ok(page.includes("new WebSocket(`ws://${link.address}/`)"), "one socket per computer");
  assert.ok(page.includes("localStorage.setItem(HOSTS_STORE, hostsToText("), "the computers stay in the storage");
  assert.ok(page.includes('history.replaceState(null, "", keyAddress('), "and in the address");
  assert.ok(page.includes("hostsFromAddress(location.search, location.hash)"), "the start reads the part after #");
  assert.ok(!page.includes("ws://${location.host}"), "no socket only to the computer of the page");
});

// Ticket after-main-changed-a-script-checks-a: the phone names the check that a merge runs again.
test("a merge that checks again names the command on the phone, only on the task that merges", () => {
  const branch = { exists: true, merge: "", base: "main" };
  const mergeCheck = { command: "npm run net-test", started: new Date(10).toISOString() };
  const lines = (list: Partial<PhoneProject["list"]>) => {
    const tasks = [info("t", { ...REPORT("done", "nothing"), branch }), info("u", { ...REPORT("done", "nothing"), branch })];
    const rows = allRows(phoneCards([project({ list: { tasks, tickets: [], merging: "t", ...list }, error: "" })], tools));
    return ["t", "u"].map((name) => nowText(rows.find((row) => row.name === name)!.line, NOW));
  };
  const [merging, other] = lines({ mergeCheck });
  assert.equal(merging, "Dispatch checks this task again on the new main: “npm run net-test”, 35 min so far. You need to do nothing.");
  assert.doesNotMatch(other, /checks this task again/);
  assert.equal(lines({ mergeCheck: null })[0], "The work goes into main now. You need to do nothing.");
  assert.equal(lines({})[0], "The work goes into main now. You need to do nothing.", "an older host");
});

// Ticket dispatch-starts-the-groups-and-the-cards: the tasks that merge together with one test run.
test("each task of a running group says which tasks merge together with it; an older host names one task", () => {
  const done = { ...DONE, branch: BRANCH };
  const tasks = [info("a", done), info("b", done), info("c", done), info("d", done)];
  const tickets = [ticket("a", "in-progress", { title: "Add the shop" }), ticket("b", "in-progress", { title: "Fix the map" })];
  const lines = (more: object) => {
    const rows = allRows(phoneCards([project({ list: { tasks, tickets, merging: "a", ...more }, error: "" })], tools));
    return Object.fromEntries(rows.map((row) => [row.name, nowText(row.line, NOW)]));
  };
  const merges = "The work goes into main now.";
  const waits = "The work is done since T5. Merge it on the computer.";
  assert.deepEqual(lines({ mergeGroup: ["a", "b", "c"] }), {
    a: `${merges} Merges together with: Fix the map, c. You need to do nothing.`,
    b: `${merges} Merges together with: Add the shop, c. You need to do nothing.`,
    c: `${merges} Merges together with: Add the shop, Fix the map. You need to do nothing.`,
    d: waits,
  });
  for (const older of [{}, { mergeGroup: [] }]) assert.deepEqual(lines(older), { a: `${merges} You need to do nothing.`, b: waits, c: waits, d: waits });
});
