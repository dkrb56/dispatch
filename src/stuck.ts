// A run that hangs on a background command (ticket 1-2): the worker ended its turn to wait for the
// end notice of a background command, and for 30 minutes neither the command's output file nor
// the transcript changed. When the command did no work in that time, the host gives it as `stuck` of
// the worker; the card head says "Stuck" and the open card offers "Stop the command"
// (`worker_stop_command`); "Stop the task" of the Stop row stands above it. When a command still used processor time, the host
// gives it as `quiet`; the card counts as working (ticket a-working-test-no-longer-shows-as-stuck).
// No access to the page, so a test can load this file with Node (tests/stuck.test.ts).
import { durationText } from "./duration.ts";

/** The background command that a quiet run waits on, as `worker_list` gives it. */
export interface StuckWait {
  /** The id of the background task in Claude Code. */
  task: string;
  /** The words of the worker for the command; null without them, absent from an older host. */
  description?: string | null;
  /** The whole command, 2,000 characters at most; an older host gives its first line. */
  command: string;
  /** The output file of the command; null when the transcript does not name it. */
  output: string | null;
  /** The last write of the transcript, in milliseconds since 1970. */
  since: number;
  /** The start of the command, in milliseconds since 1970; absent from an older host. */
  started?: number;
  /** The measured time of the last run of the same command in ms; null without one, absent from an older host. */
  last?: number | null;
}

/** The status of the card head of a stuck run: "Stuck: waits 9 h 39 min on a background command". */
export function stuckStatus(since: number, now: number): string {
  return `Stuck: waits ${durationText(now - since)} on a background command`;
}

/** The status of the card head of a quiet run whose command still works: "Quiet for 33 min, still working". */
export function quietStatus(since: number, now: number): string {
  return `Quiet for ${durationText(now - since)}, still working`;
}

/** A longer command gets a short name; the limit of `shortName` in queuetimes.ts, so no place cuts it again. */
const NAME_CUT = 60;

/** Whether the worker gave the command no description: then its name is the command itself. */
export function bareWait(wait: StuckWait): boolean {
  return !wait.description?.trim();
}

/** The name of the command on the card: the description of the worker, else the first line of the command, cut. */
export function waitName(wait: StuckWait): string {
  if (!bareWait(wait)) return wait.description!.trim();
  const line = wait.command.trim().split(/\r?\n/)[0];
  if (line.length <= NAME_CUT) return line;
  const space = line.lastIndexOf(" ", NAME_CUT - 1);
  return `${line.slice(0, space >= NAME_CUT / 2 ? space : NAME_CUT - 1).trimEnd()}…`;
}

/** The line below "Stop the task": what ends, and what stays. */
export function stopTaskLine(run: "plan run" | "work run"): string {
  return run === "work run" ? "Ends the work. The changes so far stay. Resume starts it again." : "Ends the planning. Resume starts it again.";
}

/** The line below "Stop the command". */
export const STOP_COMMAND_LINE = "Ends this command. The worker continues without its result.";

/** The first worker of a task that works and waits on a quiet background command that still works. */
export function quietWorker<W extends { state: string | null; quiet?: StuckWait | null }>(workers: readonly W[]): (W & { quiet: StuckWait }) | undefined {
  return workers.find((worker): worker is W & { quiet: StuckWait } => worker.state === "working" && !!worker.quiet);
}

/**
 * The first worker of a task whose turn ended while a background command runs, before the wait counts
 * as quiet or stuck (ticket the-task-card-shows-when-a-long-test-can).
 */
export function waitingWorker<W extends { state: string | null; waits?: StuckWait | null }>(workers: readonly W[]): (W & { waits: StuckWait }) | undefined {
  return workers.find((worker): worker is W & { waits: StuckWait } => worker.state === "working" && !!worker.waits);
}

/** The first worker of a task that works and waits on a hung background command. */
export function stuckWorker<W extends { state: string | null; stuck?: StuckWait | null }>(workers: readonly W[]): (W & { stuck: StuckWait }) | undefined {
  return workers.find((worker): worker is W & { stuck: StuckWait } => worker.state === "working" && !!worker.stuck);
}
