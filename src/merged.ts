// A task branch that the user merged with git outside Dispatch (ticket merged-outside): the task read
// writes the merge line `outside <what> <time>` into the branch file, where `<what>` is the short
// hash of the merge commit, `fast-forward` or `same-changes`. This file gives the words of the
// branch row and the rule that takes an old merge refusal from the card.
// No imports and no access to the page, so a test can load this file with Node (tests/merged.test.ts).

/** The parts of a merge line: who merged, by what, and when. Null for an empty or unknown line. */
export function mergeParts(merge: string): { by: "dispatch" | "outside"; what: string; time: string } | null {
  const match = /^(done|outside)\s+(\S+)\s*(.*)$/.exec(merge.trim());
  if (!match) return null;
  return { by: match[1] === "done" ? "dispatch" : "outside", what: match[2], time: match[3].trim() };
}

/** What a merge did, in words: by a merge commit, a fast-forward, or the same changes. */
function byWhat(what: string): string {
  if (what === "fast-forward") return "fast-forward, no merge commit";
  if (what === "same-changes") return "its changes are in the base (squash or rebase)";
  return `merge commit ${what}`;
}

/**
 * The state of a merged branch for the branch row of the open card. The merge of Dispatch keeps its
 * words (`merged <sha> <time>`); an outside merge says so and names by what.
 */
export function mergedWords(merge: string): string {
  const parts = mergeParts(merge);
  if (!parts || parts.by === "dispatch") return `merged ${merge.replace(/^done\s*/, "")}`;
  return ["merged outside Dispatch", byWhat(parts.what), parts.time].filter(Boolean).join(" · ");
}

/**
 * The push line of the branch file after a merge with "Push after the merge" (ticket simpler-process)
 * in the words of the branch row: `pushed <remote>/<branch> <time>`, `failed <reason>` or
 * `no-upstream`. `failed` marks a push that did not reach the remote. Null for an empty value.
 */
export function pushWords(push: string): { words: string; failed: boolean } | null {
  const value = push.trim();
  if (!value) return null;
  const pushed = /^pushed\s+(\S+)/.exec(value);
  if (pushed) return { words: `pushed to ${pushed[1]}`, failed: false };
  if (value === "no-upstream") return { words: "no upstream branch, not pushed", failed: false };
  const failed = /^failed\s*(.*)$/.exec(value);
  return { words: `push failed: ${failed ? failed[1] : value}`, failed: true };
}

/** What the merge card knows about "Auto-merge finished tasks" for one task. */
export interface AutoMergeFacts {
  /** The switch of the project, with Task branches on. */
  on: boolean;
  /** The project has a gate command. */
  gate: boolean;
  /** The report of the task says done. */
  done: boolean;
  /** The automatic merge was tried for this report. */
  tried: boolean;
  /** The checkout is on the branch of the task, or the files of the task have uncommitted changes. */
  held: boolean;
  /** The other task that uses the work folder of the project now (ticket merge-in-the-work-folder), or null. */
  folder: string | null;
  /**
   * With several work folders, all of them in use: the tasks that use them (ticket
   * the-page-lets-more-than-one-work-run); absent or empty while a folder is free.
   */
  folders?: readonly string[];
  /**
   * "Merge folder" is on (ticket a-work-folder-that-only-merges): the merge runs in the merge folder,
   * and `folder` holds only a task of a refusal; absent or false without it.
   */
  mergeFolder?: boolean;
  /**
   * The last merge stopped on a conflict in a file (ticket a-finished-task-whose-merge-has-a):
   * `joining` when Dispatch sent the follow-up for this report, `again` when the follow-up for the
   * same commits went out for an earlier report; absent without a conflict.
   */
  conflict?: "joining" | "again";
  /**
   * The title of the task that checks again after a merge and merges first, and the clock time at which the wait ends
   * at the latest (ticket a-task-that-repeats-its-gate-holds-the); null or absent without one.
   */
  hold?: { title: string; until: string } | null;
  /**
   * The clock time of the Merge click that still holds for the next report (ticket
   * the-merge-click-on-a-judge-file-task); absent or empty without one.
   */
  clicked?: string;
  /**
   * The switch "Fully autonomous" is on (ticket fully-autonomous-merges-every-finished): the note names it
   * in place of "Auto-merge"; absent or false without it.
   */
  autonomous?: boolean;
  /** The last merge stopped halfway; without `tried` its one new try still comes; absent or false without one. */
  halfway?: boolean;
}

/**
 * Whether Dispatch merges a task no more by itself for this report. `tried`: this window tried it. `aborted`: a merge
 * of it stopped halfway and Dispatch undid it (ticket title-auto-merge-left-the-main-checkout, user decision 3): the
 * user reads the reason on the card and clicks Merge. With "Fully autonomous" on, such a merge gets one new try
 * for the report (ticket fully-autonomous-merges-every-finished); `again`: that try was made.
 */
export function mergeTriedNow(facts: { tried: boolean; aborted: boolean; autonomous: boolean; again: boolean }): boolean {
  return facts.autonomous && facts.aborted ? facts.again : facts.tried || facts.aborted;
}

/** The sentence of a Merge click that still holds after a refusal that was only `fresh`; empty without a click. */
export function clickHolds(clicked: string | undefined): string {
  return clicked ? `Your Merge click of ${clicked} still holds.` : "";
}

/** The names as `a`, `a and b` or `a, b and c`. */
function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The sentence of the merge card about the automatic merge (ticket
 * create-project-settings-option-to-auto), or an empty text with the switch off. With "Fully autonomous" on it
 * names that switch, and says that a merge that stopped halfway gets its new try.
 */
export function autoMergeNote(facts: AutoMergeFacts, base: string): string {
  if (!facts.on) return "";
  const name = facts.autonomous ? "Fully autonomous" : "Auto-merge";
  if (!facts.gate) return "Auto-merge needs a gate command, so this branch waits for your Merge click.";
  if (!facts.done) return `${name} takes only a done report, so this branch waits for your Merge click.`;
  if (facts.tried && facts.conflict === "joining") return `The merge had a conflict. Dispatch asked the task to join ${base} into its branch; ${facts.autonomous ? name : "auto-merge"} tries again after its new report.`;
  if (facts.tried && facts.conflict === "again") return `The merge still has a conflict after the task joined ${base}. Answer the task with a follow-up, or join the branch yourself.`;
  if (facts.tried) return "The automatic merge did not go through. Fix the cause, or click Merge.";
  // The merge still comes: first the click that holds, then what the merge waits for.
  const click = (facts.clicked ? `${clickHolds(facts.clicked)} ` : "") + (facts.halfway ? "The last merge stopped halfway, so Dispatch tries it one more time. " : "");
  if (facts.hold) return `${click}${name} waits for ${facts.hold.title}, which had to check again after another merge and merges first. It waits until ${facts.hold.until} at the latest.${facts.held ? "" : " A click on Merge works now."}`;
  if (facts.folders && facts.folders.length > 0) return `${click}${name} waits for a work folder: ${joinNames(facts.folders)} use them. It tries again when one is free.`;
  if (facts.mergeFolder && facts.folder) return `${click}${name} waits for a folder that ${facts.folder} uses, and tries again when it is free.`;
  if (facts.folder) return `${click}${name} waits for the work folder, which ${facts.folder} uses, and tries again when it is free.`;
  if (facts.held) return `${click}${name} waits until the checkout is on ${base} and the files of this task have no uncommitted changes.`;
  if (facts.mergeFolder) return `${click}${name} starts in the merge folder when no other merge runs in this project.`;
  return `${click}${name} starts when no other work runs in this project.`;
}

/** The facts of a task that decide whether Dispatch offers its Merge (ticket 1). */
export interface MergeOfferFacts {
  /** The `state` line of its report, or undefined without a report. */
  report: string | undefined;
  /** The task was stopped. */
  stopped: boolean;
  /** An answer of the user waits in the queue for its worker. */
  queued: boolean;
  /** An answer of the user goes to its worker now. */
  sending: boolean;
}

/**
 * Merge only a finished work run (ticket 1): a report that says done, and no answer of the user in
 * the queue or on its way. A stopped task keeps its Merge (user decision 1 of ticket 1).
 */
export function mergeOffered(facts: MergeOfferFacts): boolean {
  if (facts.stopped) return true;
  if (facts.queued || facts.sending) return false;
  return facts.report === "done";
}

/** The texts of the merge verb of the worker script: a refusal of the Merge button. */
const MERGE_REFUSALS = [
  /the checkout has uncommitted changes; commit or stash them first/,
  /the checkout has uncommitted changes in files that the branch changes; commit, stash or undo them first/,
  /the gate command failed with exit code -?\d+, so nothing was merged/,
  /the check-again command failed with exit code -?\d+, so nothing was merged/,
  /the group check failed with exit code -?\d+, so \S+ was not merged/,
  /does not apply; nothing was merged/,
  /git could not merge /,
  /git could not commit the merge/,
  /is merged already/,
  /not on the base/,
  /the checkout has an unfinished merge/,
  /does not exist; the task had no work run/,
  /the work folder of this project is in use/,
  /the work folder \d+ of this project is in use/,
  /the merge folder of this project is (?:in use|blocked)/,
  /all \d+ work folders of this project are in use/,
  /would be overwritten by the merge; commit, stash or undo/,
];

/**
 * Whether an error text is a refusal of the Merge button (ticket the-old-merge-refusal-shows-under-stop):
 * the Stop row of a new run drops it, because it is about the old commits.
 */
export function isMergeRefusal(error: string): boolean {
  return MERGE_REFUSALS.some((text) => text.test(error));
}

/** The refusal of a merge that conflicts with the base in a file, with one file per line after it. */
const CONFLICT_REFUSAL = /does not apply; nothing was merged\. Conflicts in:([\s\S]*)$/;

/**
 * The files of a merge refusal for a conflict with the base (ticket a-finished-task-whose-merge-has-a),
 * or null for any other text. A refusal for conflict markers in task files is no such conflict.
 */
export function conflictFiles(error: string): string[] | null {
  const match = CONFLICT_REFUSAL.exec(error);
  if (!match) return null;
  const files = match[1].split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return files.length > 0 ? files : null;
}

/** The commits of the base and of the task branch at a merge refusal. */
export interface CommitPair {
  base: string;
  branch: string;
}

/**
 * The files for the conflict follow-up (ticket a-finished-task-whose-merge-has-a): the files of a
 * conflict refusal when no follow-up went out for the same pair of base and branch commits, else
 * null. So a join that did not happen sends nothing a second time.
 */
export function conflictFollowUp(error: string, pair: CommitPair, sent: CommitPair | undefined): string[] | null {
  const files = conflictFiles(error);
  if (!files) return null;
  if (sent && sent.base === pair.base && sent.branch === pair.branch) return null;
  return files;
}

/** The start of the mark of a queued conflict follow-up: no click of the user made it. */
export const CONFLICT_FOLLOW_UP = "Dispatch sent a conflict follow-up by itself";

/** Whether the mark of a reply is that of the conflict follow-up. */
export function isConflictFollowUp(line: string): boolean {
  return line.startsWith(CONFLICT_FOLLOW_UP);
}

/** The words of the conflict follow-up for the work run, with the base and the files. */
export function conflictFollowUpText(base: string, files: readonly string[]): string {
  return `The merge into ${base} stopped: these files changed on both sides: ${files.join(", ")}. Join ${base} into the task branch as the note after this message says. Keep the intent of both sides, and commit the merge on the task branch. Then write the report again with state: done, and name the joined files. When the two sides want different results for the same thing, ask the user under ## Questions.`;
}

/** The mark of the reply of the conflict follow-up. */
export function conflictFollowUpLine(task: string, base: string, files: readonly string[]): string {
  return `${CONFLICT_FOLLOW_UP} to ${task}: its merge into ${base} had a conflict in ${files.join(", ")}. The work run joins ${base} into its branch; the merge runs again after its new report.`;
}

/** The refusal of uncommitted changes of an older host, which a commit or a stash ends. */
const UNCOMMITTED = /the checkout has uncommitted changes; commit or stash them first/;

/** The refusal of uncommitted changes in files that the branch changes (ticket leftover-files-block-tasks). */
const UNCOMMITTED_TASK = /the checkout has uncommitted changes in files that the branch changes; commit, stash or undo them first/;

/**
 * Whether an old refusal of the Merge button goes from the card (user decision 3 of the plan): every
 * merge refusal when the branch is merged (in Dispatch or outside), and the refusal of uncommitted
 * changes also when the changes are gone. A gate or conflict refusal stays until the next click.
 * `dirty` holds the lines of `git status --porcelain` that touch the files of the task (ticket
 * leftover-files-block-tasks), or the whole project from an older host. For the old refusal an
 * untracked file (`??`) does not count, because that merge verb looks at tracked files only; the
 * new one counts every line. Any other error of a card stays.
 */
export function refusalGoes(error: string, facts: { merged: boolean; dirty: readonly string[] }): boolean {
  if (!MERGE_REFUSALS.some((text) => text.test(error))) return false;
  if (facts.merged) return true;
  if (UNCOMMITTED_TASK.test(error)) return facts.dirty.every((line) => line.trim() === "");
  return UNCOMMITTED.test(error) && facts.dirty.every((line) => line.startsWith("??") || line.trim() === "");
}

/** A refusal of Approve, of the plan card or of the merge for a missing file (ticket merge-issue). */
const NO_PLAN = /\bno plan at /;
const NO_BRANCH_FILE = /\bhas no branch file\b/;

/**
 * Whether an old refusal for a missing file goes from the card (ticket merge-issue): "no plan at …"
 * when the task read finds the plan again, "… has no branch file" when it finds the branch file
 * again. Any other error gives false here.
 */
export function missingFileGone(error: string, facts: { plan: boolean; branchFile: boolean }): boolean {
  if (NO_PLAN.test(error)) return facts.plan;
  if (NO_BRANCH_FILE.test(error)) return facts.branchFile;
  return false;
}
