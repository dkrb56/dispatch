// Tests of the card text of a run that hangs on a background command (src/stuck.ts, ticket 1-2).
// The worker is modelled on the Starminer work run of job b5119916, which waited 9 h 39 min.
// Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { quietStatus, quietWorker, STOP_COMMAND_LINE, stopTaskLine, type StuckWait, stuckStatus, stuckWorker, waitingWorker, waitName } from "../src/stuck.ts";

const MAIN = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** The source text of a top-level function of main.ts, up to the closing brace at the line start. */
function mainFunction(name: string): string {
  const start = MAIN.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `main.ts has the function ${name}`);
  return MAIN.slice(start, MAIN.indexOf("\n}\n", start));
}

const MIN = 60_000;
const SINCE = Date.parse("2026-12-17T23:10:18Z");
const wait: StuckWait = { task: "boxv4ly39", command: "cd \"D:/x\" && sleep 2400", output: "C:\\T\\boxv4ly39.output", since: SINCE };

test("the status names the time of the wait", () => {
  assert.equal(stuckStatus(SINCE, SINCE + (9 * 60 + 39) * MIN), "Stuck: waits 9 h 39 min on a background command");
  assert.equal(stuckStatus(SINCE, SINCE + 30 * MIN), "Stuck: waits 30 min on a background command");
});

test("only a working worker with a stuck wait counts", () => {
  const done = { id: "a", state: "done", stuck: wait };
  const working = { id: "b", state: "working", stuck: null };
  const older = { id: "c", state: "working" };
  const stuck = { id: "d", state: "working", stuck: wait };
  assert.equal(stuckWorker([done, working, older]), undefined);
  assert.equal(stuckWorker([done, working, older, stuck])?.id, "d");
  assert.equal(stuckWorker([])?.id, undefined);
});

test("a quiet command that works names its quiet time", () => {
  assert.equal(quietStatus(SINCE, SINCE + 33 * MIN), "Quiet for 33 min, still working");
  assert.equal(quietStatus(SINCE, SINCE + 5 * 60 * MIN), "Quiet for 5 h 0 min, still working");
});

test("only a working worker with a quiet wait counts as quiet, and it is not stuck", () => {
  const done = { id: "a", state: "done", quiet: wait, stuck: null };
  const older = { id: "b", state: "working" };
  const quiet = { id: "c", state: "working", quiet: wait, stuck: null };
  assert.equal(quietWorker([done, older]), undefined);
  assert.equal(quietWorker([done, older, quiet])?.id, "c");
  assert.equal(stuckWorker([done, older, quiet]), undefined);
});

test("only a working worker whose turn ended before a command waits", () => {
  const done = { id: "a", state: "done", waits: wait };
  const older = { id: "b", state: "working" };
  const waits = { id: "c", state: "working", waits: { ...wait, started: SINCE, last: null }, quiet: null, stuck: null };
  assert.equal(waitingWorker([done, older]), undefined);
  assert.equal(waitingWorker([done, older, waits])?.id, "c");
  assert.equal(quietWorker([waits]), undefined, "the board does not call it quiet");
});

test("the description names the command, else its first line", () => {
  const command = "cat >> logs/a.md <<'EOF'\nnote\nEOF\npowershell -File scripts/nettest.ps1 -Gate";
  assert.equal(waitName({ ...wait, command, description: "Run the full gate network test with summary" }), "Run the full gate network test with summary");
  assert.equal(waitName({ ...wait, command, description: null }), "cat >> logs/a.md <<'EOF'");
  assert.equal(waitName({ ...wait, command, description: " " }), "cat >> logs/a.md <<'EOF'");
  assert.equal(waitName(wait), wait.command, "an older host sends no description");
});

// Ticket the-card-of-a-stuck-task-shows-a-short: a command without a description gets a short name.
test("a long command is cut", () => {
  const name = (command: string, description: string | null = null) => waitName({ ...wait, command, description });
  const loop = 'T=C:/Users/me/.claude/jobs/a0b6f546/tmp; for k in on off; do powershell -NoProfile -ExecutionPolicy Bypass -File "$T/starts.ps1"; done';
  assert.equal(name(loop), "T=C:/Users/me/.claude/jobs/a0b6f546/tmp; for k in on off;…", "the cut is at the last space");
  assert.equal(name("x".repeat(200)), `${"x".repeat(59)}…`, "without a space");
  assert.equal(name(`cd ${"x".repeat(200)}`), `cd ${"x".repeat(56)}…`, "an early space does not count");
  assert.equal(name("x".repeat(60)), "x".repeat(60), "60 characters stay whole");
  assert.equal(name(`${loop}\nsecond line`), name(loop), "only the first line");
  assert.equal(name("npm test\nsecond line"), "npm test", "a short first line gets no mark");
  assert.equal(name(loop, "d".repeat(200)), "d".repeat(200), "a description stays whole");
});

test("a long command stays whole in the tooltip and under Details", () => {
  assert.match(mainFunction("stuckRow"), /const facts = `Command: \$\{wait\.command\}/);
  assert.match(mainFunction("stuckRow"), /made\.title = facts;/);
  const output = mainFunction("stuckOutput");
  assert.match(output, /Command: \$\{wait\.command\}/);
  assert.match(output, /waitingWorker\(task\.workers\)\?\.waits/);
});

test("each stop button has a line that says what ends and what goes on", () => {
  assert.equal(stopTaskLine("work run"), "Ends the work. The changes so far stay. Resume starts it again.");
  assert.equal(stopTaskLine("plan run"), "Ends the planning. Resume starts it again.");
  assert.equal(STOP_COMMAND_LINE, "Ends this command. The worker continues without its result.");
});

test("the card has one button for the task and one for the command, each with its line", () => {
  const stop = mainFunction("stopRow");
  assert.match(stop, /button\("Stop the task"/);
  assert.match(stop, /stopTaskLine\(run\)/);
  const stuck = mainFunction("stuckRow");
  assert.match(stuck, /button\("Stop the command"/);
  assert.match(stuck, /STOP_COMMAND_LINE/);
  assert.doesNotMatch(stuck, /Stop the run|stopArmed/);
});
