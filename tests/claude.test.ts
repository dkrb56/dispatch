// Tests of the lines that the window types into a terminal to start Claude Code (src/claude.ts,
// ticket the-option-files-and-the-terminal-start). The expected texts are the lines of src/main.ts
// and src/status.ts before the move, letter for letter. Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentViewLine, CLAUDE_UPDATE_COMMAND } from "../src/claude.ts";
import { CLAUDE_UPDATE_COMMAND as STATUS_UPDATE_COMMAND } from "../src/status.ts";

test("the agent view line quotes the folder for the shell", () => {
  assert.equal(agentViewLine("D:\\work\\project", "cmd"), 'claude agents --cwd "D:\\work\\project"');
  assert.equal(agentViewLine("D:\\work\\project", "powershell"), "claude agents --cwd 'D:\\work\\project'");
  assert.equal(agentViewLine("D:\\work\\it's here", "powershell"), "claude agents --cwd 'D:\\work\\it''s here'");
});

test("the update line of the bar", () => {
  assert.equal(CLAUDE_UPDATE_COMMAND, "claude update");
  assert.equal(STATUS_UPDATE_COMMAND, CLAUDE_UPDATE_COMMAND);
});
