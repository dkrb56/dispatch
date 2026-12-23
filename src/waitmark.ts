// The one reader of a wait of the worker script (ticket dispatch-knows-a-wait-by-a-fixed-word): a
// refusal that ends by itself starts with `refused [wait:<kind> <task> …]: `, and the window reads that
// mark and not the sentence. The kinds of the script: `folder`, `merge`, `run`, `branch` and `check`;
// a kind that the window does not know is a wait too.

/** A refusal that ends by itself: what holds the task, and the tasks that hold it. */
export interface Wait {
  kind: string;
  tasks: string[];
}

/** The first line that starts with `refused`, with the kind and the tasks of its mark. The output of a failed gate comes after it. */
const REFUSED = /^refused(?: \[wait:([^\s\]]+)([^\]\n]*)\])?:.*$/m;

/** The wait that an error text of the worker script or a result of a group names, or null when it does not end by itself. */
export function waitOf(text: string): Wait | null {
  const line = REFUSED.exec(text);
  if (line?.[1]) return { kind: line[1], tasks: line[2].split(" ").filter(Boolean) };
  // The group result of an older script has no `refused`.
  return sentenceWait(line ? line[0] : text);
}

/** The text for the user: without the mark, word for word else. */
export function withoutMark(text: string): string {
  const line = REFUSED.exec(text);
  if (!line?.[1]) return text;
  return text.slice(0, line.index) + line[0].replace(/^refused \[[^\]]*\]/, "refused") + text.slice(line.index + line[0].length);
}

/**
 * The tasks whose work folder holds the next try for 60 s; empty for a pause that names no work folder
 * (a branch, a git command, a kind that the window does not know). Null for a merge: the poll sees its end.
 */
export function pauseOf(wait: Wait): string[] | null {
  if (wait.kind === "merge") return null;
  return wait.kind === "folder" ? wait.tasks : [];
}

/**
 * The wait of a script without marks: a project keeps its old script until Apply in Setup pipeline. A
 * new sentence needs no rule here, because its script writes the mark.
 */
function sentenceWait(text: string): Wait | null {
  const folders = folderSentence(text);
  if (folders) return { kind: "folder", tasks: folders };
  // `another merge` is a merge that waited too long for the other one.
  const merge = /\ba(?:nother)? merge of this project runs \(task ([^)]+)\)/.exec(text);
  if (merge) return { kind: "merge", tasks: [merge[1]] };
  const run = /a work run of this project runs \(task ([^)]+)\)/.exec(text);
  if (run) return { kind: "run", tasks: [run[1]] };
  return text.includes("the branch of another task") ? { kind: "branch", tasks: [] } : null;
}

/** The tasks that hold the work folders or the merge folder; empty for a git command that still runs there; else null. */
function folderSentence(text: string): string[] | null {
  const one = /the (?:work folder (?:\d+ )?|merge folder )of this project(?:, where the session of this task runs,)? is in use \(task ([^)]+)\)/.exec(text);
  if (one) return [one[1]];
  const all = /all \d+ work folders of this project are in use \(tasks ([^)]*)\)/.exec(text);
  if (all) return all[1].split(", ").map((name) => name.trim()).filter(Boolean);
  const pick = /another work folder pick of this project runs \(task ([^)]+)\)/.exec(text);
  if (pick) return [pick[1]];
  if (/a git command still runs in the (?:work folder (?:\d+ )?|merge folder )of this project; the (?:run|merge) starts when it ends/.test(text)) return [];
  if (/none of the \d+ work folders of this project is free\. [\s\S]*starts when one is free/.test(text)) {
    return [...text.matchAll(/Work folder \d+ is used by task (\S+?)\.(?= |$)/g)].map((match) => match[1]);
  }
  return null;
}
