// The automatic replies that go out once per report (ticket a-send-that-failed-can-go-out-again): the
// answer of night mode and the Continue after a merge. The mark stands from the send on, also while
// the reply waits in the queue and after Take back. Only a send that failed takes the mark away: then
// the reply is due again one minute later, with no limit of tries.
// Memory only, no imports and no access to the page, so a test can load this file with Node
// (tests/sendonce.test.ts). main.ts gives the keys and the times.

/** The time from a failed send to the next one (user decision 1). */
export const RETRY_AFTER_MS = 60_000;

/** The marks of the sends, by a key that holds the task and the time of its report. */
export class SendOnce {
  /** null: the reply is handled. A time: its last send failed then. */
  private readonly sends = new Map<string, number | null>();

  /**
   * Whether the reply may go out now. After a failure it also needs a task read and a worker read that
   * began later: a call whose connection was lost can still have started the run.
   */
  due(key: string, now: number, reads: { tasks: number; workers: number }): boolean {
    const failed = this.sends.get(key);
    if (failed === undefined) return true;
    return failed !== null && now - failed >= RETRY_AFTER_MS && reads.tasks > failed && reads.workers > failed;
  }

  /** The reply is handled: it goes out now, or the user answers. */
  mark(key: string): void {
    this.sends.set(key, null);
  }

  /** The send of the reply failed at `now`. */
  failed(key: string, now: number): void {
    this.sends.set(key, now);
  }
}
