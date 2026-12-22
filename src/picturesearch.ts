// The search for a picture that a report names without a folder (ticket
// why-is-image-not-found-starminer-project). The host looks in the whole project in the background;
// the page asks for the state while its window is open and stops the search when the window closes.
// The Pictures window, Ticket details and the viewer use the same loop and the same words. No
// import apart from types, so Node loads this file for the tests.

import type { RunPictures } from "./archive";

/** The reply of `picture_search`: the state of the search now. */
export interface PictureSearchReply<F> extends RunPictures<F> {
  unavailable: string[];
  /** The host has read each folder. */
  done: boolean;
}

/** The state of the search for a missing name; `unknown` when the search failed (an older host, a lost link). */
export type SearchState = "looking" | "done" | "unknown";

/** The time between two calls of one search. */
export const SEARCH_EVERY_MS = 500;

/** What the loop of one search needs from its window. */
export interface PictureSearch<F> {
  /** Calls `picture_search`, with `stop` to end the search. */
  ask: (stop: boolean) => Promise<PictureSearchReply<F>>;
  /** True while the window of the search is open and still shows the same thing. */
  isOpen: () => boolean;
  wait: (ms: number) => Promise<unknown>;
  /** Gets each new state; the reply is null when the call failed. */
  onChange: (reply: PictureSearchReply<F> | null, state: SearchState) => void;
}

/**
 * Asks the host again and again until the search is done or the window is closed. There is never
 * more than one call open, so a stop cannot overtake the call that starts the search.
 */
export async function searchPictures<F>({ ask, isOpen, wait, onChange }: PictureSearch<F>): Promise<void> {
  let shown = "";
  let started = false;
  while (isOpen()) {
    let reply: PictureSearchReply<F>;
    started = true;
    try {
      reply = await ask(false);
    } catch {
      if (isOpen()) onChange(null, "unknown");
      return;
    }
    const now = `${reply.found.length} ${reply.unavailable.length} ${reply.done}`;
    if (isOpen() && now !== shown) {
      shown = now;
      onChange(reply, reply.done ? "done" : "looking");
    }
    if (reply.done) return;
    if (isOpen()) await wait(SEARCH_EVERY_MS);
  }
  if (started) await ask(true).catch(() => undefined);
}

/** True for a name without a folder: only such a name gets the search in the whole project. */
export function isBareName(name: string): boolean {
  return !/[\\/]/.test(name);
}

/** The pictures of a run after a reply of the search: the names that it found or that Git LFS keeps elsewhere leave `missing`. */
export function withFound<F>(run: RunPictures<F>, reply: RunPictures<F>): RunPictures<F> {
  const found = reply.found.filter((item) => run.missing.includes(item.name));
  const unavailable = (reply.unavailable ?? []).filter((name) => run.missing.includes(name));
  const gone = new Set([...found.map((item) => item.name), ...unavailable]);
  return {
    found: [...run.found, ...found],
    missing: run.missing.filter((name) => !gone.has(name)),
    unavailable: [...(run.unavailable ?? []), ...unavailable],
  };
}

/** The line for a picture that is not there, with the reason as far as Dispatch knows it. */
export function missingPictureLine(name: string, state: SearchState): string {
  if (!isBareName(name)) return `Not found: ${name}. The report gives this place, but no file is there.`;
  if (state === "looking") return `Not in the usual folders: ${name}. Dispatch looks in the whole project until you close this window…`;
  if (state === "done") return `Not found: ${name}. No file with this name is in the project, its work folders or the task branch: the worker did not save it, or it is deleted.`;
  return `Not found: ${name}`;
}
