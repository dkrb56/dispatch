// The status rules of a triage session (ticket shell-status-free): when triage is free, and the line
// above the message box of the Chat view. No imports and no access to the page, so a test can load
// this file with Node (tests/pending.test.ts).

/**
 * Triage is free for a message of the user (ticket shell-status-free): its turn ended (`idle`), or
 * its turn ended and only a command that it started in the background runs (`shell`). `busy`, a
 * status at a prompt (`waiting`), an unknown status and no session are not free.
 */
export function triageFree(status: string | null): boolean {
  return status === "idle" || status === "shell";
}

/**
 * The line above the message box for a session that runs and has no open question: nothing while
 * triage is free or without a status, "Triage works…" during a turn, and for a status at a prompt
 * that triage waits in the terminal.
 */
export function statusLine(status: string | null): string {
  if (!status || triageFree(status)) return "";
  if (status === "busy") return "Triage works…";
  return `Triage waits for you in the terminal (${status}).`;
}
