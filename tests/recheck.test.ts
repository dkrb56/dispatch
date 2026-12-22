// Tests of the line of a finished task that checks again after a merge (src/recheck.ts, ticket
// a-task-that-checks-again-after-a-merge): the count, the merged tasks that caused it, and when the line
// shows. Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { freshOnly, gateRefusal } from "../src/mergefail.ts";
import { type MergedTask, mergedSince, nextRecheck, ordinal, recheckShown, recheckText } from "../src/recheck.ts";

const REPORT = Date.parse("2026-12-22T10:00:00");
const TITLES: Record<string, string> = { "t-2": "The queue has an order", "t-3": "A second title" };
const label = (name: string) => TITLES[name] ?? name;
const task = (name: string, merge: string, base = "main"): MergedTask => ({ name, base, merge });
const since = (tasks: MergedTask[], baseHead = "") => mergedSince(tasks, { name: "t-1", base: "main", report: REPORT, baseHead });

test("a gate refused only for a newer base: the new check run shows the count and the title", () => {
  const refusal = gateRefusal(
    "refused: the gate command failed with exit code 1, so nothing was merged (node check.mjs; the log is D:\\p\\.dispatch\\merge\\t-1.log). Its last 40 lines:\nbuild: PASS\nfresh: FAIL the gate ran on an older main",
  );
  assert.ok(refusal && freshOnly(refusal.tail), "the refusal has only the fresh line");
  const after = since([task("t-1", ""), task("t-2", "done 5cb18fc 2026-12-22T10:30:00")]);
  const record = nextRecheck(undefined, { report: REPORT, at: REPORT + 1, after });
  assert.deepEqual(record, { report: REPORT, at: REPORT + 1, count: 2, after: ["t-2"] });
  assert.ok(recheckShown(record, REPORT, true));
  assert.equal(recheckText(record, "main", label), "Main changed after this task was finished. It checks again (2nd time). Merged since then: The queue has an order.");
});

test("a task that works for the first time shows no text", () => {
  assert.equal(recheckShown(undefined, 0, true), false);
  assert.equal(recheckShown(undefined, REPORT, true), false);
});

test("a new report ends the line, and so does a run that is gone", () => {
  const record = nextRecheck(undefined, { report: REPORT, at: 1, after: [] });
  assert.equal(recheckShown(record, REPORT + 5, true), false, "the new run wrote its report");
  assert.equal(recheckShown(record, REPORT, false), false, "nothing runs or waits");
});

test("the third check: the count goes on, and only the new merges stand in the line", () => {
  const second = nextRecheck(undefined, { report: REPORT, at: 1, after: ["t-2"] });
  const third = nextRecheck(second, { report: REPORT + 9, at: 2, after: ["t-3"] });
  assert.deepEqual(third, { report: REPORT + 9, at: 2, count: 3, after: ["t-3"] });
  assert.match(recheckText(third, "main", label), /\(3rd time\)\. Merged since then: A second title\.$/);
});

test("the names: two and three merges, a title with its own end mark, and no known merge", () => {
  const text = (after: string[], of = label) => recheckText({ report: 1, at: 1, count: 2, after }, "develop", of);
  assert.match(text(["t-2", "t-3"]), /^Develop changed .* Merged since then: The queue has an order and A second title\.$/);
  assert.match(text(["t-2", "t-3", "t-4"]), /: The queue has an order, A second title and t-4\.$/);
  assert.match(text(["t-2"], () => "Does it work?"), /: Does it work\?$/);
  assert.equal(text([]), "Develop changed after this task was finished. It checks again (2nd time).");
});

test("mergedSince: the merges after the report, oldest first, and the merge at the tip of the base", () => {
  const old = task("old", "done aaaaaaa 2026-12-22T09:00:00");
  const outside = `outside same-changes ${new Date(REPORT + 60_000).toISOString().slice(0, 19)}Z`;
  assert.deepEqual(since([old, task("t-3", "done bbbbbbb 2026-12-22T11:00:00"), task("t-2", outside)]), ["t-2", "t-3"]);
  assert.deepEqual(since([old], "aaaaaaa"), ["old"], "merged between the gate run and the report");
  assert.deepEqual(since([old], "aaaaaaa123"), ["old"], "a longer hash of the base");
  assert.deepEqual(since([old], "aaaaaa"), ["old"], "a shorter hash of the base");
  assert.deepEqual(since([old], ""), [], "no hash of the base from an older host");
});

test("mergedSince: no other base, no open branch, no empty merge, and not the task itself", () => {
  const time = "2026-12-22T11:00:00";
  const tasks = [task("a", `done bbbbbbb ${time}`, "develop"), task("b", ""), task("c", `done nothing-to-merge ${time}`), task("t-1", `done ccccccc ${time}`)];
  assert.deepEqual(since(tasks), []);
});

test("ordinal: the English endings", () => {
  assert.deepEqual([2, 3, 4, 11, 12, 13, 21, 22, 101, 111].map(ordinal), ["2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "101st", "111th"]);
});
