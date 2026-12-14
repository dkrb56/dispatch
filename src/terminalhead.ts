// The info parts of the header of a terminal in the terminal panel of Focus (ticket
// each-terminal-should-have-its-own-header): model, effort and context. No DOM; a test loads this
// file with Node (tests/terminalhead.test.ts). `src/main.ts` joins the parts with " · ".
import { family } from "./tokens.ts";

/** The fields of the Claude Code session of a pane that the header shows. */
export interface HeadSession {
  model: string | null;
  contextTokens: number | null;
  /** The effort setting of the project or the user; absent from an older host. */
  effort?: string | null;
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
