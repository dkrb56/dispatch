// Tests of the card text of a run that hangs on a background command (src/stuck.ts, ticket 1-2).
// The worker is modelled on the Starminer work run of job b5119916, which waited 9 h 39 min.
// Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { type StuckWait, stuckStatus, stuckWorker } from "../src/stuck.ts";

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
