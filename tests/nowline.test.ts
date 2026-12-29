// Tests of the status line at the top of a task card (src/nowline.ts, ticket
// one-clear-status-line-at-the-top-of-the): one case per state with the whole text, and the places
// of the page that show it. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { afterTime, guardedNames, guardTitle, NOTHING, type NowFacts, nowLine, nowText, type NowState, phoneLine, waitsFor } from "../src/nowline.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const MAIN = read("../src/main.ts");
const CSS = read("../src/styles.css");
const HTML = read("../index.html");

const NOW = Date.parse("2026-12-22T10:00:00Z");
const MIN = 60_000;
const since = NOW - 35 * MIN;
const at = "22 Dec, 09:25";

const CASES: [NowFacts, string][] = [
  [{ state: "plan-starts" }, "The plan run starts now. You need to do nothing."],
  [{ state: "run", run: "plan", since }, "The plan run writes the plan, 35 min so far. You need to do nothing."],
  [{ state: "run", run: "plan", since, update: true }, "The plan run adds the steps for your choice, 35 min so far. You need to do nothing."],
  [{ state: "run", run: "work", since }, "The work run does the approved plan, 35 min so far. You need to do nothing."],
  [{ state: "run", run: "work", since: null }, "The work run does the approved plan. You need to do nothing."],
  [{ state: "run", run: null, since }, "The worker works, 35 min so far. You need to do nothing."],
  [{ state: "plan-ready", at, approve: "Approve", hold: false }, "The plan is ready since 22 Dec, 09:25. Read it, then click Approve or Reject."],
  [{ state: "plan-ready", at, approve: "Approve all", hold: false }, "The plan is ready since 22 Dec, 09:25. Read it, then click Approve all or Reject."],
  [{ state: "plan-ready", at, approve: "Approve all", hold: true }, "The plan is ready since 22 Dec, 09:25. Click Decisions and choose."],
  [
    { state: "plan-night", at, approve: "Approve", hold: false, starts: true, text: "night mode approves it after the merge of Blue buttons" },
    "The plan is ready since 22 Dec, 09:25, and night mode approves it after the merge of Blue buttons. You need to do nothing.",
  ],
  [
    { state: "plan-night", at, approve: "Approve all", hold: true, starts: false, text: "a HOLD decision" },
    "The plan is ready since 22 Dec, 09:25, but night mode leaves it to you: a decision that only you can take. Click Decisions and choose.",
  ],
  [
    { state: "plan-night", at, approve: "Approve", hold: false, starts: false, text: "changed files of this task" },
    "The plan is ready since 22 Dec, 09:25, but night mode leaves it to you: changed files of this task. Read it, then click Approve or Reject.",
  ],
  [{ state: "approval-waits", at, waits: "the work run of Blue buttons", files: false, step: null }, "The plan is approved and waits for the work run of Blue buttons, since 22 Dec, 09:25. You need to do nothing."],
  [{ state: "approval-waits", at: "", waits: null, files: false, step: null }, "The plan is approved, and the work run starts soon. You need to do nothing."],
  [{ state: "approval-waits", at, waits: "2 changed files of this task", files: true, step: null }, "The plan is approved and waits for 2 changed files of this task, since 22 Dec, 09:25. Commit or undo these files, then it starts."],
  [{ state: "approval-waits", at, waits: "1 changed file of this task", files: true, step: 2 }, "The plan is approved and waits for 1 changed file of this task, since 22 Dec, 09:25. Do the step of decision 2 yourself."],
  [{ state: "work-starts" }, "The plan is approved, and the work run starts now. You need to do nothing."],
  [{ state: "quiet", name: "Full network test", since }, "“Full network test” is running, 35 min so far. You need to do nothing."],
  [{ state: "quiet", name: "", since }, "A long command is running, 35 min so far. You need to do nothing."],
  // Ticket the-task-card-shows-when-a-long-test-can: the time of the last run of the same command.
  [{ state: "quiet", name: "Full network test", since, last: 58.4 * MIN }, "“Full network test” is running, 35 min so far, last time 58 min. You need to do nothing."],
  [{ state: "quiet", name: "Full network test", since, last: null }, "“Full network test” is running, 35 min so far. End time not known. You need to do nothing."],
  [
    { state: "quiet", name: "Full network test", since: NOW - 65 * MIN, last: 58.4 * MIN },
    "“Full network test” is running, 1 h 5 min so far, longer than the last time (58 min). You need to do nothing.",
  ],
  [{ state: "stuck", name: "Full network test", since }, "“Full network test” has done nothing for 35 min. Click Stop the command or Stop the task."],
  [{ state: "stuck", name: "", since }, "A long command has done nothing for 35 min. Click Stop the command or Stop the task."],
  // Ticket the-card-of-a-stuck-task-shows-a-short: without a description the name is the command.
  [{ state: "quiet", name: "npm test", bare: true, since }, "A long command (npm test) is running, 35 min so far. You need to do nothing."],
  [{ state: "stuck", name: "npm test", bare: true, since }, "A long command (npm test) has done nothing for 35 min. Click Stop the command or Stop the task."],
  [{ state: "prompt", run: "work" }, "The work run waits for your permission. Open the run and answer it."],
  [{ state: "prompt", run: "plan" }, "The plan run waits for your permission. Open the run and answer it."],
  [{ state: "question", at, count: 1 }, "The worker has a question for you since 22 Dec, 09:25. Answer below."],
  [{ state: "question", at, count: 3 }, "The worker has 3 questions for you since 22 Dec, 09:25. Answer below."],
  [{ state: "check-result", at }, "A check result waits for you since 22 Dec, 09:25. Click Confirm, or write what to change."],
  [{ state: "permission", at }, "The worker may not do a step, since 22 Dec, 09:25. Change the rule, then click Continue."],
  [{ state: "no-question", at }, "The worker waits but asks no question, since 22 Dec, 09:25. Read the report, then click Continue or Stop."],
  [{ state: "repeated", at }, "The worker asks again what you answered, since 22 Dec, 09:25. Click Continue, Send the answer again or Stop."],
  [{ state: "reply-waits", at, reply: "answer", waits: "the work run of Blue buttons" }, "Your answer waits for the work run of Blue buttons, since 22 Dec, 09:25. You need to do nothing."],
  [{ state: "reply-waits", at, reply: "answer", waits: null }, "Your answer goes to the worker soon. You need to do nothing."],
  [{ state: "reply-waits", at, reply: "merged", waits: "a free work folder" }, "The other tasks are merged, and this task waits for a free work folder, since 22 Dec, 09:25. You need to do nothing."],
  [{ state: "reply-waits", at, reply: "merged", waits: null }, "The other tasks are merged, and this task goes on soon. You need to do nothing."],
  [{ state: "reply-waits", at, reply: "error", waits: "the merge of Blue buttons" }, "The connection to Claude failed, and this task waits for the merge of Blue buttons, since 22 Dec, 09:25. You need to do nothing."],
  [{ state: "reply-waits", at, reply: "error", waits: null }, "The connection to Claude failed, and this task goes on soon. You need to do nothing."],
  // Ticket fully-autonomous-starts-a-stopped-run: Dispatch starts the run again by itself.
  [{ state: "reply-waits", at, reply: "stopped", waits: "a free work folder" }, "The run stopped, and this task waits for a free work folder, since 22 Dec, 09:25. You need to do nothing."],
  [{ state: "reply-waits", at, reply: "stopped", waits: null }, "The run stopped, and this task goes on soon. You need to do nothing."],
  [{ state: "goes-on", run: "work", stop: "work", next: "14:03", tries: "try 1 of 3" }, "The work run stopped, and Dispatch starts it again at 14:03 (try 1 of 3). You need to do nothing."],
  [{ state: "goes-on", run: "plan", stop: "replan", next: "", tries: "try 3 of 3" }, "The plan run stopped, and Dispatch starts it again soon (try 3 of 3). You need to do nothing."],
  [{ state: "goes-on", run: "work", stop: "idle", next: "", tries: "" }, "The work run stopped, and Dispatch starts it again soon. You need to do nothing."],
  [{ state: "goes-on", run: "work", stop: "limit", next: "30 Dec, 09:02", tries: "try 1 of 3" }, "The usage limit of Claude stopped the work run, and Dispatch goes on at 30 Dec, 09:02 (try 1 of 3). You need to do nothing."],
  [{ state: "goes-on", run: "work", stop: "stuck", next: "", tries: "try 1 of 3" }, "A command of the work run hangs, and Dispatch ends it soon (try 1 of 3). You need to do nothing."],
  [{ state: "goes-on", run: "work", stop: "start", next: "14:03", tries: "try 2 of 3" }, "The work run did not start, and Dispatch starts it again at 14:03 (try 2 of 3). You need to do nothing."],
  [{ state: "reply-waits", at, reply: "regate", waits: "a free work folder" }, "The new check after a merge waits for a free work folder, since 22 Dec, 09:25. You need to do nothing."],
  [{ state: "reply-waits", at, reply: "regate", waits: null }, "The new check after a merge starts soon. You need to do nothing."],
  [{ state: "reply-sending" }, "Your answer goes to the worker now. You need to do nothing."],
  [{ state: "answered" }, "The worker has your answer. You need to do nothing."],
  [{ state: "merge-wait", at, titles: ["Blue buttons"], wait: "waits" }, "This task waits for the merge of Blue buttons, since 22 Dec, 09:25. You need to do nothing."],
  [{ state: "merge-wait", at, titles: ["Blue buttons", "Red dots"], wait: "waits" }, "This task waits for the merge of Blue buttons and Red dots, since 22 Dec, 09:25. You need to do nothing."],
  [{ state: "merge-wait", at, titles: ["Blue buttons"], wait: "ready" }, "The other tasks are merged, and this task goes on soon. You need to do nothing."],
  [{ state: "merge-wait", at, titles: ["Blue buttons"], wait: "problem" }, "This task waits for Blue buttons, which cannot finish. Click Go on now, or stop this task."],
  [{ state: "merge-wait", at, titles: [], wait: "problem" }, "This task waits for a task that cannot finish. Click Go on now, or stop this task."],
  [{ state: "limit", run: "work" }, "The usage limit of Claude stopped the work run. Click Continue when the limit is over."],
  [{ state: "limit", run: "plan" }, "The usage limit of Claude stopped the plan run. Click Continue when the limit is over."],
  [{ state: "ended", run: "work", button: "Continue" }, "The work run stopped before it was done. Click Continue."],
  [{ state: "ended", run: "plan", button: "Plan again" }, "The plan run stopped before it was done. Click Plan again."],
  [{ state: "connection", at, next: "10:03" }, "The connection to Claude failed, and Dispatch sends Continue at 10:03. You need to do nothing."],
  [{ state: "connection", at, next: "" }, "The connection to Claude failed, and Dispatch sends Continue soon. You need to do nothing."],
  // Ticket an-answer-stays-given-when-its-run-loses: the user answered before the connection error.
  [{ state: "connection", at, next: "10:03", kept: true }, "Your answer is kept; the work goes on after the connection error, at 10:03. You need to do nothing."],
  [{ state: "connection", at, next: "", kept: true }, "Your answer is kept; the work goes on after the connection error. You need to do nothing."],
  [{ state: "connection", at, next: null, kept: true }, "Your answer is kept, but the connection to Claude stopped the work run, 22 Dec, 09:25. Click Continue."],
  [{ state: "connection", at, next: "10:03", kept: false }, "The connection to Claude failed, and Dispatch sends Continue at 10:03. You need to do nothing."],
  [{ state: "reply-waits", at, reply: "error", waits: "the merge of Blue buttons", kept: true }, "Your answer is kept; after the connection error this task waits for the merge of Blue buttons, since 22 Dec, 09:25. You need to do nothing."],
  [{ state: "reply-waits", at, reply: "error", waits: null, kept: true }, "Your answer is kept; the work goes on after the connection error. You need to do nothing."],
  [{ state: "connection", at, next: null }, "The connection to Claude stopped the work run, 22 Dec, 09:25. Click Continue."],
  [{ state: "merge", at, base: "main", step: "click" }, "The work is done since 22 Dec, 09:25. Click Merge into main."],
  [{ state: "merge", at, base: "main", step: "auto" }, "The work is done since 22 Dec, 09:25, and Dispatch merges it by itself. You need to do nothing."],
  // Ticket a-task-that-repeats-its-gate-holds-the: another task checks again after a merge and merges first.
  [{ state: "merge", at, base: "main", step: "auto", hold: { title: "Blue buttons", until: "20:05" } }, "The work is done since 22 Dec, 09:25, and waits for the merge of Blue buttons, until 20:05 at the latest. You need to do nothing."],
  [{ state: "merge", at, base: "main", step: "failed" }, "The merge did not go through. Read the reason below, then click Merge again."],
  [{ state: "merge", at, base: "main", step: "blocked" }, "The work is done since 22 Dec, 09:25, but the merge cannot start yet. Read the reason below."],
  [{ state: "merge-runs", base: "main", since }, "The work goes into main now, 35 min so far. You need to do nothing."],
  [{ state: "merge-runs", base: "main", since: null }, "The work goes into main now. You need to do nothing."],
  // Ticket after-main-changed-a-script-checks-a: the time counts from the start of the command.
  [{ state: "merge-runs", base: "main", since: 0, check: { command: "npm run net-test", since } }, "Dispatch checks this task again on the new main: “npm run net-test”, 35 min so far. You need to do nothing."],
  [{ state: "merge-runs", base: "main", since, check: { command: "x".repeat(200), since: null } }, `Dispatch checks this task again on the new main: “${"x".repeat(79)}…”. You need to do nothing.`],
  [{ state: "merge-runs", base: "main", since, check: null }, "The work goes into main now, 35 min so far. You need to do nothing."],
  // Ticket dispatch-starts-the-groups-and-the-cards: the other tasks of the group, also with an unknown start.
  [{ state: "merge-runs", base: "main", since, together: ["Add the shop", "Fix the map"] }, "The work goes into main now, 35 min so far. Merges together with: Add the shop, Fix the map. You need to do nothing."],
  [{ state: "merge-runs", base: "main", since: null, together: ["Add the shop"] }, "The work goes into main now. Merges together with: Add the shop. You need to do nothing."],
  [{ state: "merge-runs", base: "main", since, together: [] }, "The work goes into main now, 35 min so far. You need to do nothing."],
  [{ state: "checks-pick" }, "Dispatch picks the checks for this work now. You need to do nothing."],
  [{ state: "checks-run", since }, "The checks are running, 35 min so far. You need to do nothing."],
  [{ state: "checks-picked", button: true }, "The checks for this work are picked. Click Run checks."],
  [{ state: "checks-picked", button: false }, "The checks for this work are picked and run at the merge. You need to do nothing."],
  [{ state: "checks-failed", names: ["build", "tests"] }, "These checks failed: build and tests. Read the result below."],
  [{ state: "checks-failed", names: ["tests"] }, "This check failed: tests. Read the result below."],
  [{ state: "away", approve: null }, "This task ran on another computer. Get its result from there."],
  [{ state: "away", approve: "Approve" }, "This task ran on another computer. Get its result from there, or click Approve to run it here."],
  [{ state: "unverified", reason: "the work run ran no command" }, "The report is not proved: the work run ran no command. Read it, then click Take as done."],
  [{ state: "stopped", at, resume: true, merge: null }, "This task is stopped since 22 Dec, 09:25. Click Resume to go on."],
  [{ state: "stopped", at, resume: true, merge: "main" }, "This task is stopped since 22 Dec, 09:25. Click Resume to go on, or Merge into main."],
  [{ state: "stopped", at, resume: false, merge: "main" }, "This task is stopped since 22 Dec, 09:25. Click Merge into main."],
  [{ state: "stopped", at: "", resume: false, merge: null }, "This task is stopped. You need to do nothing."],
  [{ state: "failed", at, report: true }, "The work failed, 22 Dec, 09:25. Read the report."],
  [{ state: "failed", at, report: false }, "The work failed, 22 Dec, 09:25. Open the run and read why."],
  [{ state: "done", at }, "The work is done since 22 Dec, 09:25. You need to do nothing."],
  [{ state: "done", at: "" }, "The work is done. You need to do nothing."],
];

for (const [facts, text] of CASES) {
  test(`${facts.state}: ${text}`, () => assert.equal(nowText(nowLine(facts), NOW), text));
}

test("a long command without a description is named as a command, also without a name", () => {
  assert.equal(nowText(nowLine({ state: "stuck", name: "", bare: true, since }), NOW), "A long command has done nothing for 35 min. Click Stop the command or Stop the task.");
  assert.match(MAIN, /name: waitName\(wait\), bare: bareWait\(wait\), since: wait\.since/);
  assert.match(MAIN, /name: waitName\(wait\), bare: bareWait\(wait\), since: wait\.started \?\? wait\.since/);
});

test("each state has a case, two sentences, and an action or no need to act at the end", () => {
  // Without this list a new state could come without a case; the type makes the list complete.
  const all: Record<NowState, true> = {
    "plan-starts": true, run: true, "plan-ready": true, "plan-night": true, "approval-waits": true, "work-starts": true,
    quiet: true, stuck: true, prompt: true, question: true, "check-result": true, permission: true, "no-question": true,
    repeated: true, "reply-waits": true, "reply-sending": true, answered: true, "merge-wait": true, limit: true, ended: true,
    connection: true, "goes-on": true, merge: true, "merge-runs": true, "checks-pick": true, "checks-run": true, "checks-picked": true,
    "checks-failed": true, away: true, unverified: true, stopped: true, failed: true, done: true,
  };
  assert.deepEqual([...new Set(CASES.map(([facts]) => facts.state))].sort(), Object.keys(all).sort());
  for (const [facts, text] of CASES) {
    const { action } = nowLine(facts);
    assert.equal(text.split(/(?<=\.) (?=[A-Z])/).length, /End time not known\.|Merges together with:/.test(text) ? 3 : 2, text);
    assert.ok(text.endsWith(`. ${action}`), text);
    assert.ok(action === NOTHING || /^(Read|Click|Commit|Do|Open|Answer|Change|Get)\b/.test(action), action);
  }
});

test("the text after the time compares whole minutes, and an older host gets no last time", () => {
  const after = (passed: number, last?: number | null) => afterTime({ after: " so far.", last }, passed);
  assert.equal(after(58.9 * MIN, 58.4 * MIN), " so far, last time 58 min.", "the same minute is not longer");
  assert.equal(after(59 * MIN, 58.4 * MIN), " so far, longer than the last time (58 min).");
  assert.equal(after(MIN, 64 * MIN), " so far, last time 1 h 4 min.");
  assert.equal(after(MIN, null), " so far. End time not known.");
  assert.equal(after(MIN), " so far.");
});

// Ticket the-phone-page-shows-the-same-status: the second sentence of the phone, with Continue on the row and without it.
const PHONE_ACTIONS: [NowFacts, string, string?][] = [
  [{ state: "plan-ready", at, approve: "Approve all", hold: false }, "Read it, then tap Approve or Reject."],
  [{ state: "plan-ready", at, approve: "Approve all", hold: true }, "Read it and choose, then tap Approve."],
  [{ state: "question", at, count: 2 }, "Tap to answer."],
  [{ state: "check-result", at }, "Tap to confirm, or write what to change."],
  [{ state: "no-question", at }, "Tap to write a reply."],
  [{ state: "permission", at }, "Change the rule and continue it on the computer."],
  [{ state: "prompt", run: "work" }, "Answer it on the computer."],
  [{ state: "stuck", name: "", since }, "Stop the command or the run on the computer."],
  [{ state: "limit", run: "work" }, "Continue it on the computer when the limit is over.", "Tap Continue when the limit is over."],
  [{ state: "ended", run: "work", button: "Continue" }, "Continue it on the computer.", "Tap Continue."],
  [{ state: "ended", run: "plan", button: "Plan again" }, "Plan it again on the computer."],
  [{ state: "connection", at, next: null }, "Continue it on the computer.", "Tap Continue."],
  [{ state: "merge", at, base: "main", step: "click" }, "Merge it on the computer."],
  [{ state: "unverified", reason: "the work run ran no command" }, "Read it and take it as done on the computer."],
  [{ state: "stopped", at, resume: true, merge: null }, "Resume it on the computer."],
  [{ state: "stopped", at, resume: true, merge: "main" }, "Resume it or merge it on the computer."],
  [{ state: "stopped", at, resume: false, merge: "main" }, "Merge it on the computer."],
  [{ state: "failed", at, report: true }, "Read the report on the computer."],
  [{ state: "failed", at, report: false }, "Open the run on the computer and read why."],
  [{ state: "merge-wait", at, titles: [], wait: "problem" }, "Go on or stop it on the computer."],
  [{ state: "away", approve: "Approve" }, "Get its result from there."],
  [{ state: "checks-picked", button: true }, "Run them on the computer."],
  [{ state: "checks-failed", names: ["tests"] }, "Read the result on the computer."],
];

test("the phone: the action of each state that needs the user", () => {
  for (const [facts, action, tapped] of PHONE_ACTIONS) {
    assert.equal(phoneLine(facts, false).action, action);
    assert.equal(phoneLine(facts, true).action, tapped ?? action, "with Continue on the row");
  }
});

test("the phone: each case has the same first sentence, and an action of the phone or no need to act", () => {
  for (const [facts, text] of CASES) {
    const card = nowLine(facts);
    for (const continues of [false, true]) {
      const phone = phoneLine(facts, continues);
      assert.deepEqual({ ...phone, action: "" }, { ...card, action: "" }, text);
      assert.equal(phone.action === NOTHING, card.action === NOTHING, text);
      assert.doesNotMatch(phone.action, /click|below/i, text);
      assert.ok(phone.action === NOTHING || /\b[Tt]ap\b|on the computer|^Get its result from there\.$/.test(phone.action), phone.action);
    }
  }
});

// Ticket the-card-of-an-answered-plan-says-why-it: only the guarded file holds the plan.
const NETTEST = ["scripts/nettest.ps1"];

test("a guarded file: the card names it and asks for one click, by day and at night", () => {
  const saved = "Your answers are saved, and the plan waits for you since 22 Dec, 09:25, because it changes the guarded file scripts/nettest.ps1.";
  const day: NowFacts = { state: "plan-ready", at, approve: "Approve all", hold: true, guard: { files: NETTEST, answered: true } };
  const night: NowFacts = { ...day, state: "plan-night", starts: false, text: "a guarded file" };
  for (const facts of [day, night]) {
    assert.equal(nowText(nowLine(facts), NOW), `${saved} Click Approve all to start the work run.`);
    assert.equal(nowText(phoneLine(facts, false), NOW), `${saved} Tap Approve to start the work run.`);
  }
  assert.equal(nowLine({ ...day, at: "" }).before, "Your answers are saved, and the plan waits for you, because it changes the guarded file scripts/nettest.ps1.");
});

test("a guarded file in a plan without decisions: no answers in the text, and the button Approve", () => {
  const facts: NowFacts = { state: "plan-ready", at, approve: "Approve", hold: true, guard: { files: NETTEST, answered: false } };
  assert.equal(
    nowText(nowLine(facts), NOW),
    "The plan waits for you since 22 Dec, 09:25, because it changes the guarded file scripts/nettest.ps1. Click Approve to start the work run.",
  );
});

test("a guarded file is named, at most three of them, and the title asks for the click", () => {
  assert.equal(guardedNames(["a"]), "the guarded file a");
  assert.equal(guardedNames(["a", "b", "c"]), "the guarded files a, b and c");
  assert.equal(guardedNames(["a", "b", "c", "d"]), "the guarded files a, b, c and 1 more");
  assert.equal(guardTitle(NETTEST, "Approve all"), "Plan ready · changes the guarded file scripts/nettest.ps1 · Click Approve all");
  assert.equal(guardTitle(NETTEST, "Approve"), "Plan ready · changes the guarded file scripts/nettest.ps1 · Click Approve");
});

test("a guarded file: the title, the line, the queue and the Map of the page use the fact", () => {
  const body = (name: string) => MAIN.slice(MAIN.indexOf(`function ${name}(`)).split("\n}\n")[0];
  assert.match(body("planCard"), /guardTitle\(/);
  for (const name of ["planCard", "taskNow", "taskAttentionWait", "planNode", "nightPlanOf"]) assert.match(body(name), /guardedOf\(/, name);
});

test("waitsFor: what holds a task, in the order of waitReason and answerWait", () => {
  const free = { editing: null, dirty: [] };
  assert.equal(waitsFor(free), null);
  assert.equal(waitsFor({ ...free, editing: "A", merging: "B" }), "the merge of B");
  assert.equal(waitsFor({ ...free, fullRun: true, editing: "A" }, true), "the full run of all checks");
  assert.equal(waitsFor({ ...free, fullRun: true, editing: "A" }), "the work run of A", "an approval names the run, as waitReason");
  assert.equal(waitsFor({ ...free, folders: ["A", "B"] }), "a free work folder");
  assert.equal(waitsFor({ ...free, pipeline: { tasks: ["A", "B"], limit: 2 } }), "the end of A or B");
  assert.equal(waitsFor({ ...free, folder: "A" }), "the work run of A");
  assert.equal(waitsFor({ ...free, checkout: { task: "A", branch: "task/a", base: "main", note: "" } }), "the project folder, which A uses");
  assert.equal(waitsFor({ ...free, dirty: [" M a"] }), "1 changed file of this task");
  assert.equal(waitsFor({ ...free, dirty: [" M a", " M b"] }), "2 changed files of this task");
  assert.equal(waitsFor({ ...free, approval: "A" }, true), "the start of A");
  // Ticket new-tasks-and-answers-start-while-a: a merge in the merge folder holds only its own task.
  for (const reply of [false, true]) {
    assert.equal(waitsFor({ ...free, merging: "B", mergeFolder: true }, reply), null);
    assert.equal(waitsFor({ ...free, merging: "B", mergeFolder: true, ownMerge: true }, reply), "its merge in the merge folder");
    assert.equal(waitsFor({ ...free, merging: "B", mergeFolder: false }, reply), "the merge of B");
  }
});

test("the card shows the line, and the line wraps", () => {
  const start = MAIN.indexOf("function taskElement(");
  const card = MAIN.slice(start, MAIN.indexOf("\n}\n", start));
  assert.match(card, /nowLine\(taskNow\(task, status\.now\)\)/);
  assert.match(card, /dataset\.runSince = String\(/, "the running time moves on without a new draw");
  assert.match(card, /dataset\.afterLast = String\(now\.last\)/, "the last time turns into \"longer\" without a new draw");
  const tick = MAIN.slice(MAIN.indexOf("function tickRunTimes("));
  assert.match(tick.slice(0, tick.indexOf("\n}\n")), /\[data-after-since\]/);
  assert.doesNotMatch(card, /task-wait/);
  const rule = /\n\.task-status \{([^}]*)\}/.exec(CSS)?.[1] ?? "";
  assert.match(rule, /overflow-wrap: anywhere/);
  assert.doesNotMatch(rule, /nowrap|ellipsis|hidden/);
  assert.doesNotMatch(CSS, /\.task-wait\b/);
  assert.match(HTML, /what happens now, since when, and what you must do/);
});
