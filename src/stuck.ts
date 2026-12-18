// A run that hangs on a background command (ticket 1-2): the worker ended its turn to wait for the
// end notice of a background command, and for 30 minutes neither the command's output file nor
// the transcript changed. The host gives the command as `stuck` of the worker; the card head says
// "Stuck" and the open card offers "Stop the command" (`worker_stop_command`) and "Stop the run".
// No access to the page, so a test can load this file with Node (tests/stuck.test.ts).
import { durationText } from "./duration.ts";

/** The background command that a hung run waits on, as `worker_list` gives it. */
export interface StuckWait {
  /** The id of the background task in Claude Code. */
  task: string;
  /** The first line of the command. */
  command: string;
  /** The output file of the command; null when the transcript does not name it. */
  output: string | null;
  /** The last write of the transcript, in milliseconds since 1970. */
  since: number;
}

/** The status of the card head of a stuck run: "Stuck: waits 9 h 39 min on a background command". */
export function stuckStatus(since: number, now: number): string {
  return `Stuck: waits ${durationText(now - since)} on a background command`;
}

/** The first worker of a task that works and waits on a hung background command. */
export function stuckWorker<W extends { state: string | null; stuck?: StuckWait | null }>(workers: readonly W[]): (W & { stuck: StuckWait }) | undefined {
  return workers.find((worker): worker is W & { stuck: StuckWait } => worker.state === "working" && !!worker.stuck);
}
