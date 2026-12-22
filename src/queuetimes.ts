// The times of the Queue view (ticket each-line-of-the-queue-shows-about-when): about when a running task ends,
// and after which task and about when a waiting task starts. Every time comes from measured earlier runs of the
// same project; without one the text is "time not known". Dispatch invents no time.
// No access to the page, so a test can load this file with Node (tests/queueview.test.ts).
import type { FolderWork, WaitFacts } from "./waitreason.ts";
import type { Step } from "./workstart.ts";

/** `merge`: the merge of the branch of a task, with its check. */
export type RunKind = "plan" | "work" | "merge";

/** The measured times of one run, in milliseconds since 1970. */
export interface RunFacts {
  kind: RunKind;
  /** The first line of the run; a resumed run keeps its first start. Null: not known. */
  started: number | null;
  /** The milliseconds in which the run waited for the user. */
  waited: number;
  /** The last reply of the run; null: not known. */
  ended: number | null;
}

/** The background command that a run waits on. */
export interface CommandFacts {
  name: string;
  started: number;
  /** The measured time of the last run of the same command in ms, or null. */
  last: number | null;
}

/** The usual time of a run of each kind in ms; null: no run was measured. */
export interface UsualTimes {
  plan: number | null;
  work: number | null;
}

/** What the times need of a task. */
export interface TimedTask {
  name: string;
  title: string;
  use: { folder: number | null; work: FolderWork } | null;
  facts: WaitFacts;
  reply: boolean;
  merges: readonly string[];
  attention: string | null;
  run: RunFacts | null;
  command: CommandFacts | null;
}

/** What the times need of a project. */
export interface TimeFacts {
  now: number;
  /** The number of work folders; 0: the work runs in the project folder. */
  folders: number;
  /** A merge has its own folder and holds no work run. */
  mergeFolder: boolean;
  fullRun: boolean;
  usual: UsualTimes;
  /** The time of the last merge of the project that went through, in ms; null: no merge was measured (ticket the-queue-also-shows-about-when-a-merge). */
  lastMerge: number | null;
  /** Writes a time of the clock, with its date when `date` is true. */
  clock: (millis: number, date: boolean) => string;
}

export const NOT_KNOWN = "time not known";
export const WAITS_FOR_YOU = "waits for you";
const LONGER = "longer than usual";
const START_NOW = "now";

/** The number of finished runs that give the usual time. */
const NEWEST = 20;
const ROUND_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const NAME_LENGTH = 60;

/** The time in which the worker worked, or null. */
function workedTime(run: RunFacts): number | null {
  if (run.started === null || run.ended === null) return null;
  const worked = run.ended - run.started - run.waited;
  return worked > 0 ? worked : null;
}

/** The middle value of the newest finished runs of a kind. A resumed run is a copy of the first one, so each task gives its last run only. */
function usualTime(tasks: readonly (readonly RunFacts[])[], kind: keyof UsualTimes): number | null {
  const runs = tasks.flatMap((list) => {
    const known = list.filter((run) => run.kind === kind && workedTime(run) !== null);
    return known.sort((a, b) => b.ended! - a.ended!).slice(0, 1);
  });
  const worked = runs.sort((a, b) => b.ended! - a.ended!).slice(0, NEWEST).map((run) => workedTime(run)!).sort((a, b) => a - b);
  if (worked.length === 0) return null;
  const middle = Math.floor(worked.length / 2);
  return worked.length % 2 === 1 ? worked[middle] : (worked[middle - 1] + worked[middle]) / 2;
}

/** The usual times of a project from the runs of its finished tasks, one list per task. */
export function usualTimes(tasks: readonly (readonly RunFacts[])[]): UsualTimes {
  return { plan: usualTime(tasks, "plan"), work: usualTime(tasks, "work") };
}

/** The usual time of a run of a kind in ms: for a merge the time of the last one; null: not known. */
function usualOf(facts: TimeFacts, kind: RunKind): number | null {
  return kind === "merge" ? facts.lastMerge : facts.usual[kind];
}

/** "about 00:40": rounded up to 5 minutes, so it is never before `at`. */
function aboutTime(facts: TimeFacts, at: number): string {
  const shown = Math.ceil(at / ROUND_MS) * ROUND_MS;
  return `about ${facts.clock(shown, shown - facts.now > DAY_MS)}`;
}

function shortName(name: string): string {
  return name.length > NAME_LENGTH ? `${name.slice(0, NAME_LENGTH - 1)}\u2026` : name;
}

/** The text of a running task, and the end of its run for the lines below; null: not known. */
export function runningTime(facts: TimeFacts, task: TimedTask): { text: string; end: number | null } {
  // Only a run at a prompt or on a hung command waits for the user while it uses its folder.
  if (task.attention === "prompt" || task.attention === "stuck") return { text: WAITS_FOR_YOU, end: null };
  // A check and a stopped run have no usual time.
  const works = task.use === null || task.use.work === "start" || task.use.work === "work" || (task.use.work === "merge" && task.run?.kind === "merge");
  const { run, command } = task;
  const usual = works && run ? usualOf(facts, run.kind) : null;
  const usualEnd = run && run.started !== null && usual !== null ? run.started + run.waited + usual : null;
  if (command && command.last !== null) {
    const end = command.started + command.last;
    if (end <= facts.now) return { text: LONGER, end: null };
    return { text: `\u201c${shortName(command.name)}\u201d ends ${aboutTime(facts, end)}`, end: usualEnd === null ? null : Math.max(end, usualEnd) };
  }
  if (usualEnd === null) return { text: NOT_KNOWN, end: null };
  if (usualEnd <= facts.now) return { text: LONGER, end: null };
  return { text: `ends ${aboutTime(facts, usualEnd)}`, end: usualEnd };
}

/** The use of one work folder: the task that uses it (null: free) and its end (null: not known). */
interface Place {
  task: string | null;
  title: string;
  end: number | null;
}

const endOf = (place: Place): number => (place.task === null ? -Infinity : (place.end ?? Infinity));

/** "after Fix the login, about 00:40", or the name with "time not known". */
function afterText(facts: TimeFacts, place: Place): string {
  return `after ${place.title}, ${place.end === null ? NOT_KNOWN : aboutTime(facts, place.end)}`;
}

/** Something other than a folder, a merge or the turn holds the task: no end of a run frees it. */
function heldElsewhere(step: Step, task: TimedTask): boolean {
  const { pipeline, checkout, dirty, ownMerge } = task.facts;
  if (step.kind === "merge") return false;
  if (task.merges.length > 0 || !!checkout || !!ownMerge) return true;
  return step.kind === "start" && ((pipeline?.tasks.length ?? 0) > 0 || dirty.length > 0);
}

/**
 * The start text of each step, by task name. `tasks` are all tasks of the project; `order` has the steps with a line
 * in "Next, in this order". `free` says that nothing holds the task of a step now, so a free folder gives "now".
 */
export function startTimes(facts: TimeFacts, tasks: readonly TimedTask[], order: readonly Step[], free: (step: Step, task: TimedTask) => boolean): Map<string, string> {
  const byName = new Map(tasks.map((task) => [task.name, task]));
  const texts = new Map<string, string>();
  const ownFolder = (task: TimedTask) => facts.mergeFolder && task.use?.work === "merge";
  const count = Math.max(1, facts.folders);
  // With more running tasks than folders a start waits until fewer than `count` tasks run: the first ends free nothing.
  const places: Place[] = tasks
    .filter((task) => task.use !== null && !ownFolder(task))
    .map((task) => ({ task: task.name, title: task.title, end: runningTime(facts, task).end }))
    .sort((a, b) => endOf(a) - endOf(b))
    .slice(-count);
  while (places.length < count) places.push({ task: null, title: "", end: null });
  // The merge that runs now or comes before: without a merge folder it holds each step after it.
  const merging = tasks.find((task) => task.use?.work === "merge");
  let merge: Place | null = merging ? { task: merging.name, title: merging.title, end: runningTime(facts, merging).end } : null;
  for (const step of order) {
    const task = byName.get(step.task);
    if (!task) continue;
    // A stopped run goes on in the folder that it keeps; every other step takes the folder with the earliest known end.
    const kept = places.find((place) => place.task === task.name);
    const place = kept ?? places.reduce((best, one) => (endOf(one) < endOf(best) ? one : best));
    const ready = kept || place.task === null;
    const now = ready && free(step, task);
    const waitsForMerge = merge !== null && (step.kind === "merge" || !facts.mergeFolder);
    /** The start; null: not known. */
    let start: number | null = null;
    let text = NOT_KNOWN;
    if (facts.fullRun || heldElsewhere(step, task)) text = NOT_KNOWN;
    else if (waitsForMerge) {
      // Without a merge folder the step needs a folder too: the later end counts, and the merge has the name when no end is known.
      const later = !facts.mergeFolder && !ready && endOf(place) > endOf(merge!) ? place : merge!;
      start = later.end;
      text = afterText(facts, later);
    } else if (step.kind === "merge" && facts.mergeFolder) {
      if (free(step, task)) {
        start = facts.now;
        text = START_NOW;
      }
    } else if (!ready) {
      start = place.end;
      text = afterText(facts, place);
    } else if (now) {
      start = facts.now;
      text = START_NOW;
    }
    texts.set(task.name, text);
    const end = start === null ? null : endAfter(facts, step, task, start);
    if (step.kind === "merge") {
      merge = { task: task.name, title: task.title, end };
      if (facts.mergeFolder) continue;
    }
    place.task = task.name;
    place.title = task.title;
    place.end = end;
  }
  return texts;
}

/** The end of a step that starts at `start`; null: not known. */
function endAfter(facts: TimeFacts, step: Step, task: TimedTask, start: number): number | null {
  if (step.kind === "merge") return facts.lastMerge === null ? null : start + facts.lastMerge;
  if (step.kind === "start") return facts.usual.work === null ? null : start + facts.usual.work;
  // A new check after a merge has no usual time.
  if (task.facts.regate || !task.run) return null;
  const usual = usualOf(facts, task.run.kind);
  const worked = workedTime(task.run);
  return usual === null || worked === null || worked >= usual ? null : start + usual - worked;
}
