// The lines that the window types into a terminal to start Claude Code, and the line that updates
// it (ticket the-option-files-and-the-terminal-start). Each flag of this file stands in `FLAGS` of
// src-tauri/src/core/claude/mod.rs; the test `the_list_names_each_flag_of_the_calls` holds it. No
// imports, so a test can load this file with Node (tests/claude.test.ts).

/** The line that the window gives the user to update Claude Code. */
export const CLAUDE_UPDATE_COMMAND = "claude update";

/** The options of Claude Code for a choice. */
export function choiceFlags(choice: { model: string; effort: string }): string {
  return (choice.model ? ` --model ${choice.model}` : "") + (choice.effort ? ` --effort ${choice.effort}` : "");
}

/**
 * The line that starts triage: it continues the chat `resume`, or starts a new chat when it is
 * null. `flags` holds the options of the choice, `named` gives a new chat a fixed name and `role`
 * gives the chat the triage role.
 */
export function triageLine(resume: string | null, flags: string, named: boolean, role: boolean): string {
  // Claude Code reads the triage role from this file when the session starts.
  const roleText = role ? " --append-system-prompt-file .claude/triage.md" : "";
  // A setting of the project gives a new triage chat a fixed name.
  const name = named ? " --name Triage" : "";
  return (resume !== null ? `claude --resume ${resume}${flags}` : `claude${flags}${name}`) + roleText;
}

/** The line of the agent view: only the background sessions of `project`, quoted for `shell`. */
export function agentViewLine(project: string, shell: string): string {
  const folder = shell === "cmd" ? `"${project}"` : `'${project.replace(/'/g, "''")}'`;
  return `claude agents --cwd ${folder}`;
}
