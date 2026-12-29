// Tests of a stopped run that "Fully autonomous" starts again (src/stoppedrun.ts, ticket
// fully-autonomous-starts-a-stopped-run): the count of the tries, the pause, the reset of a usage limit, the
// age, the end after three tries, and the texts. The source checks read src/main.ts and index.html as text;
// the poll functions run in tests/sendonce.test.ts. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isErrorContinue } from "../src/errorstop.ts";
import { isAutoContinue } from "../src/mergewait.ts";
import { countRunStop, isStopContinue, LIMIT_WAIT_MS, limitReset, MAX_TRIES, RESET_MARGIN_MS, RUN_STOP_MAX_AGE_MS, runStop, type RunStop, type RunStopFacts, runStopRow, runStopStatus, type StopKind, stopContinueLine, stopGoesOn, type StopRecord, stopWaitsStatus, TRY_DELAY_MS, userTookStop } from "../src/stoppedrun.ts";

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
const HOUR = 60 * MINUTE;
/** 29 Dec 2026, 14:00 local time. */
const AT = new Date(2026, 11, 29, 14, 0).getTime();
const KINDS: StopKind[] = ["plan", "replan", "work", "limit", "idle", "stuck", "start"];
const stopOf = (more: Partial<RunStopFacts> = {}): RunStopFacts => ({ kind: "work", id: "w-1", startedAt: AT - 5 * MINUTE, endedAt: AT, report: null, plan: 50, finished: true, ...more });
const first = (stop: RunStopFacts, now = AT): StopRecord => countRunStop(undefined, stop, now);
/** The step with lists that are read now. */
const step = (record: StopRecord, stop: RunStopFacts, now: number, more: { busy?: boolean; read?: number } = {}): RunStop => runStop(record, stop, now, { busy: false, read: now, ...more });
const clock = (millis: number) => `${new Date(millis).getHours()}:${String(new Date(millis).getMinutes()).padStart(2, "0")}`;

test("each case gets its first try after three minutes, a hanging command at once, and a limit after its reset", () => {
  assert.equal(TRY_DELAY_MS, 3 * MINUTE);
  for (const kind of ["plan", "replan", "work", "idle", "start"] as const) {
    const stop = stopOf({ kind });
    assert.deepEqual(step(first(stop), stop, AT + 1000), { step: "wait", kind, at: AT + 3 * MINUTE, count: 1 }, kind);
    assert.equal(step(first(stop), stop, AT + 3 * MINUTE - 1).step, "wait", kind);
    assert.deepEqual(step(first(stop), stop, AT + 3 * MINUTE), { step: "act", kind, count: 1 }, kind);
  }
  const stuck = stopOf({ kind: "stuck", id: "w-1#cmd-1", endedAt: AT - 31 * MINUTE });
  assert.deepEqual(step(first(stuck), stuck, AT), { step: "act", kind: "stuck", count: 1 });
  const limit = stopOf({ kind: "limit", message: "You've hit your session limit · resets 7pm (Europe/Ljubljana)" });
  const reset = AT + 5 * HOUR;
  assert.deepEqual(step(first(limit), limit, AT + 10 * MINUTE), { step: "wait", kind: "limit", at: reset + 2 * MINUTE, count: 1 });
  assert.equal(step(first(limit), limit, reset + RESET_MARGIN_MS).step, "act");
});

test("the time of an idle run without an end is the one at which this window first saw the stop", () => {
  const stop = stopOf({ kind: "idle", endedAt: null });
  const record = first(stop, AT + HOUR);
  assert.equal(step(record, stop, AT + HOUR + 2 * MINUTE).step, "wait");
  assert.equal(countRunStop(record, stop, AT + 2 * HOUR), record, "a later poll keeps the record");
  assert.equal(step(record, stop, AT + HOUR + 3 * MINUTE).step, "act");
});

test("the reset time of the message: an hour, minutes, midnight, a date, and none", () => {
  const on = (day: number, hour: number, minute = 0, month = 11, year = 2026) => new Date(year, month, day, hour, minute).getTime();
  const cases: [string, number | null][] = [
    ["You've hit your weekly limit · resets 7pm (Europe/Ljubljana)", on(29, 19)],
    ["You've hit your session limit · resets 3:30pm", on(29, 15, 30)],
    ["resets at 7pm", on(29, 19)],
    ["resets 2pm", on(30, 14)],
    ["resets 9am", on(30, 9)],
    ["resets 12am (UTC)", on(30, 0)],
    ["resets 12pm", on(30, 12)],
    ["resets 18:15", on(29, 18, 15)],
    ["You've hit your weekly limit · resets Dec 31, 9am (Europe/Ljubljana)", on(31, 9)],
    ["resets Jan 2, 9:30am", on(2, 9, 30, 0, 2027)],
    ["resets 13pm", null],
    ["resets 7", null],
    ["resets soon", null],
    ["You've hit your limit", null],
    ["", null],
  ];
  for (const [text, time] of cases) assert.equal(limitReset(text, AT), time, text);
  assert.equal(limitReset(null, AT), null);
  const stop = stopOf({ kind: "limit", message: "You've hit your limit" });
  assert.deepEqual(step(first(stop), stop, AT + HOUR), { step: "wait", kind: "limit", at: AT + LIMIT_WAIT_MS, count: 1 }, "five hours without a time");
});

test("three tries in a row for each case, then the end", () => {
  assert.equal(MAX_TRIES, 3);
  for (const kind of KINDS) {
    let record: StopRecord | undefined;
    const steps: string[] = [];
    for (let n = 1; n <= 5; n++) {
      const stop = stopOf({ kind, id: `w-${n}` });
      record = countRunStop(record, stop, AT);
      const got = step(record, stop, AT + 12 * HOUR);
      steps.push("count" in got ? `${got.step} ${got.count}` : got.step);
    }
    assert.deepEqual(steps, ["act 1", "act 2", "act 3", "end", "end"], kind);
  }
});

test("the same stop counts once, a new report or a new plan starts the count again", () => {
  const one = first(stopOf());
  assert.equal(countRunStop(one, stopOf(), AT + HOUR), one);
  const two = countRunStop(one, stopOf({ id: "w-2" }), AT);
  assert.equal(two.count, 2);
  assert.equal(countRunStop(two, stopOf({ id: "w-3", report: AT }), AT).count, 1, "a new report");
  assert.equal(countRunStop(two, stopOf({ id: "w-3", plan: 60 }), AT).count, 1, "a new plan");
});

test("only a usage limit after ten minutes of work or more uses no try", () => {
  const ran = (kind: StopKind, minutes: number, more: Partial<RunStopFacts> = {}) => countRunStop({ ...first(stopOf()), count: 3 }, stopOf({ kind, id: "w-9", startedAt: AT - minutes * MINUTE, ...more }), AT).count;
  assert.equal(ran("limit", 10), 1);
  assert.equal(ran("limit", 9), 4);
  assert.equal(ran("limit", 10, { endedAt: null }), 1, "an idle run at a limit has no end: the time now counts");
  assert.equal(ran("limit", 10, { startedAt: null }), 4, "no start time counts as short");
  for (const kind of KINDS.filter((kind) => kind !== "limit")) assert.equal(ran(kind, 300), 4, `${kind}: a run that hangs always ran long`);
});

test("a stop of the last 24 hours goes on, an older one stays asleep; a limit counts from its reset", () => {
  assert.equal(RUN_STOP_MAX_AGE_MS, 24 * HOUR);
  for (const kind of KINDS.filter((kind) => kind !== "limit")) {
    const stop = stopOf({ kind });
    assert.equal(step(first(stop), stop, AT + 24 * HOUR).step, "act", kind);
    assert.deepEqual(step(first(stop), stop, AT + 24 * HOUR + 1), { step: "leave", kind, why: "old" }, kind);
  }
  const limit = stopOf({ kind: "limit", message: "resets Dec 31, 9am" });
  const reset = new Date(2026, 11, 31, 9).getTime();
  assert.equal(step(first(limit), limit, reset + 24 * HOUR).step, "act", "the stop is three days old, its reset one");
  assert.equal(step(first(limit), limit, reset + 24 * HOUR + 1).step, "leave");
});

test("open background work of the run: no try, because it can wake the session", () => {
  const stop = stopOf({ finished: false });
  assert.deepEqual(step(first(stop), stop, AT + HOUR), { step: "leave", kind: "work", why: "background" });
  for (const finished of [null, undefined]) assert.equal(step(first(stop), stopOf({ finished }), AT + HOUR).step, "act");
});

test("a try that failed gets the next one after the pause, with lists that are newer", () => {
  const stop = stopOf();
  const now = AT + HOUR;
  const failed: StopRecord = { ...first(stop), tried: { at: now, ok: false } };
  assert.deepEqual(step(failed, stop, now + MINUTE), { step: "wait", kind: "work", at: now + 3 * MINUTE, count: 2 });
  assert.deepEqual(step(failed, stop, now + 3 * MINUTE), { step: "act", kind: "work", count: 2 });
  assert.equal(step(failed, stop, now + 10 * MINUTE, { read: now }).step, "wait", "an old list can miss a run that did start");
  assert.deepEqual(step({ ...failed, count: 3 }, stop, now + 3 * MINUTE), { step: "end", kind: "work" }, "the third try failed");
});

test("a try that went holds for the pause; when the same stop still stands then, it had no effect", () => {
  const stop = stopOf({ kind: "stuck" });
  const went: StopRecord = { ...first(stop), tried: { at: AT, ok: true } };
  assert.deepEqual(step(went, stop, AT + MINUTE), { step: "sent", kind: "stuck", count: 1 });
  assert.equal(step(went, stop, AT + HOUR, { read: AT }).step, "sent", "no newer list yet");
  assert.deepEqual(step(went, stop, AT + 3 * MINUTE), { step: "act", kind: "stuck", count: 2 });
});

test("a Continue that waits or that the user took back gets no second one", () => {
  const stop = stopOf();
  const open: StopRecord = { ...first(stop), tried: "open" };
  assert.deepEqual(step(open, stop, AT + 12 * HOUR), { step: "leave", kind: "work", why: "taken" });
  assert.equal(step(open, stop, AT + HOUR, { busy: true }).step, "sent", "the action runs now");
  assert.equal(countRunStop(open, stopOf({ id: "w-2" }), AT + HOUR).tried, null, "the next run that stops is a new stop");
});

test("a click of the user starts the count again and is no try", () => {
  const stop = stopOf();
  const clicked = userTookStop({ ...first(stop), count: 4 }, AT + HOUR);
  assert.deepEqual(step(clicked, stop, AT + HOUR + 1000), { step: "sent", kind: "work", count: 0 });
  assert.equal(countRunStop(clicked, stopOf({ id: "w-2" }), AT + HOUR).count, 1, "the next stop gets the first try");
  assert.deepEqual(step(clicked, stop, AT + HOUR + 3 * MINUTE), { step: "act", kind: "work", count: 1 }, "a click without effect");
});

test("the texts name the try and the time, and the end; the task goes on only until then", () => {
  const wait: RunStop = { step: "wait", kind: "work", at: AT, count: 2 };
  assert.deepEqual(runStopStatus(wait, clock), { kind: "done", text: "Work run stopped · goes on at 14:00 · try 2 of 3" });
  assert.equal(runStopRow(wait, clock), "Dispatch sends Continue by itself at 14:00 (try 2 of 3). The button does it now.");
  for (const kind of KINDS) {
    const act: RunStop = { step: "act", kind, count: 1 };
    assert.match(runStopStatus(act, clock)!.text, / · goes on at the next check · try 1 of 3$/, kind);
    assert.match(runStopRow(act, clock)!, /^Dispatch .* by itself at the next check \(try 1 of 3\)\./, kind);
    assert.match(runStopStatus({ step: "sent", kind, count: 3 }, clock)!.text, / · goes on now · try 3 of 3$/, kind);
    assert.doesNotMatch(runStopStatus({ step: "sent", kind, count: 0 }, clock)!.text, /try/, "a click of the user is no try");
    assert.deepEqual(runStopStatus({ step: "end", kind }, clock), { kind: "failed", text: "failed · Dispatch tried 3 times" });
    assert.match(runStopRow({ step: "end", kind }, clock)!, /tried 3 times/);
    for (const why of ["taken", "old", "background"] as const) assert.equal(runStopStatus({ step: "leave", kind, why }, clock), null, "the card stays as it is");
  }
  assert.match(runStopRow({ step: "leave", kind: "work", why: "old" }, clock)!, /24 hours/);
  assert.equal(runStopRow({ step: "leave", kind: "work", why: "taken" }, clock), null);
  assert.equal(stopWaitsStatus(undefined), "Run stopped · Continue goes out at the next check");
  assert.equal(stopWaitsStatus("Continue waits for the merge of A"), "Run stopped · Continue waits for the merge of A");
  for (const one of ["wait", "act", "sent"] as const) assert.equal(stopGoesOn({ step: one, kind: "work", at: AT, count: 1 } as RunStop), true, one);
  assert.equal(stopGoesOn({ step: "end", kind: "work" }), false);
  assert.equal(stopGoesOn({ step: "leave", kind: "work", why: "old" }), false);
  assert.equal(stopGoesOn(null), false);
});

test("the mark of this Continue is its own: not that of a merge, nor that of a connection error", () => {
  const line = stopContinueLine("t-1", 2);
  assert.ok(isStopContinue(line));
  assert.match(line, /try 2 of 3/);
  assert.equal(isAutoContinue(line), false);
  assert.equal(isErrorContinue(line), false);
});
