// The rules of a terminal of Dispatch: what a joined window sends to it, what a pane does when it
// attaches again, its output on Windows, the terminals that show, and the record of its last output.
// No imports of the page, so a test can load this file with Node (tests/terminalrules.test.ts).

/**
 * A report of the terminal: the answer of xterm.js to a query of the program (cursor position,
 * device attributes, status, mode, window size, colours) or a focus report. The owner window
 * answers each query; a joined window does not send these, else the program gets each answer twice
 * and Claude Code takes the second one as typed text. Keys, arrows and pastes are no reports.
 */
export function isTerminalReport(data: string): boolean {
  return /^\x1b\[(\d+;\d+R|[?>=]?[\d;]*c|\d*n|[IO]|\??[\d;]*\$y|[\d;]*t)$/.test(data) || /^\x1b[P\]][\s\S]*(\x07|\x1b\\)$/.test(data);
}

/** What a pane does after `pty_spawn` of a running terminal of a host. */
export type AttachAction = "none" | "resize" | "repaint";

/**
 * `reply` is the size that the running terminal kept; a new terminal, the local app and an older
 * host reply nothing. Another size: the terminal takes the size of the pane, and the program draws
 * again. `fresh` says that the terminal of the pane has just been made: it shows nothing of the
 * program, the host sends only the output that the window missed, and the program writes only the
 * cells that it thinks changed, so the same size needs a full redraw (typing-is-still-broken).
 * A reconnect keeps its screen and gets the missed output.
 */
export function afterAttach(reply: { cols: number; rows: number } | null | undefined, cols: number, rows: number, fresh: boolean): AttachAction {
  if (!reply) return "none";
  if (reply.cols !== cols || reply.rows !== rows) return "resize";
  return fresh ? "repaint" : "none";
}

/**
 * The terminals of one host that the window shows on its screen (ticket
 * the-host-sends-live-output-only-for): the host sends live output only for these. A hidden pane
 * is out, and a minimized window (`pageShown` false) shows none (user decisions 1 and 3). The ids
 * are sorted, so the same panes give the same list.
 */
export function liveTerminals(panes: Iterable<{ id: string; shown: boolean }>, pageShown: boolean): string[] {
  if (!pageShown) return [];
  return [...panes].filter((pane) => pane.shown).map((pane) => pane.id).sort();
}

/** A folder of Windows: a drive letter (`E:\`, `c:/`) or a share (`\\server`). */
export function isWindowsPath(path: string | null | undefined): boolean {
  return !!path && /^([A-Za-z]:[\\/]|\\\\)/.test(path);
}

/**
 * The output of a terminal as the window writes it (on-a-host-project-starminer-in-this-case). The
 * console of some Windows hosts sends SI (0x0F) and counts it as one printed column, then writes the
 * next typed letter relative to that column (`\b` + letter); xterm prints nothing for SI, so the
 * letter covers the space after the prompt mark and Backspace misses it. On Windows the window
 * prints a space for SI. A Mac keeps SI: there it only switches the character set back.
 */
export function hostOutput(data: string, windows: boolean): string {
  return windows && data.includes("\x0f") ? data.replace(/\x0f/g, " ") : data;
}

/** The two sizes of a full redraw: one column away from the size, then the size again. */
export function repaintSizes(cols: number, rows: number): [{ cols: number; rows: number }, { cols: number; rows: number }] {
  return [{ cols: cols > 2 ? cols - 1 : cols + 1, rows }, { cols, rows }];
}

/** One thing that happened in a terminal: its output, a key that the window sent, or a new size. */
export interface TrailEntry {
  at: number;
  kind: "out" | "key" | "size";
  data: string;
}

/** The newest entries of a terminal, for the record that the user can save (typing-is-still-broken). */
export interface Trail {
  entries: TrailEntry[];
  chars: number;
}

/** The characters that the trail of one terminal keeps. */
export const TRAIL_CHARS = 128_000;

/** Adds an entry. Past a quarter over the limit the oldest entries go, so most calls only append. */
export function addToTrail(trail: Trail, entry: TrailEntry, limit = TRAIL_CHARS): void {
  trail.entries.push(entry);
  trail.chars += entry.data.length;
  if (trail.chars <= limit * 1.25) return;
  let drop = 0;
  while (drop < trail.entries.length - 1 && trail.chars > limit) trail.chars -= trail.entries[drop++].data.length;
  trail.entries.splice(0, drop);
}
