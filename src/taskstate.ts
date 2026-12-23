// State of the window per task (ticket a-project-has-one-record-in-the-window): a map and a set whose
// methods take the task, not its name, so a task of the same name in another project has its own state.
// The caller gives the function that makes the key. No DOM, no imports: tests/projectrecord.test.ts
// imports it in Node.

/** A value per task. */
export class TaskMap<T, V> {
  private readonly values = new Map<string, V>();
  private readonly keyOf: (task: T) => string;

  constructor(keyOf: (task: T) => string) {
    this.keyOf = keyOf;
  }

  get(task: T): V | undefined {
    return this.values.get(this.keyOf(task));
  }

  has(task: T): boolean {
    return this.values.has(this.keyOf(task));
  }

  set(task: T, value: V): void {
    this.values.set(this.keyOf(task), value);
  }

  delete(task: T): void {
    this.values.delete(this.keyOf(task));
  }
}

/** A mark per task. */
export class TaskSet<T> {
  private readonly keys = new Set<string>();
  private readonly keyOf: (task: T) => string;

  constructor(keyOf: (task: T) => string) {
    this.keyOf = keyOf;
  }

  has(task: T): boolean {
    return this.keys.has(this.keyOf(task));
  }

  add(task: T): void {
    this.keys.add(this.keyOf(task));
  }

  delete(task: T): void {
    this.keys.delete(this.keyOf(task));
  }
}
