// Tests of the card text of a run that hangs on a background command (src/stuck.ts, ticket 1-2).
// The worker is modelled on the Starminer work run of job b5119916, which waited 9 h 39 min.
// Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { quietStatus, quietWorker, type StuckWait, stuckStatus, stuckWorker, waitName } from "../src/stuck.ts";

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

test("the description names the command, else its first line", () => {
  const command = "cat >> logs/a.md <<'EOF'\nnote\nEOF\npowershell -File scripts/nettest.ps1 -Gate";
  assert.equal(waitName({ ...wait, command, description: "Run the full gate network test with summary" }), "Run the full gate network test with summary");
  assert.equal(waitName({ ...wait, command, description: null }), "cat >> logs/a.md <<'EOF'");
  assert.equal(waitName({ ...wait, command, description: " " }), "cat >> logs/a.md <<'EOF'");
  assert.equal(waitName(wait), wait.command, "an older host sends no description");
});
