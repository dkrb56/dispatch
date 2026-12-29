// The refusal of a merge whose gate command failed (ticket merge-fail-list): the merge card shows the
// first line, one line per failed check of the gate log, and a row that opens the whole log. The
// worker script writes the refusal; this file only reads its text. No imports and no access to the
// page, so a test can load this file with Node (tests/mergefail.test.ts).

/** A gate refusal of the worker script, read from the error text of a merge click. */
export interface GateRefusal {
  /** The exit code of the gate command. */
  code: number;
  /** The gate command. */
  gate: string;
  /** The path of the gate log, as the script names it. */
  log: string;
  /** The last lines of the log that the script gave (40 at most), without trailing empty lines. */
  tail: string[];
  /** The folder with the copy of the gate output and of the files the gate wrote; empty from an older host. */
  copy: string;
  /** The message of git when Dispatch could not undo the merge; else empty. */
  undo: string;
  /** The sentence about the missing session log (ticket a-failed-gate-of-a-task-without-a); else empty. */
  missing: string;
}

/** One line of the list on the card: the text to show and the whole line for the tooltip. */
export interface FailLine {
  text: string;
  full: string;
}

/** A longer line is cut, so one check does not fill the card (user decision 3 of the plan). */
export const FAIL_CUT = 200;

// The undo sentence after `).` comes only when Dispatch could not undo the merge (ticket
// a-failed-merge-gate-undoes-the-merge). The sentence about the missing session log comes before it
// (ticket a-failed-gate-of-a-task-without-a).
const HEAD =
  /the gate command failed with exit code (-?\d+), so nothing was merged \((.*)\)\.( The file \.claude\\state\\session-log names the log .*?so the gate had no log of this task to write into\.)?(?: Dispatch could not undo the merge, so the project folder still has the open merge: (.*)\. Run git merge --abort there\.)? Its last 40 lines:\s*$/;
const LOG_MARK = "; the log is ";
const COPY_MARK = "; the copy is ";

/**
 * The parts of a gate refusal, or null for every other text (a dirty checkout, a conflict, the
 * checkout on another branch). The gate command may contain `;` and `)`, so the last mark wins.
 */
export function gateRefusal(error: string): GateRefusal | null {
  const lines = error.split(/\r?\n/);
  const head = lines.findIndex((line) => HEAD.test(line));
  if (head < 0) return null;
  const match = HEAD.exec(lines[head])!;
  let inner = match[2];
  const copyAt = inner.lastIndexOf(COPY_MARK);
  const copy = copyAt < 0 ? "" : inner.slice(copyAt + COPY_MARK.length);
  if (copyAt >= 0) inner = inner.slice(0, copyAt);
  const at = inner.lastIndexOf(LOG_MARK);
  if (at < 0) return null;
  const tail = lines.slice(head + 1);
  while (tail.length > 0 && tail[tail.length - 1].trim() === "") tail.pop();
  return { code: Number(match[1]), gate: inner.slice(0, at), log: inner.slice(at + LOG_MARK.length), tail, copy, undo: match[4] ?? "", missing: (match[3] ?? "").trim() };
}

/**
 * The first line of the card for a gate refusal: the exit code, and that nothing was merged; when
 * Dispatch could not undo the merge, the sentence that says so with the message of git.
 */
export function refusalHeadline(refusal: GateRefusal): string {
  const head = `refused: the gate command failed with exit code ${refusal.code}, so nothing was merged.`;
  const full = refusal.missing ? `${head} ${refusal.missing}` : head;
  if (!refusal.undo) return full;
  return `${full} Dispatch could not undo the merge, so the project folder still has the open merge: ${refusal.undo}. Run git merge --abort there.`;
}

/** A line cut at `FAIL_CUT` characters, with the whole line kept. */
function cut(line: string): FailLine {
  const full = line.trim();
  return { text: full.length > FAIL_CUT ? `${full.slice(0, FAIL_CUT - 1)}…` : full, full };
}

/**
 * The failed checks of a log tail (user decision 1 of the plan): each line with the whole word
 * `FAIL` in capital letters, in order; a line that is only `FAIL` is the verdict and stays out.
 * Without such a line, one line with the last line of the log (user decision 2).
 */
export function failLines(tail: readonly string[]): FailLine[] {
  const failed = tail.filter((line) => /\bFAIL\b/.test(line) && line.trim() !== "FAIL").map(cut);
  if (failed.length > 0) return failed;
  const last = [...tail].reverse().find((line) => line.trim() !== "");
  return [cut(last === undefined ? "No line of the log says FAIL, and the log has no lines." : `No line of the log says FAIL. Its last line: ${last.trim()}`)];
}

/**
 * True when the only failed check of a log tail is the `fresh` line (ticket
 * auto-merge-keep-finish-order-and-re-gate): the base moved after the gate run, and a new gate run on
 * the merged code repairs it. A tail without a FAIL line gives false.
 */
export function freshOnly(tail: readonly string[]): boolean {
  const lines = failLines(tail);
  return lines.length > 0 && lines.every((line) => /^fresh: FAIL\b/.test(line.full));
}

/**
 * The words of the re-gate reply (user decision 3), with the name of the base branch. The earlier
 * choice of checks holds for the new gate run (ticket a-repeated-check-takes-the-same-tests-as).
 * Files from the merge or a project rule do not count (ticket the-re-gate-message-says-which-files-do).
 */
export function regateText(base: string): string {
  return (
    `${base} changed after your gate. Run build, tests and nettest.ps1 -Gate again on the merged code, then commit. ` +
    "The choice of checks that the user already gave for this task still holds. Run the same checks. " +
    "Do not ask for the choice again. Keep it under ## Check result of your report, and call it the earlier choice. " +
    "Two exceptions: no earlier choice exists, or the list of files that the task changed is different now. " +
    `Files that you add only because of the merge of ${base} or because of a rule of the project ` +
    "(for example a change log entry or your session log) do not count as a different list: the earlier choice then still holds. " +
    "A code file that you edit yourself does count, also when the merge made the edit necessary."
  );
}

/** The line of the task card while a new gate run takes the earlier choice of checks. */
export const EARLIER_CHOICE = "Checks again with your earlier choice";

/** The file name of a log path with `\` or `/`. */
export function logName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** The start of the mark of a message from the Merge card (ticket a-task-card-that-waits-for-merge-has-a). */
export const MERGE_MESSAGE = "The user sent a message from the Merge card";

/** The mark of a message that the user typed on the Merge card of `task`. */
export function mergeMessageLine(task: string, text: string): string {
  return `${MERGE_MESSAGE} of ${task} in Dispatch: ${text}`;
}

/** True for the mark of a message from the Merge card. */
export function isMergeMessage(line: string): boolean {
  return line.startsWith(MERGE_MESSAGE);
}

/** The line of the card after a message from the Merge card went out, until the report changes. */
export function mergeMessageSent(time: string, text: string): string {
  return `Your message went to the worker at ${time}: ${text}`;
}

/** The placeholder of the message box of the Merge card. */
export const MERGE_MESSAGE_PLACEHOLDER = "A message to the worker, for example what to fix before the next Merge";

/** The tip of the Send button of the Merge card. */
export const MERGE_MESSAGE_TIP = "Send these words to the worker word for word; it starts a new run with them";

/** The parts of the refusal of a failed check-again command (ticket after-main-changed-a-script-checks-a). */
export interface CheckAgainRefusal {
  code: number;
  command: string;
  log: string;
  tail: string[];
}

const CHECK_AGAIN_HEAD = /the check-again command failed with exit code (-?\d+), so nothing was merged \((.*)\)\. Its last 40 lines:\s*$/;

/**
 * The parts of the refusal of a merge whose check-again command failed, or null for every other text.
 * The command may contain `;` and `)`, so the last mark wins, as in `gateRefusal`.
 */
export function checkAgainRefusal(error: string): CheckAgainRefusal | null {
  const lines = error.split(/\r?\n/);
  const head = lines.findIndex((line) => CHECK_AGAIN_HEAD.test(line));
  if (head < 0) return null;
  const match = CHECK_AGAIN_HEAD.exec(lines[head])!;
  const at = match[2].lastIndexOf(LOG_MARK);
  if (at < 0) return null;
  const tail = lines.slice(head + 1);
  while (tail.length > 0 && tail[tail.length - 1].trim() === "") tail.pop();
  return { code: Number(match[1]), command: match[2].slice(0, at), log: match[2].slice(at + LOG_MARK.length), tail };
}

/** The first line of the card for a failed check-again command. */
export function checkAgainHeadline(base: string, refusal: CheckAgainRefusal): string {
  return `refused: ${base} changed, and a check command failed with exit code ${refusal.code}, so nothing was merged.`;
}

/** The most lines, and the most characters of all lines, that the worker gets: a reply is one argument of a command line. */
const WORKER_LINES = 20;
const WORKER_CHARS = 3000;
/** A longer command is cut in the message to the worker. */
const COMMAND_CUT = 1000;

/** The last lines of the output, oldest first: no empty line, no color code, each cut at `FAIL_CUT`. */
export function lastLines(tail: readonly string[]): string[] {
  const lines = tail
    .map((line) => cut(line.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/[\u0000-\u001f\u007f]/g, " ")).text)
    .filter((line) => line !== "")
    .slice(-WORKER_LINES);
  const size = () => lines.join(" / ").length;
  while (lines.length > 1 && size() > WORKER_CHARS) lines.shift();
  return lines;
}

/**
 * The words of the follow-up for the work run after a failed check-again command: the command, its exit
 * code, its log and its last lines. In one line and without double quotes, as `reply` sends it.
 */
export function checkAgainText(base: string, refusal: CheckAgainRefusal): string {
  const command = refusal.command.length > COMMAND_CUT ? `${refusal.command.slice(0, COMMAND_CUT - 1)}…` : refusal.command;
  const lines = lastLines(refusal.tail);
  const output = lines.length > 0 ? `Its last lines: ${lines.join(" / ")}.` : "It gave no output.";
  return (
    `${base} changed after your gate, and Dispatch ran the check commands of the project on the merged code. ` +
    `One command failed with exit code ${refusal.code}, so nothing was merged: ${command} (the whole output is in ${refusal.log}). ${output} ` +
    `Dispatch brings the newer commits of ${base} into the task branch with this message. Find the cause, repair it on the task branch, and run this command again until it passes. ` +
    "Then commit, and write the report again with state: done. When the cause is not in the work of this task, ask the user under ## Questions."
  ).replace(/"/g, "'");
}

/** The start of the mark of this follow-up: no click of the user made it. */
const CHECK_AGAIN = "Dispatch sent a failed check by itself";

/** Whether the mark of a reply is that of the follow-up after a failed check-again command. */
export function isCheckAgain(line: string): boolean {
  return line.startsWith(CHECK_AGAIN);
}

/** The mark of the reply with the failed command. */
export function checkAgainLine(task: string, base: string, command: string): string {
  return `${CHECK_AGAIN} to ${task}: ${base} changed after its gate, and this check command failed on the merged code: ${command}. The work run repairs it; the merge runs again after its new report.`;
}

/** How often the work run of one task gets a failed gate command with "Fully autonomous" on, until the task merges (user decision 2). */
export const GATE_FAILED_MOST = 3;

/**
 * Whether a failed gate command goes back to the work run with "Fully autonomous" on (ticket
 * fully-autonomous-merges-every-finished). Not when only `fresh` failed, because the request for a new gate run
 * repairs that. Not when the merge is still open in the project folder, because only the user can end it. Not
 * after `GATE_FAILED_MOST` messages (`sent`): then the task waits for the user.
 */
export function gateGoesBack(refusal: GateRefusal, sent: number): boolean {
  return !refusal.undo && !freshOnly(refusal.tail) && sent < GATE_FAILED_MOST;
}

/**
 * The words of the follow-up for the work run after a failed gate command: the command, its exit code, its
 * log, its last lines and the sentence about a missing session log. In one line and without double quotes,
 * as `checkAgainText`.
 */
export function gateFailedText(base: string, refusal: GateRefusal): string {
  const command = refusal.gate.length > COMMAND_CUT ? `${refusal.gate.slice(0, COMMAND_CUT - 1)}…` : refusal.gate;
  const lines = lastLines(refusal.tail);
  const output = lines.length > 0 ? `Its last lines: ${lines.join(" / ")}.` : "It gave no output.";
  const missing = refusal.missing ? `${refusal.missing.replace(/\s+/g, " ").slice(0, COMMAND_CUT)} ` : "";
  return (
    `Dispatch ran the merge test of the project on the code of this task joined with ${base}. ` +
    `The test failed with exit code ${refusal.code}, so nothing was merged: ${command} (the whole output is in ${refusal.log}). ${missing}${output} ` +
    `Dispatch brings the newer commits of ${base} into the task branch with this message. Find the cause, repair it on the task branch, and run this command again until it passes. ` +
    "Then commit, and write the report again with state: done. When the cause is not in the work of this task, ask the user under ## Questions."
  ).replace(/"/g, "'");
}

/** The start of the mark of this follow-up: no click of the user made it. */
const GATE_FAILED = "Dispatch sent a failed merge test by itself";

/** Whether the mark of a reply is that of the follow-up after a failed gate command. */
export function isGateFailed(line: string): boolean {
  return line.startsWith(GATE_FAILED);
}

/** The mark of the reply with the failed gate command. */
export function gateFailedLine(task: string, base: string, command: string): string {
  return `${GATE_FAILED} to ${task}: this command failed on its code joined with ${base}: ${command}. The work run repairs it; the merge runs again after its new report.`;
}

/**
 * The parts of the refusal of a task whose joined test failed (ticket dispatch-starts-the-groups-and-the-cards):
 * Dispatch tested several finished tasks together, and this one is the task that broke the test.
 */
export interface GroupRefusal extends CheckAgainRefusal {
  /** The ids of the tasks that were in the failed test with it; empty: it failed alone. */
  others: string[];
}

const GROUP_HEAD = /the group check failed with exit code (-?\d+), so \S+ was not merged \((.*)\)\. Tested together with: (.*)\. Its last 40 lines:\s*$/;

/** The parts of the refusal of a failed joined test, or null for every other text; the command as in `checkAgainRefusal`. */
export function groupRefusal(error: string): GroupRefusal | null {
  const lines = error.split(/\r?\n/);
  const head = lines.findIndex((line) => GROUP_HEAD.test(line));
  if (head < 0) return null;
  const match = GROUP_HEAD.exec(lines[head])!;
  const at = match[2].lastIndexOf(LOG_MARK);
  if (at < 0) return null;
  const tail = lines.slice(head + 1);
  while (tail.length > 0 && tail[tail.length - 1].trim() === "") tail.pop();
  const others = match[3] === "no other task" ? [] : match[3].split(", ").filter(Boolean);
  return { code: Number(match[1]), command: match[2].slice(0, at), log: match[2].slice(at + LOG_MARK.length), tail, others };
}

/**
 * The same refusal with all tasks of the group test in place of the ones of the last test: the worker script
 * names only the tasks of the smaller test that found the bad task, but the user reads the whole group.
 */
export function groupRefusedWith(error: string, others: readonly string[]): string {
  const mark = "Tested together with: ";
  const lines = error.split("\n");
  const head = lines.findIndex((line) => GROUP_HEAD.test(line));
  if (head < 0 || others.length === 0) return error;
  const end = lines[head].endsWith("\r") ? "\r" : "";
  lines[head] = `${lines[head].slice(0, lines[head].lastIndexOf(mark) + mark.length)}${others.join(", ")}. Its last 40 lines:${end}`;
  return lines.join("\n");
}

/** The first line of the card for a failed joined test. */
export function groupHeadline(base: string, refusal: GroupRefusal): string {
  return `refused: the joined test failed with exit code ${refusal.code}, so this task is not in ${base}.`;
}

/** The line of the card with the tasks of the failed test; `titles` in the order of the test. */
export function groupTestedWith(titles: readonly string[]): string {
  return titles.length > 0 ? `Tested together with: ${titles.join(", ")}.` : "Tested alone, after the other tasks.";
}

/**
 * The words of the follow-up for the work run of the task that broke the joined test: the command, its exit
 * code, the other tasks, the log and its last lines. In one line and without double quotes, as `checkAgainText`.
 */
export function groupText(base: string, refusal: GroupRefusal): string {
  const command = refusal.command.length > COMMAND_CUT ? `${refusal.command.slice(0, COMMAND_CUT - 1)}…` : refusal.command;
  const lines = lastLines(refusal.tail);
  const output = lines.length > 0 ? `Its last lines: ${lines.join(" / ")}.` : "It gave no output.";
  const others = refusal.others.length > 0 ? `This task failed the test together with: ${refusal.others.join(", ")}.` : `This task failed the test alone on ${base}.`;
  return (
    `Dispatch tested the joined code of several finished tasks on ${base}, and this task broke the test. ${others} ` +
    `The command failed with exit code ${refusal.code}, so this task was not merged: ${command} (the whole output is in ${refusal.log}). ${output} ` +
    `Dispatch brings the newer commits of ${base} into the task branch with this message. Find the cause, repair it on the task branch, and run this command again until it passes. ` +
    "Then commit, and write the report again with state: done. When the cause is not in the work of this task, ask the user under ## Questions."
  ).replace(/"/g, "'");
}

/** The line of the card of a task whose group could not run at all, with the reason in the words of the worker script (user decision 2). */
export function groupAloneText(reason: string): string {
  const first = reason.split(/\r?\n/)[0].trim().replace(/^refused: /, "").replace(/\.$/, "");
  return `Dispatch merges the finished tasks one at a time now, because they could not merge together: ${first}.`;
}

/** The start of the mark of this follow-up: no click of the user made it. */
const GROUP_FAILED = "Dispatch sent a failed joined test by itself";

/** Whether the mark of a reply is that of the follow-up after a failed joined test. */
export function isGroupFailed(line: string): boolean {
  return line.startsWith(GROUP_FAILED);
}

/** The mark of the reply with the failed joined test. */
export function groupFailedLine(task: string, base: string, command: string): string {
  return `${GROUP_FAILED} to ${task}: this command failed on the joined code of several finished tasks, and ${task} broke it: ${command}. The work run repairs it; Dispatch merges it into ${base} after its new report.`;
}
