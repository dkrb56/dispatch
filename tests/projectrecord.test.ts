// Tests of the one record of a project in the window (ticket a-project-has-one-record-in-the-window):
// a terminal in a folder below the project root uses the record, the lease and the pushes of the
// project, and tasks of the same name in two projects share no state. The functions of src/main.ts run
// as they stand there, with stubs around them. Run: node --test tests/projectrecord.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import * as hosts from "../src/hosts.ts";
import { roundRead } from "../src/roundreads.ts";
import { TaskMap, TaskSet } from "../src/taskstate.ts";
import { StartLeases } from "../src/workstart.ts";

const MAIN = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

const ROOT = "D:\\dev\\Project";
const WORK = `${ROOT}\\.dispatch\\work\\1`;
const KEY = "d:\\dev\\project";

/** A function of main.ts as it stands there. */
const source = (name: string): string => {
  const at = MAIN.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `main.ts has the function ${name}`);
  const start = MAIN.slice(at - 6, at) === "async " ? at - 6 : at;
  return MAIN.slice(start, MAIN.indexOf("\n}\n", at) + 3);
};

type Ref = { name: string; project?: { host: string; cwd: string } };

/** The page with one focused terminal. The host answers `project_root` with ROOT for each folder in or below it. */
const page = () => {
  const world = {
    focused: { cwd: ROOT, host: "local" } as { cwd: string; host: string } | undefined,
    rootFails: false,
    calls: [] as string[],
    records: new Map<string, { host: string; cwd: string }>(),
    failed: new Set<string>(),
  };
  const stubs: Record<string, unknown> = {
    world, roundRead,
    projectKey: hosts.projectKey,
    startLeases: new StartLeases(),
    terminalRoots: new hosts.TerminalRoots(),
    projectReadFailed: world.failed,
    taskReadTimes: new Map(),
    keptPushes: new Map(),
    focusReplies: new Map(),
    actionErrors: new Map(),
    focusedPane: () => world.focused,
    firstBackend: () => "local",
    taskReadDue: () => true,
    readIsDue: () => true,
    readFacts: () => ({}),
    call: async (_host: string, command: string, args: { cwd: string }) => {
      world.calls.push(`${command} ${args.cwd}`);
      if (command === "project_root") {
        if (world.rootFails) throw new Error("connection lost");
        return { root: args.cwd.startsWith(ROOT) ? ROOT : args.cwd, git: true };
      }
      return { tasks: ["task-a"], dirty: [], tickets: [] };
    },
    hostedTasks: (_host: string, tasks: unknown) => tasks,
    tasksRecord: (host: string, cwd: string) => ({ host, cwd }),
    storeProjectTasks: (key: string, record: { host: string; cwd: string }) => {
      world.records.set(key, record);
      world.failed.delete(key);
    },
    applyPush: (_kept: unknown, push: { reply: unknown }) => ({ kind: "list", seq: 1, reply: push.reply }),
    leaseReads: () => ({ tasks: 0, workers: 0 }),
    taskHost: (task: Ref) => task.project?.host,
    taskCwd: (task: Ref) => task.project?.cwd,
    labelIn: (_project: unknown, name: string) => name,
    requestDraw: () => {}, approvePlans: () => {}, updateAlerts: () => {}, renderChats: () => {},
  };
  const names = ["refreshTasks", "showPanelTasks", "startHolder", "leasedStart", "watchedCwds", "applyTaskPush"];
  const main = new Function(
    ...Object.keys(stubs),
    `let tasksShown = "", taskInfos = [], dirtyLines, mergingTask, gateCommand, pushAfterMerge, autoMerge, pickChecksOn, checksAtMergeOn;
    let tasksFolder = "", tasksCwd = "", tasksHost = "local";
    ${stripTypeScriptTypes(names.map(source).join("\n"))}
    return { ${names.join(", ")}, panel: () => ({ folder: tasksFolder, cwd: tasksCwd, tasks: taskInfos }) };`,
  )(...Object.values(stubs));
  return { world, main };
};

/** A host that answers `project_root` for `folder` with `answer`, and counts the questions. */
const asker = (answer: () => Promise<string>) => {
  const world = { questions: 0 };
  return { world, ask: () => { world.questions += 1; return answer(); } };
};

test("TerminalRoots: the root, a work folder and another folder below the root give one key and one lease", async () => {
  const roots = new hosts.TerminalRoots();
  const { ask } = asker(async () => ROOT);
  const keys = [];
  for (const cwd of [ROOT, WORK, `${ROOT}\\src`]) keys.push(hosts.projectKey("local", await roots.of("local", cwd, ask)));
  assert.deepEqual(keys, [KEY, KEY, KEY]);
  const leases = new StartLeases();
  const reads = { tasks: 0, workers: 0 };
  assert.equal(leases.claim(keys[0], "task-a", reads), true);
  assert.equal(leases.claim(keys[1], "task-b", reads), false, "the lease of the root holds for the work folder");
});

test("TerminalRoots: a good answer stays, for its host alone", async () => {
  const roots = new hosts.TerminalRoots();
  const { world, ask } = asker(async () => ROOT);
  assert.equal(roots.known("local", WORK), null);
  await roots.of("local", WORK, ask);
  assert.equal(await roots.of("local", `${WORK}\\`, ask), ROOT);
  assert.equal(world.questions, 1);
  assert.equal(roots.known("local", WORK), ROOT);
  assert.equal(roots.known("h1", WORK), null, "another host has its own answer");
  await roots.of("h1", WORK, ask);
  assert.equal(world.questions, 2);
});

test("TerminalRoots: a failed question is not kept; a work folder still gives its project", async () => {
  const roots = new hosts.TerminalRoots();
  const bad = asker(async () => { throw new Error("connection lost"); });
  assert.equal(await roots.of("local", WORK, bad.ask), ROOT);
  assert.equal(await roots.of("local", `${ROOT}\\src`, bad.ask), null);
  assert.equal(roots.known("local", WORK), null);
  assert.equal(roots.known("local", `${ROOT}\\src`), null);
  const good = asker(async () => ROOT);
  assert.equal(await roots.of("local", `${ROOT}\\src`, good.ask), ROOT, "the next call asks again");
  assert.equal(good.world.questions, 1);
});

test("TerminalRoots: two calls at the same time share one question", async () => {
  const roots = new hosts.TerminalRoots();
  const { world, ask } = asker(async () => ROOT);
  assert.deepEqual(await Promise.all([roots.of("local", WORK, ask), roots.of("local", WORK, ask)]), [ROOT, ROOT]);
  assert.equal(world.questions, 1);
});

test("refreshTasks: the terminal in the root and in a folder below it gives one record", async () => {
  const { world, main } = page();
  for (const cwd of [ROOT, WORK, `${ROOT}\\src`]) {
    world.focused = { cwd, host: "local" };
    await main.refreshTasks();
    assert.deepEqual([...world.records.keys()], [KEY], cwd);
    assert.deepEqual(main.panel(), { folder: KEY, cwd: ROOT, tasks: ["task-a"] }, cwd);
  }
});

test("leasedStart: a start from the record of a work folder terminal waits for the start of the project", async () => {
  const { world, main } = page();
  await main.refreshTasks();
  world.focused = { cwd: WORK, host: "local" };
  await main.refreshTasks();
  const started: string[] = [];
  const start = (project: unknown, name: string) => main.leasedStart({ name, project }, async () => { started.push(name); return true; });
  const [first] = world.records.values();
  const last = [...world.records.values()].at(-1);
  await Promise.all([start(first, "task-a"), start(last, "task-b")]);
  assert.deepEqual(started, ["task-a"], "one start per project");
  assert.equal(main.startHolder("local", main.panel().cwd), "task-a");
});

test("refreshTasks: without an answer about the root no list is read and no record is stored", async () => {
  const { world, main } = page();
  world.rootFails = true;
  world.focused = { cwd: `${ROOT}\\src`, host: "local" };
  await main.refreshTasks();
  assert.equal(world.records.size, 0);
  assert.deepEqual(world.calls, [`project_root ${ROOT}\\src`], "no task_list goes out");
  assert.deepEqual(main.panel().tasks, [], "the side panel shows no task");
  world.rootFails = false;
  await main.refreshTasks();
  assert.deepEqual([...world.records.keys()], [KEY], "the next read asks again");
});

test("watchedCwds: one folder per project, with the text of the shown project", async () => {
  const { world, main } = page();
  const shown = new Map([[KEY, { host: "local", root: "d:\\dev\\project" }]]);
  world.focused = { cwd: WORK, host: "local" };
  assert.deepEqual(main.watchedCwds("local", new Map()), [], "a folder without a known root is not named");
  await main.refreshTasks();
  assert.deepEqual(main.watchedCwds("local", new Map()), [ROOT]);
  assert.deepEqual(main.watchedCwds("local", shown), ["d:\\dev\\project"]);
  assert.deepEqual(main.watchedCwds("h1", shown), []);
});

test("applyTaskPush: a push of the project reaches the side panel of a terminal in a work folder", async () => {
  const { world, main } = page();
  world.focused = { cwd: WORK, host: "local" };
  await main.refreshTasks();
  main.applyTaskPush("local", { cwd: ROOT, age: 0, reply: { tasks: ["task-b"], dirty: [] } });
  assert.deepEqual(main.panel(), { folder: KEY, cwd: ROOT, tasks: ["task-b"] });
  main.applyTaskPush("local", { cwd: "D:\\dev\\other", age: 0, reply: { tasks: ["task-c"], dirty: [] } });
  assert.deepEqual(main.panel().tasks, ["task-b"], "a push of another project changes no panel");
});

/** The real `queueKey` of main.ts: the key of a task from its project and its name. */
const queueKey = new Function("projectKey", `let tasksHost = "local", tasksCwd = "";
  ${stripTypeScriptTypes(["taskHost", "taskCwd", "queueKey"].map(source).join("\n"))}
  return queueKey;`)(hosts.projectKey) as (task: Ref) => string;

test("TaskMap and TaskSet: a task of the same name in another project has its own state", () => {
  const first: Ref = { name: "task-a", project: { host: "local", cwd: ROOT } };
  const others: Ref[] = [{ name: "task-a", project: { host: "local", cwd: "D:\\dev\\other" } }, { name: "task-a", project: { host: "h1", cwd: ROOT } }];
  const busy = new TaskSet<Ref>(queueKey);
  const errors = new TaskMap<Ref, string>(queueKey);
  busy.add(first);
  errors.set(first, "refused");
  for (const other of others) {
    assert.equal(busy.has(other), false);
    assert.equal(errors.has(other), false);
    assert.equal(errors.get(other), undefined);
    busy.delete(other);
    errors.delete(other);
  }
  // A later list gives new objects for the same task.
  const again: Ref = { name: "task-a", project: { host: "local", cwd: ROOT } };
  assert.equal(busy.has(again), true, "the other project ended nothing");
  assert.equal(errors.get(again), "refused");
  busy.delete(again);
  errors.delete(again);
  assert.equal(busy.has(first), false);
  assert.equal(errors.has(first), false);
});

test("main.ts: the six maps keep their state per project and task", () => {
  for (const name of ["autoApproved", "actionErrors", "folderWaits", "runWaits", "mergeStarts"]) assert.match(MAIN, new RegExp(`const ${name} = new TaskMap<TaskRef, [^\\n]*>\\(queueKey\\);`), name);
  assert.match(MAIN, /const busyTasks = new TaskSet<TaskRef>\(queueKey\);/);
});
