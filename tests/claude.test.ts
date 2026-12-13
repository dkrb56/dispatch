// Tests of the lines that the window types into a terminal to start Claude Code (src/claude.ts,
// ticket the-option-files-and-the-terminal-start). The expected texts are the lines of src/main.ts
// and src/status.ts before the move, letter for letter. Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentViewLine, choiceFlags, CLAUDE_UPDATE_COMMAND, triageLine } from "../src/claude.ts";
import { CLAUDE_UPDATE_COMMAND as STATUS_UPDATE_COMMAND } from "../src/status.ts";

test("the options of a choice", () => {
  assert.equal(choiceFlags({ model: "", effort: "" }), "");
  assert.equal(choiceFlags({ model: "opus", effort: "" }), " --model opus");
  assert.equal(choiceFlags({ model: "", effort: "high" }), " --effort high");
  assert.equal(choiceFlags({ model: "opus", effort: "high" }), " --model opus --effort high");
});

test("the triage line of a new chat and of a chat that continues", () => {
  assert.equal(triageLine(null, "", false, false), "claude");
  assert.equal(triageLine(null, " --model opus --effort high", false, false), "claude --model opus --effort high");
  assert.equal(triageLine(null, " --model opus", true, false), "claude --model opus --name Triage");
  assert.equal(triageLine(null, "", true, true), "claude --name Triage --append-system-prompt-file .claude/triage.md");
  assert.equal(triageLine("abc-123", "", false, false), "claude --resume abc-123");
  // A chat that continues keeps its name: the line never names it again.
  assert.equal(
    triageLine("abc-123", " --model sonnet --effort max", true, true),
    "claude --resume abc-123 --model sonnet --effort max --append-system-prompt-file .claude/triage.md",
  );
});

test("the agent view line quotes the folder for the shell", () => {
  assert.equal(agentViewLine("D:\\work\\project", "cmd"), 'claude agents --cwd "D:\\work\\project"');
  assert.equal(agentViewLine("D:\\work\\project", "powershell"), "claude agents --cwd 'D:\\work\\project'");
  assert.equal(agentViewLine("D:\\work\\it's here", "powershell"), "claude agents --cwd 'D:\\work\\it''s here'");
});

test("the update line of the bar", () => {
  assert.equal(CLAUDE_UPDATE_COMMAND, "claude update");
  assert.equal(STATUS_UPDATE_COMMAND, CLAUDE_UPDATE_COMMAND);
});
