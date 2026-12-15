// The info parts of the header of a terminal in the terminal panel of Focus (ticket
// each-terminal-should-have-its-own-header): model, effort and context. No DOM; a test loads this
// file with Node (tests/terminalhead.test.ts). `src/main.ts` joins the parts with " · ".
import { durationText } from "./duration.ts";
import { family } from "./tokens.ts";

/** Claude keeps the prompt cache one hour after the last reply. */
export const CACHE_MS = 60 * 60 * 1000;

/** The fields of the Claude Code session of a pane that the header shows. */
export interface HeadSession {
  model: string | null;
  contextTokens: number | null;
  /** The effort setting of the project or the user; absent from an older host. */
  effort?: string | null;
  /** The name of the session; absent from an older host. */
  name?: string | null;
  /** The title of the chat, as the Chats list shows it; absent from an older host. */
  title?: string | null;
  /** The time of the last reply (RFC 3339); absent from an older host. */
  lastReplyAt?: string | null;
}

/** The chat title for the second header line: none when it is empty or equals the session name. */
export function terminalChatTitle(session: HeadSession | null): string | null {
  const title = session?.title?.trim();
  if (!title || title === session?.name?.trim()) return null;
  return title;
}

/** The counter since the last reply; from one hour the cache of Claude is gone. */
export function replyCounter(sinceMs: number): { text: string; expired: boolean } {
  const text = `last reply ${durationText(sinceMs)} ago`;
  return sinceMs >= CACHE_MS ? { text: `cache expired · ${text}`, expired: true } : { text, expired: false };
}

/**
 * The info parts of a terminal header: the model family, the effort ("effort default" when no
 * setting names one) and the context as "133k tokens", the rounding of the Context row of the side
 * panel. A part without data is left out. Without a session: the one part "no Claude session".
 */
export function terminalHeadText(session: HeadSession | null): string[] {
  if (!session) return ["no Claude session"];
  const parts: string[] = [];
  if (session.model) parts.push(family(session.model));
  parts.push(session.effort || "effort default");
  if (session.contextTokens) parts.push(`${Math.round(session.contextTokens / 1000)}k tokens`);
  return parts;
}
