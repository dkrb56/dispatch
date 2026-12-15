// The task lists that the host pushes to the window (ticket the-window-takes-the-messages-of-the):
// the window takes each `task-push` like a task read, and a poll reads the list of a project of a
// pushing host only at the safety repeat. A host without `push` in its hello keeps the read of each
// poll round. No import apart from types, so Node loads this file for the tests.

/** The read gap of a project whose host pushes: one safety read when no push came for this long. */
export const PUSH_SAFETY_MS = 30_000;

/** The read gap of a host without push: the poll round of the window. */
export const POLL_READ_MS = 5_000;

/** A task of a list: the push finds it by its name. */
export interface NamedTask {
  name: string;
}

/** A task list as `task_list` gives it. */
export interface PushList<T extends NamedTask = NamedTask> {
  tasks: T[];
}

/**
 * The payload of the event `task-push`. `base` is null for a full list (`list`) or an error
 * (`error`); else `names` gives each task name in order, `tasks` only the changed tasks and `rest`
 * the list without `tasks`, all against the list with the number `base`.
 */
export interface TaskPush<L extends PushList = PushList> {
  windows?: string[];
  cwd: string;
  seq: number;
  base: number | null;
  /** The milliseconds since the read of the host began. */
  age: number;
  list?: L;
  names?: string[];
  tasks?: L["tasks"];
  rest?: Omit<L, "tasks">;
  error?: string;
}

/** What the window keeps of the last push of a project: its number, and its list or null after an error. */
export interface KeptPush<L extends PushList = PushList> {
  seq: number;
  reply: L | null;
}

/** What a push gives: a list with its number, an error with its number, or a read again of the full lists. */
export type PushResult<L extends PushList = PushList> =
  | { kind: "list"; seq: number; reply: L }
  | { kind: "error"; seq: number; error: string }
  | { kind: "read-again" };

/**
 * Applies `push` to the last push of its project. A full list or an error is always taken; a change
 * is taken only on the kept list with the number `base`, else the window missed a push.
 */
export function applyPush<L extends PushList>(kept: KeptPush<L> | undefined, push: TaskPush<L>): PushResult<L> {
  const seq = Number(push.seq);
  if (push.base === null || push.base === undefined) {
    if (push.list && typeof push.list === "object" && Array.isArray(push.list.tasks)) return { kind: "list", seq, reply: push.list };
    if (typeof push.error === "string") return { kind: "error", seq, error: push.error };
    return { kind: "read-again" };
  }
  if (!kept || kept.reply === null || kept.seq !== push.base) return { kind: "read-again" };
  if (!Array.isArray(push.names) || !Array.isArray(push.tasks) || !push.rest || typeof push.rest !== "object") return { kind: "read-again" };
  const changed = new Map(push.tasks.map((task) => [task.name, task] as const));
  const old = new Map(kept.reply.tasks.map((task) => [task.name, task] as const));
  const tasks: L["tasks"] = [];
  for (const name of push.names) {
    const task = changed.get(name) ?? old.get(name);
    if (!task) return { kind: "read-again" };
    tasks.push(task);
  }
  return { kind: "list", seq, reply: { ...push.rest, tasks } as L };
}

/** The facts of one project for a poll read. */
export interface ReadFacts {
  /** The host of the project sends `task-push`. */
  pushes: boolean;
  /** The window keeps a push of the project since the last connect. */
  known: boolean;
  /** When the last list of the project began, from a read or a push; absent without one. */
  lastList: number | undefined;
}

/** Whether a poll round reads the task list of a project: always without a push, else at the safety repeat. */
export function taskReadDue(facts: ReadFacts, now: number): boolean {
  if (!facts.pushes || !facts.known || facts.lastList === undefined) return true;
  return now - facts.lastList >= PUSH_SAFETY_MS;
}

/** Whether the set of folders `cwds` differs from the set that the window sent last (none: never sent). */
export function watchChanged(lastSent: readonly string[] | undefined, cwds: readonly string[]): boolean {
  if (!lastSent) return true;
  const before = new Set(lastSent);
  const now = new Set(cwds);
  if (before.size !== now.size) return true;
  for (const cwd of now) if (!before.has(cwd)) return true;
  return false;
}
