// Tests of the read count of a work run (src/readsteps.ts, ticket a-plan-names-the-lines-that-its-work-run).
// Run: node --test tests/readsteps.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { countReadSteps, onPlanFile, planPaths } from "../src/readsteps.ts";

const PLAN = "## Files to change\n- `src/readsteps.ts` (new)\n- `src-tauri/src/core/pipeline.rs:1265` — section_body\n";

let next = 0;
// One transcript line: a content block of the main assistant message `id`, with its usage block.
const block = (id: string, content: object, extra: object = {}): string =>
  JSON.stringify({ type: "assistant", isSidechain: false, message: { id, usage: { input_tokens: 1 }, content: [content] }, uuid: `u${next++}`, ...extra });
const call = (name: string, input: object) => ({ type: "tool_use", id: `t${next++}`, name, input });

test("the plan names its files, with the line number cut off", () => {
  assert.deepEqual(planPaths(PLAN), ["src/readsteps.ts", "src-tauri/src/core/pipeline.rs"]);
  assert.ok(onPlanFile("D:\\dev_projects\\dispatch\\src\\readsteps.ts", planPaths(PLAN)));
  assert.ok(onPlanFile("/d/dev_projects/dispatch/src-tauri/src/core/pipeline.rs", planPaths(PLAN)));
  assert.ok(!onPlanFile("D:/x/other-src/readsteps.tsx", planPaths(PLAN)));
});

test("a Read, a Grep and a Bash sed -n on a file of the plan count as read steps on files of the plan", () => {
  const lines = [
    block("m1", call("Read", { file_path: "D:\\dev_projects\\dispatch\\src\\readsteps.ts" })),
    block("m2", call("Grep", { pattern: "fn section_body", path: "src-tauri/src/core/pipeline.rs" })),
    block("m3", call("Bash", { command: "cd /d/dev_projects/dispatch && sed -n 1260,1330p src-tauri/src/core/pipeline.rs" })),
  ];
  assert.deepEqual(countReadSteps(PLAN, lines), { steps: 3, planReads: 3, allReads: 3 });
});

test("a read of another file counts only in all; a Bash call that reads nothing counts not", () => {
  const lines = [
    block("m1", call("Read", { file_path: "D:/dev_projects/dispatch/src/cost.ts" })),
    block("m2", call("Glob", { pattern: "**/*.ts", path: "src" })),
    block("m3", call("Bash", { command: "cd /d/dev_projects/dispatch && git diff --stat | head -5" })),
    block("m4", call("Edit", { file_path: "src/readsteps.ts" })),
  ];
  assert.deepEqual(countReadSteps(PLAN, lines), { steps: 4, planReads: 0, allReads: 2 });
});

test("two tool calls in one message count as one step, also on two lines of the transcript", () => {
  const lines = [
    block("m1", { type: "text", text: "Step 1: read" }),
    block("m1", call("Read", { file_path: "src/readsteps.ts" })),
    block("m1", call("Read", { file_path: "src-tauri/src/core/pipeline.rs" })),
  ];
  assert.deepEqual(countReadSteps(PLAN, lines), { steps: 1, planReads: 1, allReads: 1 });
});

test("an agent line, a user line and a line without usage count not", () => {
  const lines = [
    block("a1", call("Read", { file_path: "src/readsteps.ts" }), { isSidechain: true }),
    JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "src/readsteps.ts" }] } }),
    JSON.stringify({ type: "assistant", message: { id: "m9", content: [call("Read", { file_path: "src/readsteps.ts" })] } }),
    "not json",
    "",
  ];
  assert.deepEqual(countReadSteps(PLAN, lines), { steps: 0, planReads: 0, allReads: 0 });
});
