// The lines that the window types into a terminal to start Claude Code, and the line that updates
// it (ticket the-option-files-and-the-terminal-start). Each flag of this file stands in `FLAGS` of
// src-tauri/src/core/claude/mod.rs; the test `the_list_names_each_flag_of_the_calls` holds it. No
// imports, so a test can load this file with Node (tests/claude.test.ts).

/** The line that the window gives the user to update Claude Code. */
export const CLAUDE_UPDATE_COMMAND = "claude update";

/** The line of the agent view: only the background sessions of `project`, quoted for `shell`. */
export function agentViewLine(project: string, shell: string): string {
  const folder = shell === "cmd" ? `"${project}"` : `'${project.replace(/'/g, "''")}'`;
  return `claude agents --cwd ${folder}`;
}
