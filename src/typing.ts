/**
 * The keys that the user types into the terminal of a chat that is in a meeting (ticket typing-sent-by-line).
 * The keys and the lines of Dispatch go to the same prompt of Claude Code: `term.onData` sends
 * both to the terminal, and the Enter of a line sent the user's half sentence with it (2026-11-14,
 * "…some oWorker task-log [work] is"). A note of the Meeting room waits while the user types there.
 * No DOM and no imports, so Node tests the rule.
 */

/** A key within this time counts as typing, also when the prompt is empty again. */
export const TYPING_RECENT_MS = 2000;
/** The screen check looks for this many characters of the end of the typed text. */
export const TYPED_TAIL = 24;

/** What the user typed into the terminal since the last Enter, and the time of the last key (0: none). */
export interface Typed {
  text: string;
  at: number;
}

/**
 * The prompt text after a chunk of keyboard data: a printable character is added, Backspace
 * removes one, Enter, Ctrl+C and Ctrl+U empty it, an escape sequence (an arrow key, Alt with a
 * key, the marks of a bracketed paste) adds nothing. A new line inside a paste is part of the text.
 */
export function typedAfter(text: string, data: string): string {
  let typed = [...text];
  let pasting = false;
  for (let i = 0; i < data.length; i++) {
    const ch = data[i];
    if (ch === "\x1b") {
      const next = data[i + 1];
      if (next === "[") {
        // CSI: parameters, then one final byte from @ to ~.
        let end = i + 2;
        while (end < data.length && !(data.charCodeAt(end) >= 0x40 && data.charCodeAt(end) <= 0x7e)) end++;
        const sequence = data.slice(i, end + 1);
        if (sequence === "\x1b[200~") pasting = true;
        if (sequence === "\x1b[201~") pasting = false;
        i = end;
      } else if (next === "O") {
        i += 2;
      } else if (next !== undefined) {
        i += 1;
      }
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (pasting) typed.push("\n");
      else typed = [];
      continue;
    }
    if (ch === "\x03" || ch === "\x15") {
      typed = [];
      continue;
    }
    if (ch === "\x7f" || ch === "\b") {
      typed.pop();
      continue;
    }
    if (ch < " " && ch !== "\t") continue;
    typed.push(ch);
  }
  return typed.join("");
}

/** The typed line of a chat keeps this many characters: only its first word counts. */
const SUDO_LINE_MAX = 10_000;

/**
 * The typed line of a chat after a chunk of keyboard data, and whether an Enter in the chunk sent a line
 * whose first word is `sudo` (ticket a-message-that-starts-with-sudo-frees-a; `starts_with_sudo` in
 * `core/sudo.rs` has the same rule). A new line in the prompt (Ctrl+J, or a line of a paste) sends nothing.
 */
export function sudoAfter(text: string, data: string): { text: string; sent: boolean } {
  const keys = data.replace(/\n/g, " ");
  let sent = false;
  for (let at = keys.indexOf("\r"); at >= 0 && !sent; at = keys.indexOf("\r", at + 1)) {
    // An Enter empties the text; a line end inside a paste stays in it.
    const enter = typedAfter(text, keys.slice(0, at + 1)) === "";
    sent = enter && /^\s*sudo(?=[\s,:]|$)/i.test(typedAfter(text, keys.slice(0, at)));
  }
  return { text: typedAfter(text, keys).slice(0, SUDO_LINE_MAX), sent };
}

/** The characters of a text without white space and without the side lines of a box. */
function squeeze(text: string): string {
  return text.replace(/[\s│┃]+/g, "");
}

/**
 * The screen shows the end of the typed text. Claude Code wraps a long input over rows, with
 * indentation and maybe inside a word, so the check compares the characters without white space.
 */
export function screenShows(typed: string, screen: readonly string[]): boolean {
  const tail = squeeze(typed).slice(-TYPED_TAIL);
  if (tail === "") return false;
  return squeeze(screen.join("")).includes(tail);
}

/**
 * Whether a line of Dispatch must wait: `types` while a key came within `TYPING_RECENT_MS` or the
 * screen shows the typed text; `free` when nothing stands; `reset` when the typed text is gone from
 * the screen (Claude Code cleared it in a way that the keys did not show): the caller forgets it,
 * and the line goes.
 */
export function typingState(typed: Typed, screen: readonly string[], now: number): "types" | "free" | "reset" {
  if (typed.at > 0 && now - typed.at < TYPING_RECENT_MS) return "types";
  if (typed.text.trim() === "") return "free";
  return screenShows(typed.text, screen) ? "types" : "reset";
}

// The redraws that a poll asks for wait while the user types (ticket dispatch-lags, user decision 1:
// every text box, also a chat box and a terminal).

/** A key within this time counts as typing: a redraw waits. */
export const DRAW_PAUSE_KEY_MS = 1000;
/** A redraw waits at most this long, also when the user goes on typing. */
export const DRAW_PAUSE_MAX_MS = 20_000;
/** A scroll of a ticket list within this time holds a redraw too (ticket tickets-scrolling-issue-i-dont-know-why). */
export const DRAW_PAUSE_SCROLL_MS = 600;
/** With no change, the screens are drawn again after this time: waiting times and signs move on (user decision 2). */
export const DRAW_STALE_MS = 30_000;

/**
 * What the rule looks at: a text box has the keyboard, the time of the last key (0: none), the time the wait began,
 * and the time of the last scroll of a ticket list by the user (0 or absent: none).
 */
export interface DrawState {
  typing: boolean;
  lastKey: number;
  since: number;
  lastScroll?: number;
}

/** Whether a redraw waits now, and how long until the next try (0 when it draws). */
export function drawPause(state: DrawState, now: number): { pause: boolean; wait: number } {
  const waited = now - state.since;
  if (waited >= DRAW_PAUSE_MAX_MS) return { pause: false, wait: 0 };
  // The rest of each hold that is on: a key in a text box, a scroll of a ticket list.
  const sinceKey = now - state.lastKey;
  const keyRest = state.typing && state.lastKey > 0 && sinceKey < DRAW_PAUSE_KEY_MS ? DRAW_PAUSE_KEY_MS - sinceKey : 0;
  const lastScroll = state.lastScroll ?? 0;
  const sinceScroll = now - lastScroll;
  const scrollRest = lastScroll > 0 && sinceScroll < DRAW_PAUSE_SCROLL_MS ? DRAW_PAUSE_SCROLL_MS - sinceScroll : 0;
  const rest = Math.max(keyRest, scrollRest);
  if (rest <= 0) return { pause: false, wait: 0 };
  return { pause: true, wait: Math.min(rest, DRAW_PAUSE_MAX_MS - waited) };
}
