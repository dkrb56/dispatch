// The task reads of one poll round of the window (ticket the-window-sends-one-task-read-for-each):
// the side panel and the views ask for the same project in one round, and only the first caller
// sends a task_list; a later caller of the round takes the same reply and the start time of that
// read. A read without a round (a read after a click, a start read) always sends. No import apart
// from types, so Node loads this file for the tests.

/** The read that a round holds for one project: the reply and the time the read began. */
export interface RoundRead<T> {
  reply: Promise<T>;
  readAt: number;
}

/** One poll round: the project key and the read of the round for it. It lives for one round only. */
export type ReadRound<T> = Map<string, RoundRead<T>>;

/** A read that a caller gets: `joined` when an earlier caller of the round sent it. */
export interface TakenRead<T> extends RoundRead<T> {
  joined: boolean;
}

/** A new, empty round. */
export function newRound<T>(): ReadRound<T> {
  return new Map();
}

/**
 * The read of `key`: with a round, the first caller sends and puts its read into the round, and a
 * later caller gets the same reply and start time; without a round, each call sends. A failed read
 * reaches each caller of the round like a reply.
 */
export function roundRead<T>(round: ReadRound<T> | undefined, key: string, send: () => Promise<T>, now: () => number = Date.now): TakenRead<T> {
  const held = round?.get(key);
  if (held) return { reply: held.reply, readAt: held.readAt, joined: true };
  const readAt = now();
  let reply: Promise<T>;
  try {
    reply = send();
  } catch (error) {
    reply = Promise.reject(error);
  }
  round?.set(key, { reply, readAt });
  return { reply, readAt, joined: false };
}
