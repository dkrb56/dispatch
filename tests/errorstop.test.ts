// Tests of a work run that stopped at a connection error (src/errorstop.ts, ticket
// a-work-run-that-ends-on-an-api-error): which messages count, the stops in a row, when Dispatch sends
// Continue by itself, and the texts. The source checks read src/main.ts and index.html as text.
// Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CONTINUE_DELAY_MS, CONTINUE_MAX_TRIES, countStop, ERROR_STOP_TEXT, errorContinueLine, errorStop, type ErrorStopFacts, errorStopRow, errorStopStatus, isConnectionError, isErrorContinue, PROGRESS_MS, STOP_MAX_AGE_MS, type StopCount } from "../src/errorstop.ts";
import { autoContinueLine, isAutoContinue } from "../src/mergewait.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const MAIN = read("../src/main.ts");
const HTML = read("../index.html");
/** The text of a top-level function of main.ts. */
const body = (name: string): string => {
  const start = MAIN.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `main.ts has the function ${name}`);
  return MAIN.slice(start, MAIN.indexOf("\n}\n", start));
};

const MINUTE = 60_000;
/** The stop of the incident: 21 Dec 2026, 14:57 local time. */
const STOP = "2026-12-21T13:57:20.224Z";
const AT = Date.parse(STOP);
const facts = (more: Partial<ErrorStopFacts> = {}): ErrorStopFacts => ({ endedAt: STOP, finished: true, count: 1, handled: false, ...more });

test("the six messages of a lost connection, a timeout and an overloaded server count", () => {
  for (const text of [
    "Request timed out. If the API is slow to answer, or a proxy or gateway holds responses, set API_TIMEOUT_MS above the limit in force (600000 by default).",
    "API Error: The response stopped arriving. The response above may be incomplete.",
    "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)",
    "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)",
    "API Error: Connection lost mid-response. The response above may be incomplete.",
    "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment. If it persists, check https://status.claude.com.",
  ]) {
    assert.equal(isConnectionError(text, null), true, text);
    assert.equal(isConnectionError(text, undefined), true, `an older host gives no kind: ${text}`);
  }
  assert.equal(isConnectionError("API Error: Can’t reach the API server", null), true, "a curly apostrophe");
});

test("a usage limit, a login, a full context and no message do not count", () => {
  for (const text of [
    "Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous compact, 3 times in a row.",
    "Login reached its time limit · Please run /login",
    "You've hit your session limit · resets 3pm",
    "Prompt is too long",
    "",
  ]) assert.equal(isConnectionError(text, null), false, text);
  assert.equal(isConnectionError(null, null), false);
  assert.equal(isConnectionError(undefined, undefined), false);
  // The kind decides first: Continue cannot help there.
  assert.equal(isConnectionError("Request timed out", "rate_limit"), false);
  assert.equal(isConnectionError("Request timed out", "authentication_failed"), false);
});

test("the stops in a row: once per run, and progress starts the count again", () => {
  const stop = (id: string, minutes: number | null, report: number | null = null) => ({ id, startedAt: minutes === null ? null : AT - minutes * MINUTE, endedAt: STOP, report });
  const first = countStop(undefined, stop("a", 40));
  assert.equal(first.count, 1);
  assert.equal(countStop(first, stop("a", 40)), first, "the same run counts once, at each poll");
  const second = countStop(first, stop("b", 2));
  assert.equal(second.count, 2);
  assert.equal(countStop(second, stop("c", 9)).count, 3);
  assert.equal(countStop(second, stop("c", PROGRESS_MS / MINUTE)).count, 1, "a run that worked 10 minutes made progress");
  assert.equal(countStop(second, stop("c", 2, AT)).count, 1, "a new report is progress too");
  assert.equal(countStop(second, stop("c", null)).count, 3, "without a start time the run counts as short");
});

test("Continue is due 3 minutes after the stop, not before", () => {
  assert.equal(CONTINUE_DELAY_MS, 3 * MINUTE);
  assert.deepEqual(errorStop(facts(), AT + 6_000), { step: "wait", at: AT + 3 * MINUTE, count: 1 }, "six seconds after the stop of the incident");
  assert.equal(errorStop(facts(), AT + 3 * MINUTE - 1).step, "wait");
  assert.deepEqual(errorStop(facts(), AT + 3 * MINUTE), { step: "send", count: 1 });
});

test("three tries in a row, then the user", () => {
  assert.equal(CONTINUE_MAX_TRIES, 3);
  const now = AT + 4 * MINUTE;
  assert.equal(errorStop(facts({ count: 3 }), now).step, "send");
  assert.deepEqual(errorStop(facts({ count: 4 }), now), { step: "ask", why: "tries", count: 4 });
  // The whole outage in small: each Continue stops again at once.
  let count: StopCount | undefined;
  let sent = 0;
  for (let run = 0; run < 8; run++) {
    count = countStop(count, { id: `run-${run}`, startedAt: AT - 5_000, endedAt: STOP, report: null });
    if (errorStop(facts({ count: count.count }), now).step === "send") sent++;
  }
  assert.equal(sent, 3);
});

test("Dispatch sends nothing by itself for an old stop, open background work, a missing time or a stop that it handled", () => {
  assert.equal(STOP_MAX_AGE_MS, 60 * MINUTE);
  assert.equal(errorStop(facts(), AT + 60 * MINUTE).step, "send");
  assert.deepEqual(errorStop(facts(), AT + 60 * MINUTE + 1), { step: "ask", why: "old", count: 1 });
  for (const now of [AT + 1_000, AT + 5 * MINUTE]) {
    assert.deepEqual(errorStop(facts({ finished: false }), now), { step: "ask", why: "background", count: 1 });
    assert.deepEqual(errorStop(facts({ handled: true }), now), { step: "ask", why: "handled", count: 1 });
    assert.deepEqual(errorStop(facts({ endedAt: null }), now), { step: "ask", why: "time", count: 1 });
    assert.deepEqual(errorStop(facts({ endedAt: "no time" }), now), { step: "ask", why: "time", count: 1 });
  }
  // Dispatch ended the old session, or the host does not know: only `false` says that work is open.
  assert.equal(errorStop(facts({ finished: null }), AT + 4 * MINUTE).step, "send");
  assert.equal(errorStop(facts({ finished: undefined }), AT + 4 * MINUTE).step, "send");
});

test("the card says the stop, when Continue goes out, and when it needs the click", () => {
  const time = () => "15:00";
  assert.equal(ERROR_STOP_TEXT, "Stopped: connection error");
  assert.deepEqual(errorStopStatus({ step: "wait", at: AT, count: 1 }, time), { kind: "done", text: "Stopped: connection error · Continue goes out at 15:00" });
  assert.deepEqual(errorStopStatus({ step: "send", count: 1 }, time), { kind: "done", text: "Stopped: connection error · Continue goes out at the next check" });
  assert.deepEqual(errorStopStatus({ step: "ask", why: "tries", count: 4 }, time), { kind: "failed", text: "Stopped: connection error · waits for your Continue" });
  assert.equal(errorStopRow({ step: "wait", at: AT, count: 2 }, time), "Dispatch sends Continue by itself at 15:00 (try 2 of 3). The button sends it now.");
  assert.match(errorStopRow({ step: "ask", why: "tries", count: 4 }, time), /^Dispatch sent Continue 3 times, and the connection failed again each time\./);
  for (const why of ["tries", "old", "background", "handled", "time"] as const) assert.match(errorStopRow({ step: "ask", why, count: 1 }, time), /Click Continue/, why);
});

test("the triage line of this Continue is an automatic one, with its own words", () => {
  const line = errorContinueLine("t-1", 2);
  assert.ok(isAutoContinue(line), "the sent line of the card stays right");
  assert.ok(isErrorContinue(line));
  assert.match(line, /connection error/);
  assert.match(line, /try 2 of 3/);
  assert.ok(!/merged|the user/i.test(line), line);
  assert.equal(isErrorContinue(autoContinueLine("t-1", ["t-2"])), false, "the Continue after the merges is another one");
});

test("main.ts: the poll queues Continue once per run, day and night, and the task keeps its place", () => {
  const poll = body("approvePlans");
  const call = poll.split("\n").find((line) => line.includes("continueErrorStops(project, tasks)"));
  assert.ok(call, "approvePlans calls continueErrorStops");
  assert.ok(!/night|if \(/.test(call!), `no night condition: ${call}`);
  assert.ok(poll.indexOf("continueErrorStops(") < poll.indexOf("runFacts(project, tasks)"), "before the facts of the queue");
  const send = body("continueErrorStops");
  assert.match(send, /\?\.step !== "send"/);
  assert.match(send, /queuedReplyOf\(task\) \|\| replySendingOf\(task\)/, "a Continue of the user goes first");
  assert.match(send, /nightDone\.add\(/);
  assert.match(send, /queueReply\(task, answeredRecord\([^\n]*errorContinueLine\(/);
  assert.match(body("workRuns"), /errorHeld\(task\)/);
  // `taskStatus` and the sort ask these: a sorted list here never ends.
  for (const name of ["errorStopOf", "errorHeld"]) assert.doesNotMatch(body(name), /projectTaskList|taskList\(/, name);
  assert.match(body("errorStopOf"), /workLostOf\(task\)/, "a task that the user stopped, and a plan run, are no such stop");
});

test("main.ts and index.html: the card, its row, the waiting reply and the Help name the connection error", () => {
  const status = body("taskStatus");
  assert.match(status, /errorStopStatus\(/);
  assert.ok(status.indexOf("ERROR_STOP_TEXT") < status.indexOf("replySendingOf(task)"), "the text of the waiting reply starts with the stop");
  assert.match(body("continueRow"), /errorStopRow\(/);
  assert.match(body("waitingReplyCard"), /isErrorContinue\(reply\.line\)/);
  assert.match(body("queueReply"), /autoContinueQueued\(task\.name, wait, isErrorContinue\(line\)\)/);
  assert.match(HTML, /Stopped: connection error/);
});
