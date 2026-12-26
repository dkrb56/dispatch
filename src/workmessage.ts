// The box of the card of a working task (ticket the-card-of-a-working-task-has-a-box): the words of the user go
// into the run while it works (`worker_message` of the host), and the run reads them at its next step.
// The board keeps one message per task (`SharedMessage`). It waits until the run read it (`takenAt`), or it came
// back with a reason (`back`): then its words stand in the box again, and the task does not merge by itself.
import type { SharedMessage } from "./shared";

/**
 * Where the words of the box go: into the run that works, to the ended run as a reply, or into the box
 * "Send back" of a plan that waits for the user. Null: no box.
 */
export type MessagePlace = "run" | "reply" | "reject" | null;

/**
 * The place of the words. `live`: the state of the run now, or null when no run works. A run at a permission
 * prompt gets no words: a key there would answer it. After the end of the run, only words that came back have a box.
 */
export function messagePlace(facts: { live: "working" | "blocked" | null; message: SharedMessage | null; planWaits: boolean }): MessagePlace {
  if (facts.live === "working") return "run";
  if (facts.live === "blocked" || facts.message?.back === undefined) return null;
  return facts.planWaits ? "reject" : "reply";
}

/** The automatic merge waits: the run did not read the words yet, or they came back. */
export function holdsMerge(message: SharedMessage | null | undefined): boolean {
  return !!message && message.takenAt === undefined;
}

/** The message still waits for the run: the host can say more. */
export function messageWaits(message: SharedMessage | null | undefined): message is SharedMessage {
  return holdsMerge(message) && message?.back === undefined;
}

/** The words that came back in front of what the user wrote since. */
export function withWords(words: string, draft: string): string {
  return draft.trim() === "" ? words : `${words}\n${draft}`;
}

/** A line of the row; `reason`: why the words came back. */
export type MessageLine = { text: string; reason: boolean };

/**
 * The lines above the box. `job`: the run that works now, or null. `clock` writes a time. `draft`: the box holds words. `merges`:
 * Dispatch merges this project by itself, so the card says that the words hold the merge.
 */
export function messageLines(facts: { message: SharedMessage | null; job: string | null; place: MessagePlace; blocked: boolean; draft: boolean; merges: boolean; clock: (at: number) => string }): MessageLine[] {
  const { message, clock } = facts;
  const lines: MessageLine[] = [];
  if (message?.back !== undefined) {
    lines.push({ text: `Your words came back: ${message.back}${facts.place === "reject" ? " They stand in the box above \"Send back\"." : ""}`, reason: true });
  } else if (message && message.takenAt === undefined) {
    lines.push({ text: `Sent at ${clock(message.at)}, waits until the run reads it: ${message.text}`, reason: false });
  } else if (message?.takenAt !== undefined && message.job === facts.job) {
    lines.push({ text: `The run read your words at ${clock(message.takenAt)}: ${message.text}`, reason: false });
  }
  if (facts.merges && holdsMerge(message)) lines.push({ text: holdLine(message), reason: false });
  if (facts.blocked && facts.draft && message?.back === undefined) lines.push({ text: "Your words stay here. Answer the permission first, then send them.", reason: false });
  return lines;
}

/** The line of the card and of the Merge card while words hold the automatic merge, or an empty text. */
export function holdLine(message: SharedMessage | null | undefined): string {
  if (!holdsMerge(message)) return "";
  if (messageWaits(message)) return "The task does not merge by itself before the run read your words.";
  return "The task does not merge by itself until you send your words again or empty the box.";
}

/** Why words did not go out, from the error of the host. */
export function messageRefusal(error: unknown): string {
  const text = String(error).replace(/^Error: /, "").trim();
  if (text.startsWith("unknown command")) return "The Dispatch on the computer of this project is too old for this. Update it there.";
  return text;
}

/** The reason of words that the run did not read before its end. */
export const RUN_ENDED = "The run ended before it could read your words.";

export const MESSAGE_PLACEHOLDER = "Your own words to the run, for example what to do after a stopped command";
export const MESSAGE_TIP = "Send these words to the run word for word. It reads them at its next step";
export const MESSAGE_WAIT_TIP = "The run did not read your last words yet";
