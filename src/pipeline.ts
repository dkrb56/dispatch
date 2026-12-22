import { ARCHIVE_AGE_DEFAULT, type ArchiveRun, archiveAge, lastRunLine } from "./archive";
import { call, type HostId } from "./backend";
import { type BuildFolders, cleanable, type CleanResult, cleanText, mergeFolderText, rowCells, workSizeText } from "./builds";
import { type FullRunInfo, fullRunLines, timeMinutes, timeText } from "./checks";
import { initDialogTabs } from "./dialogtabs";
import { type FileEntry, openViewer, statFile } from "./files";
import { checkText, EFFORTS, type Finding, findingElement, MODELS, optionsText, type RulesCheck, removeAllButton, savedOptions, selector, tick } from "./rulecheck";

/** One change that the setup makes in a project. */
interface Step {
  title: string;
  /** The file or the folder that the step changes. */
  target: string;
  done: boolean;
  /** What the step adds. */
  detail: string;
  /** The rules that the step can add, one checkbox each. Only the step "Working rules" has them. */
  rules?: string[];
  /** Why the step waits: a worker of the project runs, or git does not work in the folder. Apply skips it. */
  blocked?: string;
}

/** The settings of a project. */
interface Options {
  /** Triage gives short messages to the user. */
  shortReports: boolean;
  /** A new triage chat gets the name "Triage". */
  triageName: boolean;
  /** Dispatch approves a plan without a click, unless the plan has a `HOLD` decision. Off at the start. */
  autoApprove: boolean;
  /** The plan run may run the listed measuring commands first. Off at the start. */
  measureBeforePlan: boolean;
  /** Each task works on its own branch, and Dispatch merges it on a click (ticket task-branches). Off at the start. */
  taskBranches: boolean;
  /** Git ignores the task folder `.dispatch`, so the task files stay on this computer (ticket ignore-tasks). Off at the start. */
  ignoreTasks: boolean;
  /** Git tracks the notes of Claude in `.claude`, also when the folder is ignored, and Dispatch commits them with the task files (ticket project-notes-in-git). Off at the start. */
  notesInGit: boolean;
  /** Dispatch sends no ticket of New and starts no work run for the project (ticket pause-tasks). Off at the start. */
  paused: boolean;
  /** Dispatch starts the work run of a plan without decisions by itself (ticket simpler-process). Off at the start. */
  startPlainPlans: boolean;
  /** The chosen checks run once, at the merge, through the gate command (ticket simpler-process). Off at the start. */
  checksAtGate: boolean;
  /** An agent picks the checks after the work run from the change, and the task card shows them before they run (ticket test-picker-an-agent-picks-the-checks). Off at the start. */
  pickChecks: boolean;
  /** Every check runs each night at `fullChecksAt` (ticket scheduled-full-run-of-all-checks). Off at the start. */
  fullChecksNightly: boolean;
  /** The time of the nightly full run, in minutes since local midnight. */
  fullChecksAt: number;
  /** The full run also comes after this many finished tasks; 0 is off. */
  fullChecksAfter: number;
  /** Merge pushes the base to its upstream branch after the merge, never with force (ticket simpler-process). Off at the start. */
  pushAfterMerge: boolean;
  /** Dispatch merges a task with a done report by itself after the gate passed (ticket create-project-settings-option-to-auto). Off at the start. */
  autoMerge: boolean;
  /** Dispatch writes the brief from a New ticket and starts its plan run itself; a question goes to triage (ticket simpler-process-tickets). Off at the start. */
  ticketsStartPlans: boolean;
  /** No triage runs: Dispatch starts the plan of every New ticket, writes no line to a triage chat, and the cards and alerts tell the user (ticket no-triage-a-project-switch-no-triage-in). Off at the start. */
  noTriage: boolean;
  /** A check step whose result a worker would show does not stop the work run, and Dispatch confirms a result that still arrives (ticket confirm-a-check-step-s-result-on-the). Off at the start. */
  confirmResults: boolean;
  /** The work run works in the work folder `.dispatch/work/1`, a git worktree on the task branch; needs Task branches (ticket work-run-in-the-work-folder). Off at the start. */
  workFolders: boolean;
  /** The number of work folders `.dispatch/work/1` to `.dispatch/work/<n>`, 1 to 4: up to that many tasks are in their work run at the same time (ticket up-to-4-work-folders-more-than-one-task). Absent from an older host: 1. */
  workFolderCount?: number;
  /** How many work folders the work runs of pipeline tickets use at one time, 0 to 4; 0 is no limit (ticket pipeline-tickets-use-at-most-a-set). Absent from an older host. */
  pipelineFolders?: number;
  /** Each merge and its checks run in the merge folder `.dispatch/work/5`, which no task uses; needs Work folder (ticket a-work-folder-that-only-merges). Off at the start; absent from an older host. */
  mergeFolder?: boolean;
  /** Dispatch merges all finished tasks that can merge now with one test run; needs Merge folder and `.dispatch/group-check.txt` (ticket dispatch-starts-the-groups-and-the-cards). Off at the start; absent from an older host. */
  mergeGroup?: boolean;
  /** The most tasks in one group, 2 to 10; 10 at the start. Absent from an older host. */
  mergeGroupSize?: number;
  /** The context size in tokens at which a work run compacts, 100000 to 1000000 (ticket context-limit-for-work-runs). Absent from an older host: 250000. */
  workContextLimit?: number;
  /** A finished task moves to the archive this many days after its last change, 0 to 365; 0 turns the archive off (ticket the-archive-runs-by-itself-with-the). Absent from an older host: 14. */
  archiveAgeDays?: number;
}

/** The reply of the `pipeline_plan`, `pipeline_apply` and `set_project_options` commands. */
interface Plan {
  /** The folder of the project. */
  root: string;
  /** The project is in a git repository. The button "Commit to git" needs one. */
  git: boolean;
  options: Options;
  steps: Step[];
  /** The text of `.dispatch/measure-commands.txt`: the commands that the plan run may run. */
  measureCommands: string;
  /** The text of `.dispatch/merge-gate.txt`: the gate command of the merge step. Absent from an older host. */
  mergeGate?: string;
  /** The text of `.dispatch/work-setup.txt`: the set-up command of the work folder (ticket work-run-in-the-work-folder). Absent from an older host. */
  workSetup?: string;
  /** The text of `.dispatch/checks.txt`: the checks that a task can run (ticket task-checks). Absent from an older host. */
  checks?: string;
  /** The text of `.dispatch/checks-all.txt`: the files whose change runs every check (ticket test-picker-an-agent-picks-the-checks). Absent from an older host. */
  checksAll?: string;
  /** The last scheduled full run of every check (ticket scheduled-full-run-of-all-checks); null before the first. Absent from an older host. */
  fullChecks?: FullRunInfo | null;
  /** The model and the effort of the plan run of each ticket level (ticket when-task-is-automatically-put-into). Absent from an older host. */
  planLevels?: PlanLevel[];
  /** The last daily run of the archive (ticket the-archive-runs-by-itself-with-the); null before the first. Absent from an older host. */
  archiveRun?: ArchiveRun | null;
}

/** The model and the effort of the plan run of one ticket level; empty for the plan choice of the Workers bar. */
interface PlanLevel {
  level: string;
  model: string;
  effort: string;
}

const dialog = document.querySelector<HTMLDialogElement>("#setup")!;
/** The tabs of the dialog: Steps, then the four groups of switches. Each open shows Steps. */
const tabs = initDialogTabs(dialog);
const projectEl = document.querySelector<HTMLElement>("#setup-project")!;
const stepsEl = document.querySelector<HTMLElement>("#setup-steps")!;
/** The chip of the header with the count of the steps to do, and the badge of the tab Steps (its `data-badge`). */
const todoEl = document.querySelector<HTMLElement>("#setup-todo")!;
const stepsTabEl = dialog.querySelector<HTMLButtonElement>('[role="tab"][data-tab="steps"]')!;
/** "D of N done" above the steps, and the fill of the bar under it. */
const countEl = document.querySelector<HTMLElement>("#setup-steps-count")!;
const barEl = document.querySelector<HTMLElement>("#setup-steps-bar > span")!;
/** The dot before the footer message: the wait colour while a step is to do, the work colour when all are done. */
const dotEl = document.querySelector<HTMLElement>("#setup-dot")!;
/** The rows that need other switches: `data-under` names them, for example `taskBranches`. The row is dimmed while that does not hold. */
const underEls = [...dialog.querySelectorAll<HTMLElement>("label[data-under]")];
/** The section of the rules check; its `data-state` is checking, ok, found or failed. */
const checkEl = document.querySelector<HTMLElement>("#setup-rules-check")!;
const messageEl = document.querySelector<HTMLElement>("#setup-message")!;
const applyEl = document.querySelector<HTMLButtonElement>("#setup-apply")!;
/** The button "Commit to git". It commits the setup files when every step is done. */
const commitEl = document.querySelector<HTMLButtonElement>("#setup-commit")!;
/** The title of the commit button in a git repository. */
const commitTitle = commitEl.title;
/** The checkboxes of the settings. `data-option` gives the name of the setting. */
const optionEls = [...dialog.querySelectorAll<HTMLInputElement>("#setup input[data-option]")];
/** The box with the measuring commands, under the switch "Measure before the plan". */
const measureEl = document.querySelector<HTMLTextAreaElement>("#setup-measure-commands")!;
/** The box with the gate command of the merge step, under the switch "Task branches". */
const gateEl = document.querySelector<HTMLTextAreaElement>("#setup-merge-gate")!;
/** The box with the set-up command of the work folder, under the switch "Work folder" (ticket work-run-in-the-work-folder). */
const setupEl = document.querySelector<HTMLTextAreaElement>("#setup-work-setup")!;
/** The number of work folders, under the switch "Work folder" (ticket up-to-4-work-folders-more-than-one-task). */
const workCountEl = document.querySelector<HTMLInputElement>("#setup-work-count")!;
/** The limit of pipeline work runs, under the number of work folders (ticket pipeline-tickets-use-at-most-a-set). */
const pipelineFoldersEl = document.querySelector<HTMLInputElement>("#setup-pipeline-folders")!;
/** The most tasks that merge together, under the switch "Merge finished tasks together" (ticket dispatch-starts-the-groups-and-the-cards). */
const mergeGroupSizeEl = document.querySelector<HTMLInputElement>("#setup-merge-group-size")!;
/** The context limit of a work run in tokens (ticket context-limit-for-work-runs). */
const contextLimitEl = document.querySelector<HTMLInputElement>("#setup-context-limit")!;
/** The age of the archive in days, and the line about the last move under it (ticket the-archive-runs-by-itself-with-the). */
const archiveAgeEl = document.querySelector<HTMLInputElement>("#setup-archive-age")!;
const archiveLastEl = document.querySelector<HTMLElement>("#setup-archive-last")!;
/** The model and the effort selectors of the plan run of each ticket level (ticket when-task-is-automatically-put-into). */
const levelEls = ["simple", "medium", "hard"].map((level) => {
  const model = selector(MODELS, "model");
  const effort = selector(EFFORTS, "effort");
  model.disabled = effort.disabled = true;
  const label = document.createElement("label");
  label.append(level[0].toUpperCase() + level.slice(1), model, effort);
  document.querySelector<HTMLElement>("#setup-plan-levels")!.append(label);
  return { level, model, effort };
});
/** The line under that number: what work folder 1 takes (ticket setup-pipeline-shows-the-cost-of-a). */
const workSizeEl = document.querySelector<HTMLElement>("#setup-work-size")!;
/** The line in the row "Merge folder": the cost of one more folder, from the same size (ticket a-work-folder-that-only-merges). */
const mergeSizeEl = document.querySelector<HTMLElement>("#setup-merge-size")!;
/** True once the dialog has asked for the size in this open: one walk per open. */
let sizeAsked = false;
/** The box with the checks of the project (ticket task-checks). It has no switch: an empty list is off. */
const checksEl = document.querySelector<HTMLTextAreaElement>("#setup-checks")!;
/** The button that adds the tests that Dispatch finds in the project to that box. */
const findChecksEl = document.querySelector<HTMLButtonElement>("#setup-find-checks")!;
/** The box with the files whose change runs every check, under the switch "Pick the checks after the work run" (ticket test-picker-an-agent-picks-the-checks). */
const checksAllEl = document.querySelector<HTMLTextAreaElement>("#setup-checks-all")!;
/** The time of the nightly full run and the count of finished tasks, beside the switch "Each night at" (ticket scheduled-full-run-of-all-checks). */
const fullAtEl = document.querySelector<HTMLInputElement>("#setup-full-at")!;
const fullAfterEl = document.querySelector<HTMLInputElement>("#setup-full-after")!;
/** The last full run: the head line, one row per check with its log, one line per ticket. */
const fullLastEl = document.querySelector<HTMLElement>("#setup-full-last")!;
/** The options of the shown plan: a change sends them whole, with the changed values. */
let shownOptions: Options | null = null;

/** The folder for which the dialog shows the steps, and its host (remote-multi-host). */
let folder: string | null = null;
let folderHost: HostId = "";
/** The positions of the working rules that the user unchecked. Each rule is on when the dialog opens. */
const rulesOff = new Set<number>();
/** Every step of the shown plan is done. */
let allDone = false;
/** The caller of `openSetup` that waits for the close of the dialog. */
let pending: ((done: boolean) => void) | null = null;
/** The state line and the list of the conflicts of the rules with the pipeline. */
const checkStateEl = document.querySelector<HTMLElement>("#setup-rules-state")!;
const checkListEl = document.querySelector<HTMLElement>("#setup-rules-list")!;
/** Counts the opens of the dialog: a check reply of an older open is dropped. */
let checkRun = 0;
/** The section Build folders: shown only for a project with a cargo target folder (ticket proof-target-cleanup). */
const buildsEl = document.querySelector<HTMLElement>("#setup-builds")!;
const buildsStateEl = document.querySelector<HTMLElement>("#setup-builds-state")!;
const buildsListEl = document.querySelector<HTMLElement>("#setup-builds-list")!;
const cleanBuildsEl = document.querySelector<HTMLButtonElement>("#setup-clean-builds")!;

/** Takes a rule out of its file as a rule that is off; On in the Rules popup puts it back. */
async function removeFinding(finding: Finding): Promise<void> {
  await call(folderHost, "set_rule", { cwd: folder, file: finding.file, group: finding.group, text: finding.text, state: "off" });
}

/** Shows the file of a finding in the viewer, above this window; the state line says when it is not there. */
async function openFinding(finding: Finding): Promise<void> {
  try {
    const entry = await statFile(folderHost, folder, finding.file);
    if (entry) await openViewer(entry);
    else checkStateEl.textContent = `The file ${finding.file} was not found.`;
  } catch (error) {
    checkStateEl.textContent = `Could not open ${finding.file}: ${error}`;
  }
}

/** Shows the conflicts of the rules with the pipeline, with Remove and Remove all, and a link to each file. */
async function showConflicts(check: RulesCheck): Promise<void> {
  checkEl.dataset.state = check.findings.length === 0 ? "ok" : "found";
  checkStateEl.textContent = checkText(check, "pipeline");
  const rows = new Map<Finding, HTMLElement>();
  for (const finding of check.findings) {
    rows.set(finding, await findingElement(finding, removeFinding, undefined, (target) => void openFinding(target)));
  }
  const all = removeAllButton(
    check.findings,
    async (finding) => {
      await removeFinding(finding);
      rows.get(finding)?.remove();
    },
    (error) => {
      all?.remove();
      checkStateEl.textContent = error ? `Remove all stopped: ${error}` : "The rules are off now. On in the Rules popup puts each one back.";
    },
  );
  checkListEl.replaceChildren(...(all ? [all] : []), ...rows.values());
}

/**
 * Starts the check of the rules of the folder with the choice of the Rules popup. The window
 * stays usable while it runs; the state line counts the time against the limit.
 */
function checkRules(host: HostId, target: string): void {
  const run = ++checkRun;
  checkEl.dataset.state = "checking";
  const options = savedOptions();
  const stop = tick(options, (progress) => {
    if (run !== checkRun) return;
    checkStateEl.textContent = `Checking the rules of the project with ${optionsText(options)}: ${progress}. Apply works meanwhile; the lists in the Rules popup change the values.`;
  });
  call<RulesCheck>(host, "check_rules", { cwd: target, scope: "pipeline", ...options })
    .then((check) => {
      stop();
      return run === checkRun ? showConflicts(check) : undefined;
    })
    .catch((error) => {
      stop();
      if (run !== checkRun) return;
      checkEl.dataset.state = "failed";
      checkStateEl.textContent = `The check of the rules failed: ${error}`;
    });
}

/**
 * Reads the build folders of the folder and fills the section. `note` stands before the sizes, for
 * example the text after a clean. A reply of an older open is dropped.
 */
async function showBuilds(host: HostId, target: string, note = ""): Promise<void> {
  const run = checkRun;
  cleanBuildsEl.disabled = true;
  buildsStateEl.textContent = `${note} Measuring…`.trim();
  try {
    const folders = await call<BuildFolders>(host, "build_folders", { cwd: target });
    if (run !== checkRun) return;
    buildsEl.hidden = folders.targets.length === 0;
    buildsListEl.replaceChildren(
      ...folders.rows.map((row) => {
        // One row: the folder (with its target folder when there are several), the kind and the size.
        const item = document.createElement("div");
        const cells = rowCells(row);
        const name = folders.targets.length > 1 ? `${row.target}\\${cells.name}` : cells.name;
        for (const [className, text] of [["name", name], ["kind", cells.kind], ["size", cells.size]]) {
          const cell = document.createElement("span");
          cell.className = className;
          cell.textContent = text;
          item.append(cell);
        }
        item.title = `${row.target}\\${row.name.split("/").join("\\")}`;
        if (!cleanable(row)) item.className = "main";
        return item;
      }),
    );
    const extra = folders.rows.filter(cleanable);
    cleanBuildsEl.disabled = extra.length === 0;
    const state = extra.length ? "Clean build folders deletes the proof builds and the incremental cache." : "No proof build and no incremental cache.";
    buildsStateEl.textContent = `${note} ${state}`.trim();
  } catch (error) {
    if (run === checkRun) buildsStateEl.textContent = `The build folders could not be read: ${error}`;
  }
}

/** Measures work folder 1 and fills the line under the number and the one of the merge folder. The dialog does not wait for the walk; a reply of an older open is dropped. */
async function showWorkSize(host: HostId, target: string): Promise<void> {
  const run = checkRun;
  workSizeEl.textContent = "Measuring work folder 1…";
  try {
    const bytes = await call<number | null>(host, "work_folder_size", { cwd: target });
    if (run === checkRun) workSizeEl.textContent = workSizeText(bytes);
    if (run === checkRun) mergeSizeEl.textContent = mergeFolderText(bytes);
  } catch (error) {
    if (run === checkRun) workSizeEl.textContent = `The size of work folder 1 could not be read: ${error}`;
  }
}

/** The checkboxes of the working rules of a step. A change keeps the choice in `rulesOff`. */
function rulesElement(rules: string[]): HTMLElement {
  const list = document.createElement("div");
  list.className = "setup-rules";
  rules.forEach((rule, index) => {
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.dataset.rule = String(index);
    box.checked = !rulesOff.has(index);
    box.addEventListener("change", () => {
      if (box.checked) rulesOff.delete(index);
      else rulesOff.add(index);
    });
    label.append(box, rule);
    list.append(label);
  });
  return list;
}

/**
 * One step as a row: the state and the title, then the file, then the text that the step adds and the
 * checkboxes of its rules. A step that is to do is open, so the user sees what Apply changes.
 */
function stepElement(step: Step, root: string): HTMLElement {
  const item = document.createElement("details");
  item.className = step.done ? "done" : step.blocked ? "waits" : "todo";
  item.open = !step.done;
  const summary = document.createElement("summary");
  summary.title = `${step.done ? "Done" : step.blocked ? "Waits" : "To do"}: ${step.title}`;
  const title = document.createElement("span");
  title.className = "step-title";
  title.textContent = step.title;
  // The file relative to the project, as the design shows it; the tooltip keeps the full path.
  const target = document.createElement("span");
  target.className = "step-target";
  const prefix = /[\\/]$/.test(root) ? root : `${root}\\`;
  target.textContent = step.target.startsWith(prefix) ? step.target.slice(prefix.length) : step.target;
  target.title = step.target;
  summary.append(title, target);
  const body = document.createElement("div");
  body.className = "step-body";
  const detail = document.createElement("pre");
  // The reason why the step waits stands first, above what the step adds.
  detail.textContent = step.blocked ? `${step.blocked}\n\n${step.detail}` : step.detail;
  body.append(detail);
  if (step.rules) body.append(rulesElement(step.rules));
  item.append(summary, body);
  return item;
}

/** Dims the rows that need another switch: the gate rows need Task branches. */
function showUnder(options: Options): void {
  for (const row of underEls) {
    const under = (row.dataset.under ?? "").split(" ");
    const holds = under.every((name) => Boolean(options[name as keyof Options]));
    row.classList.toggle("dim", !holds);
  }
}

/** Shows the last full run of every check: the head line, the checks with their exit codes and logs, the tickets. */
function showFullRun(info: FullRunInfo | null | undefined): void {
  const lines = fullRunLines(info);
  const head = document.createElement("div");
  head.className = "full-head";
  head.textContent = lines.head;
  const rows = lines.checks.map((line) => {
    const row = document.createElement("div");
    row.className = "full-result";
    const name = document.createElement("span");
    name.textContent = line.name;
    const exit = document.createElement("span");
    exit.className = line.failed ? "exit failed" : "exit";
    exit.textContent = `${line.exit} · ${line.seconds}`;
    row.append(name, exit);
    if (line.log) {
      const log = line.log;
      const open = document.createElement("button");
      open.type = "button";
      open.className = "full-log";
      open.textContent = "log";
      open.title = `Open the log: ${log.path}`;
      open.addEventListener("click", () => void openViewer({ ...log, host: folderHost } as FileEntry));
      row.append(open);
    }
    return row;
  });
  const tickets = lines.tickets.map((text) => {
    const line = document.createElement("div");
    line.textContent = text;
    return line;
  });
  fullLastEl.replaceChildren(head, ...rows, ...tickets);
}

/** The options to save: the shown ones with the switches and the two fields of the full run as they stand now. */
function currentOptions(): Options {
  const options = { ...shownOptions, ...Object.fromEntries(optionEls.map((el) => [el.dataset.option, el.checked])) } as Options;
  options.fullChecksAt = timeMinutes(fullAtEl.value) ?? shownOptions?.fullChecksAt ?? 0;
  const after = Math.floor(Number(fullAfterEl.value));
  options.fullChecksAfter = Number.isFinite(after) ? Math.min(999, Math.max(0, after)) : (shownOptions?.fullChecksAfter ?? 0);
  const count = Math.floor(Number(workCountEl.value));
  options.workFolderCount = Number.isFinite(count) && count > 0 ? Math.min(4, count) : (shownOptions?.workFolderCount ?? 1);
  // An older host sends no limit of pipeline work runs: the page then sends none, and the box stays closed.
  if (shownOptions?.pipelineFolders !== undefined) {
    const pipeline = Math.floor(Number(pipelineFoldersEl.value));
    options.pipelineFolders = pipelineFoldersEl.value.trim() !== "" && Number.isFinite(pipeline) ? Math.min(4, Math.max(0, pipeline)) : shownOptions.pipelineFolders;
  }
  // An older host sends no size of a group: the page then sends none, and the box stays closed.
  if (shownOptions?.mergeGroupSize !== undefined) {
    const size = Math.floor(Number(mergeGroupSizeEl.value));
    options.mergeGroupSize = mergeGroupSizeEl.value.trim() !== "" && Number.isFinite(size) ? Math.min(10, Math.max(2, size)) : shownOptions.mergeGroupSize;
  }
  const limit = Math.floor(Number(contextLimitEl.value));
  options.workContextLimit = Number.isFinite(limit) && limit > 0 ? Math.min(1000000, Math.max(100000, limit)) : (shownOptions?.workContextLimit ?? 250000);
  // An older host sends no age: the page then sends none, and the box stays closed.
  if (shownOptions?.archiveAgeDays !== undefined) options.archiveAgeDays = archiveAge(archiveAgeEl.value, shownOptions.archiveAgeDays);
  return options;
}

function show(plan: Plan): void {
  // The subtitle of the header: the name of the folder, then its path.
  const name = plan.root.split(/[\\/]/).filter(Boolean).pop() ?? plan.root;
  projectEl.textContent = `${name} · ${plan.root}`;
  shownOptions = plan.options;
  showUnder(plan.options);
  for (const option of optionEls) {
    option.checked = Boolean(plan.options[option.dataset.option as keyof Options]);
    option.disabled = false;
  }
  if (document.activeElement !== fullAtEl) fullAtEl.value = timeText(plan.options.fullChecksAt ?? 0);
  fullAtEl.disabled = !plan.options.fullChecksNightly;
  if (document.activeElement !== fullAfterEl) fullAfterEl.value = String(plan.options.fullChecksAfter ?? 0);
  fullAfterEl.disabled = false;
  showFullRun(plan.fullChecks);
  // The box keeps what the user types while it has the focus; it is open only with the switch on.
  if (document.activeElement !== measureEl) measureEl.value = plan.measureCommands ?? "";
  measureEl.disabled = !plan.options.measureBeforePlan;
  if (document.activeElement !== gateEl) gateEl.value = plan.mergeGate ?? "";
  gateEl.disabled = !plan.options.taskBranches;
  if (document.activeElement !== setupEl) setupEl.value = plan.workSetup ?? "";
  setupEl.disabled = !(plan.options.taskBranches && plan.options.workFolders);
  if (document.activeElement !== workCountEl) workCountEl.value = String(plan.options.workFolderCount ?? 1);
  workCountEl.disabled = !(plan.options.taskBranches && plan.options.workFolders);
  if (document.activeElement !== pipelineFoldersEl) pipelineFoldersEl.value = String(plan.options.pipelineFolders ?? 0);
  pipelineFoldersEl.disabled = workCountEl.disabled || plan.options.pipelineFolders === undefined;
  if (document.activeElement !== mergeGroupSizeEl) mergeGroupSizeEl.value = String(plan.options.mergeGroupSize ?? 10);
  mergeGroupSizeEl.disabled = workCountEl.disabled || !plan.options.mergeFolder || !plan.options.mergeGroup || plan.options.mergeGroupSize === undefined;
  // The size line shows only with both switches on; the walk starts once per open, in the background.
  workSizeEl.hidden = workCountEl.disabled;
  mergeSizeEl.hidden = workCountEl.disabled;
  if (!workCountEl.disabled && !sizeAsked && folder) {
    sizeAsked = true;
    void showWorkSize(folderHost, folder);
  }
  if (document.activeElement !== contextLimitEl) contextLimitEl.value = String(plan.options.workContextLimit ?? 250000);
  contextLimitEl.disabled = false;
  // The age of the archive; a host of an older version knows no archive: the box stays closed.
  const archiveDays = plan.options.archiveAgeDays;
  if (document.activeElement !== archiveAgeEl) archiveAgeEl.value = String(archiveDays ?? ARCHIVE_AGE_DEFAULT);
  archiveAgeEl.disabled = archiveDays === undefined;
  const archiveLine = document.createElement("div");
  archiveLine.className = "full-head";
  archiveLine.textContent = archiveDays === undefined ? "This host is an older Dispatch: it has no archive." : lastRunLine(plan.archiveRun, archiveDays);
  archiveLastEl.replaceChildren(archiveLine);
  for (const el of levelEls) {
    const saved = plan.planLevels?.find((level) => level.level === el.level);
    showChoice(el.model, saved?.model ?? "");
    showChoice(el.effort, saved?.effort ?? "");
    el.model.disabled = el.effort.disabled = !plan.planLevels;
  }
  if (document.activeElement !== checksEl) checksEl.value = plan.checks ?? "";
  checksEl.disabled = false;
  findChecksEl.disabled = false;
  if (document.activeElement !== checksAllEl) checksAllEl.value = plan.checksAll ?? "";
  checksAllEl.disabled = false;
  stepsEl.replaceChildren(...plan.steps.map((step) => stepElement(step, plan.root)));
  const open = plan.steps.filter((step) => !step.done).length;
  const done = plan.steps.length - open;
  allDone = open === 0;
  // The chip of the header, the badge of the tab Steps, the count and the bar above the steps, the dot of the footer.
  todoEl.hidden = plan.steps.length === 0;
  todoEl.textContent = allDone ? "All steps done" : `${open} ${open === 1 ? "step" : "steps"} to do`;
  todoEl.classList.toggle("done", allDone);
  stepsTabEl.dataset.badge = open ? String(open) : "";
  countEl.textContent = `${done} of ${plan.steps.length} done`;
  barEl.style.width = plan.steps.length ? `${Math.round((done / plan.steps.length) * 100)}%` : "0";
  dotEl.hidden = false;
  dotEl.classList.toggle("done", allDone);
  // Apply skips a step that waits; with only such steps open, it has nothing to do.
  const onlyWaits = !allDone && plan.steps.every((step) => step.done || Boolean(step.blocked));
  applyEl.disabled = allDone || onlyWaits;
  commitEl.disabled = !(allDone && plan.git);
  commitEl.title = plan.git ? commitTitle : "The project is not a git repository";
  messageEl.textContent = allDone
    ? "All steps are done. Commit to git commits the setup files."
    : onlyWaits
      ? "The steps that are not done wait; the step says why."
      : "Apply changes the files of the steps that are not done.";
}

/** Shows a value in a selector; a value that the list lacks, such as a full model name, gets its own option. */
function showChoice(select: HTMLSelectElement, value: string): void {
  if (![...select.options].some((option) => option.value === value)) select.append(new Option(value, value));
  select.value = value;
}

/** Asks the backend for the steps, or to do them, and shows the result. */
async function run(
  command: "pipeline_plan" | "pipeline_apply" | "set_project_options" | "set_measure_commands" | "set_merge_gate" | "set_work_setup" | "set_checks" | "set_checks_all" | "find_checks" | "set_plan_levels",
  options?: Options,
  text?: string,
  levels?: PlanLevel[],
): Promise<void> {
  applyEl.disabled = true;
  // The positions of the checked working rules. Apply adds these.
  const rules = [...stepsEl.querySelectorAll<HTMLInputElement>(".setup-rules input:checked")].map((box) => Number(box.dataset.rule));
  try {
    // The caller name of a setup read for the call load record of the host (ticket each-project-is-read-once-in-a-round-not).
    const from = command === "pipeline_plan" ? "setup-window" : undefined;
    show(await call<Plan>(folderHost, command, { cwd: folder, options, rules, text, levels, from }));
  } catch (error) {
    messageEl.textContent = String(error);
  }
}

/**
 * Connects the Setup pipeline button and its dialog. `currentFolder` gives the folder of
 * the focused terminal and its host. `onClose` runs when the dialog closes. `beforeApply` runs
 * with the host and the folder before the setup changes the files.
 */
export function initPipeline(
  currentFolder: () => { host: HostId; folder: string | null | undefined },
  onClose: () => void,
  beforeApply: (host: HostId, folder: string) => Promise<void>,
): void {
  document.querySelector("#setup-pipeline")!.addEventListener("click", () => {
    const current = currentFolder();
    open(current.host, current.folder ?? null);
  });
  // A switch sends the whole options: the two fields of the full run keep their values (ticket scheduled-full-run-of-all-checks).
  for (const option of optionEls) {
    option.addEventListener("change", () => void run("set_project_options", currentOptions()));
  }
  // The time and the count of the full run save when the field changes.
  for (const field of [fullAtEl, fullAfterEl]) {
    field.addEventListener("change", () => {
      if (folder) void run("set_project_options", currentOptions());
    });
  }
  // The list is saved when the box loses the focus, as a file of the project.
  measureEl.addEventListener("change", () => {
    if (folder) void run("set_measure_commands", undefined, measureEl.value);
  });
  // The gate command is saved the same way (ticket task-branches).
  gateEl.addEventListener("change", () => {
    if (folder) void run("set_merge_gate", undefined, gateEl.value);
  });
  // The set-up command of the work folder is saved the same way (ticket work-run-in-the-work-folder).
  setupEl.addEventListener("change", () => {
    if (folder) void run("set_work_setup", undefined, setupEl.value);
  });
  // The number of work folders saves with the options when the field changes (ticket up-to-4-work-folders-more-than-one-task).
  workCountEl.addEventListener("change", () => {
    if (folder) void run("set_project_options", currentOptions());
  });
  // The limit of pipeline work runs saves the same way (ticket pipeline-tickets-use-at-most-a-set).
  pipelineFoldersEl.addEventListener("change", () => {
    if (folder) void run("set_project_options", currentOptions());
  });
  // The most tasks in one group saves the same way (ticket dispatch-starts-the-groups-and-the-cards).
  mergeGroupSizeEl.addEventListener("change", () => {
    if (folder) void run("set_project_options", currentOptions());
  });
  // The context limit of a work run saves the same way (ticket context-limit-for-work-runs).
  contextLimitEl.addEventListener("change", () => {
    if (folder) void run("set_project_options", currentOptions());
  });
  // The age of the archive saves the same way (ticket the-archive-runs-by-itself-with-the).
  archiveAgeEl.addEventListener("change", () => {
    if (folder) void run("set_project_options", currentOptions());
  });
  // The plan model and effort of each ticket level save at each change (ticket when-task-is-automatically-put-into).
  for (const select of levelEls.flatMap((el) => [el.model, el.effort])) {
    select.addEventListener("change", () => {
      const levels = levelEls.map(({ level, model, effort }) => ({ level, model: model.value, effort: effort.value }));
      if (folder) void run("set_plan_levels", undefined, undefined, levels);
    });
  }
  // The list of checks is saved the same way (ticket task-checks).
  checksEl.addEventListener("change", () => {
    if (folder) void run("set_checks", undefined, checksEl.value);
  });
  // The run-everything list of the picker is saved the same way (ticket test-picker-an-agent-picks-the-checks).
  checksAllEl.addEventListener("change", () => {
    if (folder) void run("set_checks_all", undefined, checksAllEl.value);
  });
  // The button sends the text of the box, so a line that the user just typed stays.
  findChecksEl.addEventListener("click", async () => {
    if (!folder) return;
    const count = () => checksEl.value.split("\n").filter((line) => line.trim()).length;
    const before = count();
    findChecksEl.disabled = true;
    await run("find_checks", undefined, checksEl.value);
    findChecksEl.disabled = false;
    const added = count() - before;
    messageEl.textContent = `${added > 0 ? `Find tests added ${added} to the list.` : "Find tests found nothing new."} ${messageEl.textContent}`;
  });
  applyEl.addEventListener("click", async () => {
    if (!folder) return;
    applyEl.disabled = true;
    try {
      await beforeApply(folderHost, folder);
    } catch (error) {
      console.error("the record of the triage role failed", error);
    }
    void run("pipeline_apply");
  });
  commitEl.addEventListener("click", async () => {
    if (!folder) return;
    commitEl.disabled = true;
    try {
      // The button stays off after a commit: the setup files are committed.
      messageEl.textContent = await call<string>(folderHost, "pipeline_commit", { cwd: folder });
    } catch (error) {
      messageEl.textContent = String(error);
      commitEl.disabled = false;
    }
  });
  cleanBuildsEl.addEventListener("click", async () => {
    if (!folder) return;
    const [host, target] = [folderHost, folder];
    cleanBuildsEl.disabled = true;
    buildsStateEl.textContent = "Cleaning…";
    try {
      const result = await call<CleanResult>(host, "build_clean", { cwd: target });
      await showBuilds(host, target, cleanText(result));
    } catch (error) {
      buildsStateEl.textContent = `The clean failed: ${error}`;
      cleanBuildsEl.disabled = false;
    }
  });
  document.querySelector("#setup-close")!.addEventListener("click", () => dialog.close());
  document.querySelector("#setup-close-top")!.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    onClose();
    const waiting = pending;
    pending = null;
    waiting?.(allDone);
  });
}

/** Shows the dialog with the steps of a folder of a host. Without a folder it says so. */
function open(host: HostId, target: string | null): void {
  folder = target;
  folderHost = host;
  allDone = false;
  rulesOff.clear();
  projectEl.textContent = "";
  stepsEl.replaceChildren();
  todoEl.hidden = true;
  todoEl.textContent = "";
  todoEl.classList.remove("done");
  stepsTabEl.dataset.badge = "";
  countEl.textContent = "";
  barEl.style.width = "0";
  dotEl.hidden = true;
  dotEl.classList.remove("done");
  for (const row of underEls) row.classList.remove("dim");
  messageEl.textContent = "";
  applyEl.disabled = true;
  commitEl.disabled = true;
  for (const option of optionEls) option.disabled = true;
  measureEl.value = "";
  measureEl.disabled = true;
  gateEl.value = "";
  gateEl.disabled = true;
  setupEl.value = "";
  setupEl.disabled = true;
  workCountEl.value = "";
  workCountEl.disabled = true;
  pipelineFoldersEl.value = "";
  pipelineFoldersEl.disabled = true;
  mergeGroupSizeEl.value = "";
  mergeGroupSizeEl.disabled = true;
  contextLimitEl.value = "";
  contextLimitEl.disabled = true;
  archiveAgeEl.value = "";
  archiveAgeEl.disabled = true;
  archiveLastEl.replaceChildren();
  for (const el of levelEls) el.model.disabled = el.effort.disabled = true;
  workSizeEl.textContent = "";
  mergeSizeEl.textContent = "";
  workSizeEl.hidden = true;
  sizeAsked = false;
  checksEl.value = "";
  checksEl.disabled = true;
  findChecksEl.disabled = true;
  checksAllEl.value = "";
  checksAllEl.disabled = true;
  shownOptions = null;
  fullAtEl.value = "";
  fullAtEl.disabled = true;
  fullAfterEl.value = "";
  fullAfterEl.disabled = true;
  fullLastEl.replaceChildren();
  checkRun += 1;
  delete checkEl.dataset.state;
  checkStateEl.textContent = "";
  checkListEl.replaceChildren();
  buildsEl.hidden = true;
  buildsStateEl.textContent = "";
  buildsListEl.replaceChildren();
  cleanBuildsEl.disabled = true;
  tabs.show();
  dialog.showModal();
  if (folder) {
    void run("pipeline_plan");
    checkRules(host, folder);
    void showBuilds(host, folder);
  } else messageEl.textContent = "The focused terminal has no folder.";
}

/** Shows the Setup pipeline window for a folder of a host: the Setup button of each project (topbar-projects). */
export function showSetup(host: HostId, target: string): void {
  open(host, target);
}

/** Whether a project has a step of the setup that is not done. It changes no file. */
export async function setupNeeded(host: HostId, root: string): Promise<boolean> {
  const plan = await call<Plan>(host, "pipeline_plan", { cwd: root, rules: [], from: "setup-needed" });
  return plan.steps.some((step) => !step.done);
}

/** The steps of the setup of a project with their state, for the mark of its Setup button (ticket setup-attention). It changes no file. */
export async function setupTodo(host: HostId, root: string): Promise<{ steps: { title: string; done: boolean }[]; planLevels?: PlanLevel[] }> {
  const plan = await call<Plan>(host, "pipeline_plan", { cwd: root, rules: [], from: "setup-todo" });
  // An older host sends no plan levels.
  return { steps: plan.steps.map((step) => ({ title: step.title, done: step.done })), planLevels: plan.planLevels };
}

/**
 * Opens the Setup pipeline window for a project and waits until the user closes it. Gives true
 * when every step was done at that time: the user clicked Apply, or nothing was to do.
 */
export function openSetup(host: HostId, root: string): Promise<boolean> {
  return new Promise((resolve) => {
    pending = resolve;
    open(host, root);
  });
}
