// Why the work run of an approved task cannot start yet (ticket task-wait-reason): another work run
// edits the project, or a file of the task has uncommitted changes (ticket leftover-files-block-tasks:
// the other changes of the project hold nothing). One short line for the closed task row
// and the full text for its tooltip, the open card and the Decisions footer.
// No imports and no access to the page, so a test can load this file with Node
// (tests/waitreason.test.ts). main.ts gives the facts, because only it knows the workers.

/** What holds the work run of a task back. */
export interface WaitFacts {
  /** The task whose work run edits the project now, or null. */
  editing: string | null;
  /**
   * The lines of `git status --porcelain` that touch a file of this task (ticket
   * leftover-files-block-tasks). The other changes of the project do not hold it.
   */
  dirty: readonly string[];
  /** The task whose branch Dispatch merges now (ticket task-branches), or null. */
  merging?: string | null;
  /** "Merge folder" is on (ticket new-tasks-and-answers-start-while-a): a merge holds only its own task. */
  mergeFolder?: boolean;
  /** With "Merge folder" on: the running merge is the one of this task, and `merging` names it. */
  ownMerge?: boolean;
  /** The other task whose branch the main checkout is on, with the note why Dispatch did not switch back. */
  checkout?: { task: string; branch: string; base: string; note: string } | null;
  /** The other task that uses the work folder of the project now (ticket work-run-in-the-work-folder), or null. */
  folder?: string | null;
  /**
   * With several work folders, all of them in use: the tasks that use them (ticket
   * the-page-lets-more-than-one-work-run), or null.
   */
  folders?: readonly string[] | null;
  /**
   * The running pipeline tasks that use the limit of pipeline work runs, and the limit (ticket
   * pipeline-tickets-use-at-most-a-set), or null. Only the start of a work run waits for it.
   */
  pipeline?: { tasks: readonly string[]; limit: number } | null;
  /** The scheduled full run of every check runs in the project now (ticket scheduled-full-run-of-all-checks). */
  fullRun?: boolean;
  /**
   * For an answer: the other task whose approved plan starts first, because it has the mark "First"
   * (`nextStep`), or null.
   */
  approval?: string | null;
  /**
   * For the merge of a finished task: the title of the task that checks again after a merge and merges first, and the
   * clock time at which the wait ends at the latest (ticket a-task-that-repeats-its-gate-holds-the), or null.
   */
  mergeHold?: { title: string; until: string } | null;
  /** For an answer: the reply is the Continue that Dispatch sends by itself after the merges (ticket a-task-that-waits-for-the-merge-of). */
  autoContinue?: boolean;
  /** For the Queue view: the reply asks for a new check after another merge (ticket a-queue-view-shows-the-order-of-all). */
  regate?: boolean;
}

/**
 * The facts with the label of each task in place of its name, for a text that the user reads (ticket
 * no-task-ids-in-the-texts-that-the-user). The rules take the facts with the names.
 */
export function namedFacts(facts: WaitFacts, label: (name: string) => string): WaitFacts {
  const named = { ...facts };
  if (facts.editing) named.editing = label(facts.editing);
  if (facts.merging) named.merging = label(facts.merging);
  if (facts.folder) named.folder = label(facts.folder);
  if (facts.approval) named.approval = label(facts.approval);
  if (facts.folders) named.folders = facts.folders.map(label);
  if (facts.pipeline) named.pipeline = { ...facts.pipeline, tasks: facts.pipeline.tasks.map(label) };
  if (facts.checkout) named.checkout = { ...facts.checkout, task: label(facts.checkout.task) };
  return named;
}

/** The names as `a`, `a and b` or `a, b and c`. */
function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The merge that holds the work run or the reply of the task, or null: with "Merge folder" on only its own (`mergeHolder` of workstart.ts). */
export function holdingMerge(facts: WaitFacts): string | null {
  return !facts.mergeFolder || facts.ownMerge ? (facts.merging ?? null) : null;
}

/** The reason in two lengths. */
export interface WaitReason {
  /** One line for the task row, 12 words at most. */
  short: string;
  /** The full text, with the first five changed files. */
  full: string;
}

/**
 * The reason, or null when nothing holds the work run back. A merge comes first (it holds the main
 * checkout and runs its gate there), then all work folders in use (ticket the-page-lets-more-than-one-work-run), then the limit of
 * pipeline work runs (ticket pipeline-tickets-use-at-most-a-set), then the work folder that
 * another task uses (ticket work-run-in-the-work-folder), then the running work run. With "Merge folder" on the
 * merge of another task gives no reason (ticket new-tasks-and-answers-start-while-a).
 */
export function waitReason(facts: WaitFacts): WaitReason | null {
  const merge = holdingMerge(facts);
  if (merge) {
    return {
      short: `Waits for the merge of ${merge}.`,
      full: `Its work run starts when the merge of ${merge} ends.`,
    };
  }
  if (facts.folders && facts.folders.length > 0) {
    const names = joinNames(facts.folders);
    return {
      short: `Waits for a work folder: ${names} use them.`,
      full: `Its work run starts when a work folder is free. All work folders of the project are in use: ${names}.`,
    };
  }
  if (facts.pipeline && facts.pipeline.tasks.length > 0) {
    const { tasks, limit } = facts.pipeline;
    const names = joinNames(tasks);
    const use = tasks.length === 1 ? "uses" : "use";
    return {
      short: `Waits for a pipeline slot: ${names} ${use} the limit of ${limit}.`,
      full: `Its work run starts when a pipeline work run ends. Pipeline tickets may use ${limit} work ${limit === 1 ? "folder" : "folders"} at a time, and ${names} ${use} ${limit === 1 ? "it" : "them"} now. Other tasks start in the free folders.`,
    };
  }
  if (facts.folder) {
    return {
      short: `Waits for the work folder, which ${facts.folder} uses.`,
      full: `Its work run starts when the work run of ${facts.folder} ends and the work folder is free.`,
    };
  }
  if (facts.editing) {
    return {
      short: `Waits for the work run of ${facts.editing}.`,
      full: `Its work run starts when the work run of ${facts.editing} ends.`,
    };
  }
  if (facts.checkout) {
    const { task, branch, base, note } = facts.checkout;
    return {
      short: `Waits for the checkout on the branch of ${task}.`,
      full: `Its work run starts when Dispatch switches the checkout back from ${branch} to ${base}.${note ? ` Dispatch waits for this:\n${note}` : ""}`,
    };
  }
  const dirty = facts.dirty;
  if (dirty.length > 0) {
    return {
      short: `Waits for ${dirty.length} changed ${dirty.length === 1 ? "file" : "files"} of this task.`,
      full: `Its work run starts once these changes in files of this task are committed, stashed or undone:\n${dirty.slice(0, 5).join("\n")}${dirty.length > 5 ? "\n…" : ""}`,
    };
  }
  return null;
}

/**
 * Why a reply of the user to a worker waits in the queue (ticket an-answer-waits-in-the-queue-while):
 * answers, a Confirm of a check result or a Continue that came while the checkout was on the branch of
 * another task. The order of the holds of `approvePlans` and `nextStep` (merge, full run of
 * the checks, work folders, work run, checkout, the approval of the first task), with texts
 * about the reply. The Continue that Dispatch sends by itself (`autoContinue`) gets texts about Continue. Uncommitted changes hold
 * no reply. With "Merge folder" on only the merge of this task holds it, and the text names the merge
 * folder (ticket new-tasks-and-answers-start-while-a). Null when nothing holds it: it goes out at the next poll.
 */
export function answerWait(facts: WaitFacts): WaitReason | null {
  const waits = facts.regate ? "The check after a merge waits" : facts.autoContinue ? "Continue waits" : "Your answers wait";
  const goes = facts.regate ? "The worker runs its check again" : facts.autoContinue ? "Dispatch sends Continue to the worker" : "Your answers go to the worker";
  const merge = holdingMerge(facts);
  if (merge && facts.ownMerge) {
    return {
      // With the folder in it, the line about the check would have more than 12 words.
      short: `${waits} for its merge${facts.regate ? "" : " in the merge folder"}.`,
      full: `${goes} when the merge of this task in the merge folder ends.`,
    };
  }
  if (merge) {
    return {
      short: `${waits} for the merge of ${merge}.`,
      full: `${goes} when the merge of ${merge} ends.`,
    };
  }
  if (facts.fullRun) {
    return {
      short: `${waits} for the full run of all checks.`,
      full: `${goes} when the scheduled full run of all checks of the project ends.`,
    };
  }
  // With several work folders an answer goes out in any free folder (ticket
  // a-waiting-answer-goes-out-in-any-free), so it waits only while other tasks use all of them.
  if (facts.folders && facts.folders.length > 0) {
    const names = joinNames(facts.folders);
    return {
      short: `${waits}: ${names} use all work folders.`,
      full: `${goes} when a work folder is free. All work folders of the project are in use: ${names}.`,
    };
  }
  if (facts.folder) {
    return {
      short: `${waits} for the work folder, which ${facts.folder} uses.`,
      full: `${goes} when the work run of ${facts.folder} ends and the work folder is free.`,
    };
  }
  if (facts.editing) {
    return {
      short: `${waits} for the work run of ${facts.editing}.`,
      full: `${goes} when the work run of ${facts.editing} ends and the checkout is back on the base.`,
    };
  }
  if (facts.checkout) {
    const { task, branch, base, note } = facts.checkout;
    return {
      short: `${waits} for the checkout on the branch of ${task}.`,
      full: `${goes} when Dispatch switches the checkout back from ${branch} (the branch of ${task}) to ${base}.${note ? ` Dispatch waits for this:\n${note}` : ""}`,
    };
  }
  if (facts.approval) {
    return {
      short: `${waits}: the approved plan of ${facts.approval} starts first.`,
      full: `The plan of ${facts.approval} stands above this ${facts.autoContinue ? "Continue" : "reply"} in the queue, so its work run starts first. Then ${facts.regate ? "the worker runs its check again" : facts.autoContinue ? goes : "your answers go to the worker"}.`,
    };
  }
  return null;
}

/**
 * Why the merge of a finished task waits (ticket a-queue-view-shows-the-order-of-all): another merge, the full
 * run of the checks, the task that checks again after a merge, or the work folders. With "Merge folder" on a merge waits for no work folder. Null when
 * only the turn holds it.
 */
export function mergeTurnWait(facts: WaitFacts): WaitReason | null {
  if (facts.merging) return { short: `Its merge waits for the merge of ${facts.merging}.`, full: `Dispatch merges one task at a time: this merge starts when the merge of ${facts.merging} ends.` };
  if (facts.fullRun) return { short: "Its merge waits for the full run of all checks.", full: "Its merge starts when the scheduled full run of all checks of the project ends." };
  if (facts.mergeHold) {
    const { title, until } = facts.mergeHold;
    return { short: `Its merge waits for ${title}, until ${until} at the latest.`, full: `${title} had to check again after another merge, so it merges first. Dispatch waits for it until ${until} at the latest.` };
  }
  if (facts.mergeFolder) return null;
  const users = facts.folders && facts.folders.length > 0 ? facts.folders : facts.folder ? [facts.folder] : facts.editing ? [facts.editing] : [];
  if (users.length === 0) return null;
  const names = joinNames(users);
  return { short: `Its merge waits for a work folder: ${names} ${users.length === 1 ? "uses it" : "use them"}.`, full: `Its merge starts when a work folder is free. In use now: ${names}.` };
}

/** Why a task waits that nothing else holds: its turn after the task before it in the order, or the next look of Dispatch. */
export function turnWait(before: string | null): WaitReason {
  if (before === null) return { short: "Goes on at the next check of Dispatch.", full: "Nothing holds this task. Dispatch looks every few seconds and takes it then." };
  return { short: `Waits for its turn after ${before}.`, full: `${before} comes before this task in the order of Dispatch.` };
}

/** A task whose work run goes on when other tasks are merged. */
export function mergesWait(titles: readonly string[]): WaitReason {
  const names = joinNames(titles);
  return { short: `Waits for the merge of ${names}.`, full: `Dispatch tells the worker to go on when ${names} ${titles.length === 1 ? "is" : "are"} merged.` };
}

/** What a task does in the work folder that it uses now. */
export type FolderWork = "start" | "work" | "held" | "regate" | "merge" | "checks";

/** The use of a work folder now, in one line. */
export function folderWorkText(work: FolderWork): string {
  switch (work) {
    case "start":
      return "Its work run starts now.";
    case "work":
      return "Its work run works now.";
    case "held":
      return "Its work run stopped at a connection error and keeps its place.";
    case "regate":
      return "Its check runs again, because another task was merged after its first check.";
    case "merge":
      return "Its merge runs now, with the check before it.";
    case "checks":
      return "Its picked checks run now.";
  }
}
