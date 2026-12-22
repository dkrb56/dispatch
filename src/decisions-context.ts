// The texts at the top of the Decisions window (tickets decisions-context and decisions-tldr): the
// user's words of the brief, the Goal of the plan, and the TL;DR of the plan in plain words. No
// imports and no access to the page, so a test can load this file with Node
// (tests/decisions-context.test.ts). main.ts renders the blocks.

/** One text block of the window: its label and its lines. */
export interface ContextBlock {
  label: string;
  lines: string[];
}

/** The parts of a task that the window shows; `task_list` gives them. */
export interface ContextSource {
  words?: string[];
  goal?: string[];
  tldr?: string[];
}

/** One part of a formatted text: a kind and its text (a field has a label and a value). */
export type TextPart =
  | { kind: "gap" }
  | { kind: "heading"; text: string }
  | { kind: "field"; label: string; value: string }
  | { kind: "number"; mark: string; text: string }
  | { kind: "bullet"; text: string }
  | { kind: "text"; text: string };

/** Sorts each line into one kind of part, for the look of the texts of the window. */
export function formatLines(lines: string[]): TextPart[] {
  return lines.map((raw): TextPart => {
    const line = raw.trim();
    if (line === "") return { kind: "gap" };
    const bullet = /^(?:[-*•])\s+(.*)$/.exec(line);
    if (bullet) return { kind: "bullet", text: bullet[1] };
    const number = /^(\d+[.)])\s+(.*)$/.exec(line);
    if (number) return { kind: "number", mark: number[1], text: number[2] };
    if (line.endsWith(":") && line.split(/\s+/).length <= 5) {
      return { kind: "heading", text: line.slice(0, -1).trim() };
    }
    const field = /^([\p{L}\p{N}][\p{L}\p{N} ]*?):\s+(\S.*)$/u.exec(line);
    if (field && field[1].trim().split(/\s+/).length <= 4) {
      return { kind: "field", label: field[1].trim(), value: field[2] };
    }
    return { kind: "text", text: line };
  });
}

/**
 * Takes the lines that are the path of a pasted picture out of the user's words (ticket
 * clickable-image-instead-of-image-path). The other lines stay in order; empty lines at the end go.
 */
export function wordPictures(lines: string[]): { lines: string[]; pictures: string[] } {
  const kept: string[] = [];
  const pictures: string[] = [];
  for (const raw of lines) {
    const line = raw.trim().replace(/^(["`])(.*)\1$/, "$2").trim();
    if (/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(line) && /\.(?:png|jpe?g|gif|webp|bmp)$/i.test(line)) pictures.push(line);
    else kept.push(raw);
  }
  while (kept.length > 0 && kept[kept.length - 1].trim() === "") kept.pop();
  return { lines: kept, pictures };
}

/** The label above the TL;DR of the plan (decision 3 of the plan decisions-tldr). */
export const TLDR_LABEL = "TL;DR";

/** The blocks of the scrolling box: "Your words" and "Goal of the plan", without the empty ones. */
export function contextBlocks(info: ContextSource | null | undefined): ContextBlock[] {
  const blocks: ContextBlock[] = [
    { label: "Your words", lines: info?.words ?? [] },
    { label: "Goal of the plan", lines: info?.goal ?? [] },
  ];
  return blocks.filter((block) => block.lines.length > 0);
}

/** The TL;DR block under the box, or null when the plan has no TL;DR (a plan from before the rule). */
export function tldrBlock(info: ContextSource | null | undefined): ContextBlock | null {
  const lines = info?.tldr ?? [];
  return lines.length > 0 ? { label: TLDR_LABEL, lines } : null;
}

/**
 * The line under the options of a decision that says where its recommended option comes from
 * (ticket a-recommended-option-shows-where-it, user decision 3). `guess` is on when night mode waits
 * for it. An option without the field (an older host) gives the empty text: no line. A plan can call a
 * decision "Decided:" without an answer of the user: only the source `ticket` shows such an answer
 * (ticket revise-a-plan-must-not-show-a-decision, user decision 3).
 */
export function sourceLine(option: { choice?: string; source?: string; sourceNote?: string } | undefined): { text: string; guess: boolean } {
  const source = option?.source;
  if (source === undefined) return { text: "", guess: false };
  if (source !== "ticket" && /^Decided:/i.test(option?.choice?.trim() ?? "")) return { text: "The plan calls this decided, but it holds no answer of yours. Check it.", guess: true };
  const note = option?.sourceNote?.trim() ?? "";
  const from = (label: string) => ({ text: note ? `${label}: ${note}` : label, guess: false });
  switch (source) {
    case "measurement":
      return from("From a measurement");
    case "reference":
      return from("From what the project copies");
    case "ticket":
      return from("From your words in the ticket");
    case "guess":
      return { text: "A guess of the planner. Night mode waits for your click.", guess: true };
    default:
      return { text: "The plan does not say where this comes from. Night mode waits for your click.", guess: true };
  }
}
