//! The actions of a project (ticket project-actions): the buttons of the Actions panel. An action
//! has a name and one or more steps. A step is a command on the computer of the project in the
//! project folder, or a Claude task: a brief that goes through the pipeline as a ticket (plan run,
//! work run, report), or a show step: the viewer of Dispatch shows a file
//! or a folder of the project, the output of the step before (ticket
//! actions-a-step-that-opens-a-viewer), or a web address that the host loads into a copy file
//! (ticket a-web-address-as-the-source-of-a-show). A click on Run starts the first step; the driver
//! window calls `action_step` when a step ended well, and the chain stops at the first step that
//! fails. An action with a schedule that is on also starts by itself (ticket
//! add-scheduled-tasks-button-to-the): the driver window calls `action_schedule_run`, which starts
//! what is due. Without such a schedule nothing here runs at a start or on a timer.
//!
//! The definitions live in `.dispatch/actions.json`, each run in `.dispatch/actions/<run>.json`, and
//! each schedule in `.dispatch/schedules/<action-id>.json`, which stays on this computer.
//! The reads and writes of a run file take the read lock of the task list, so a poll never sees
//! a half-written file.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::core::err;
use crate::core::info::{git, NoWindow};
use crate::core::pipeline::{self, write_file, Project};
use crate::core::tickets;

/// The most steps of one action.
const MAX_STEPS: usize = 10;
/// The longest name of an action, in characters.
const NAME_MAX: usize = 80;
/// The output tail of a command step: this many lines, each cut to `LINE_CHARS` characters.
const OUTPUT_LINES: usize = 200;
const LINE_CHARS: usize = 400;
/// The time limit of a command step without its own, in seconds.
const DEFAULT_LIMIT: u64 = 3600;
/// The runs of an action that the panel gets, newest first.
const RUNS_SHOWN: usize = 10;
/// The most commits that `{commits}` gives; a line names the rest.
const COMMITS_MAX: usize = 200;
/// The note of a command step whose process ended with Dispatch.
const ORPHAN_NOTE: &str = "Dispatch ended while the command ran";
/// The time limit of the load of a web address, in seconds.
const FETCH_SECONDS: u64 = 30;
/// The largest body of a web address: the limit of `file_read` (`MAX_VIEW_BYTES` in info.rs).
const FETCH_BYTES: u64 = 50 * 1024 * 1024;
/// The note of a show step whose web address loaded when Dispatch ended.
const FETCH_ORPHAN_NOTE: &str = "Dispatch ended while the page loaded";

/// One step of an action, as the definitions file and the editor write it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Step {
    /// A shell command in the project folder: `cmd.exe /d /s /c` on Windows, `sh -c` elsewhere.
    Command {
        command: String,
        /// The time limit in seconds; none: `DEFAULT_LIMIT`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u64>,
    },
    /// A task through the pipeline: the brief text and the ticket id, both with placeholders.
    Claude {
        brief: String,
        ticket: String,
        /// "Approve the plan by itself": the driver approves a plan without a HOLD decision.
        #[serde(default)]
        auto: bool,
    },
    /// The viewer of the window that clicked Run shows a source: a file or folder of the project
    /// (relative to the project folder, or absolute), `{output}`, the output of the step before,
    /// or a web address (`http://` or `https://`).
    Show { source: String },
}

/// One action of the Actions panel.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Action {
    pub id: String,
    pub name: String,
    pub steps: Vec<Step>,
}

/// The definitions file.
#[derive(Serialize, Deserialize, Default)]
struct Definitions {
    #[serde(default)]
    actions: Vec<Action>,
}

/// One step of a run: the step of the definition at the click, with the placeholders expanded,
/// and what happened.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RunStep {
    /// `command`, `claude` or `show`.
    kind: String,
    /// The command, the brief text, or the source of a show step.
    text: String,
    /// The ticket of a Claude step; empty for a command.
    ticket: String,
    auto: bool,
    /// The time limit of a command step in seconds.
    limit: u64,
    /// `waiting`, `running`, `done` or `failed`.
    state: String,
    started: Option<u64>,
    ended: Option<u64>,
    /// The exit code of a command step, `timeout` after the limit; none before the end.
    exit: Option<String>,
    /// The last lines of the output of a command step, stdout and stderr together; for a show step
    /// the folder listing, or the output of the command step before it.
    output: String,
    /// Why the step failed or waits, in words; empty else.
    note: String,
    /// The process of Dispatch that runs the command or loads the web address, while it runs.
    owner: Option<u32>,
    /// The run whose result this step shows, when a start at a later step copied it; empty when
    /// the step ran in this run.
    from: String,
    /// The commit at the start of the step; empty without git, and in a run older than the field.
    head: String,
    /// The uncommitted files at the start of the step (`git status --porcelain`, without `.dispatch`).
    dirty: String,
    /// What the viewer shows for a show step: `text`, `markdown`, `image`, `html` or `folder`; empty
    /// before the end and for the other kinds.
    view: String,
    /// The absolute path that the viewer reads for a show step; empty for the output of a command step.
    target: String,
}

/// One run of an action.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ActionRun {
    /// The name of the run file: `<action-id>-<yyyyMMdd-HHmmss>`.
    id: String,
    action: String,
    name: String,
    started: u64,
    ended: Option<u64>,
    /// `running`, `held`, `done` or `failed`.
    state: String,
    /// The index of the current step.
    step: usize,
    /// The placeholders, expanded once at the click.
    values: BTreeMap<String, String>,
    steps: Vec<RunStep>,
    /// Why the run failed, in words; empty else.
    note: String,
    /// The schedule of the action started the run, not a click.
    scheduled: bool,
}

/// When an action starts by itself: one time of the day on chosen weekdays (user decision 2 of
/// ticket add-scheduled-tasks-button-to-the). `since` and `last` are readings of the local clock
/// (`local_millis`), so the hour of a clock change moves neither of them past the set time.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Schedule {
    /// The minutes since midnight, local time: 0 to 1439.
    at: u16,
    /// The weekdays, 0 = Sunday to 6 = Saturday, sorted.
    days: Vec<u8>,
    on: bool,
    /// When the user set this time and these days or switched it on: an earlier time starts nothing.
    since: u64,
    /// When the schedule last started the action or tried to; 0 before the first time.
    last: u64,
    /// Why the last start was refused, in words; empty else.
    note: String,
}

/// The actions of a project and the last runs of each, for the task list.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ActionList {
    actions: Vec<Action>,
    /// At most `RUNS_SHOWN` runs per action, newest first.
    runs: Vec<ActionRun>,
    /// Why the definitions file could not be read; empty else.
    error: String,
    /// The schedule of each action that has one on this computer, by the id of the action.
    schedules: BTreeMap<String, Schedule>,
}

impl ActionList {
    /// A running run is at a Claude step of this ticket with "Approve the plan by itself".
    pub(crate) fn approves(&self, ticket: &str) -> bool {
        self.runs.iter().any(|run| {
            run.state == "running" && run.steps.get(run.step).is_some_and(|step| step.kind == "claude" && step.auto && step.state == "running" && step.ticket == ticket)
        })
    }
}

/// The command steps and the web loads that this process runs now, by the path of their run file.
static RUNNING: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64)
}

/// A moment as `yyyyMMdd-HHmmss` (UTC), for the name of a run file.
fn stamp(millis: u64) -> String {
    let digits: String = tickets::iso(millis).chars().filter(char::is_ascii_digit).take(14).collect();
    format!("{}-{}", &digits[..8], &digits[8..])
}

/// The id of an action is a file name: letters, digits, `-`, `_`, `.`, at most 64 characters.
fn check_id(id: &str) -> Result<(), String> {
    if id.chars().count() > 64 {
        return Err(format!("the action id {id} is longer than 64 characters"));
    }
    pipeline::check_ticket(id).map_err(|_| format!("invalid action id: {id}"))
}

/// The rules of a definition: a name, 1 to `MAX_STEPS` steps, each with text; a command of one
/// line; a ticket id of letters, digits, `-`, `_`, `.` and `{...}` placeholders.
fn check_action(action: &Action) -> Result<(), String> {
    check_id(&action.id)?;
    let name = action.name.trim();
    if name.is_empty() {
        return Err("the action has no name".to_string());
    }
    if name.chars().count() > NAME_MAX {
        return Err(format!("the name is longer than {NAME_MAX} characters"));
    }
    if action.steps.is_empty() || action.steps.len() > MAX_STEPS {
        return Err(format!("an action has 1 to {MAX_STEPS} steps"));
    }
    for (at, step) in action.steps.iter().enumerate() {
        let number = at + 1;
        match step {
            Step::Command { command, limit } => {
                if command.trim().is_empty() {
                    return Err(format!("step {number} has no command"));
                }
                if command.contains(['\n', '\r']) {
                    return Err(format!("the command of step {number} has more than one line; join the commands with &&"));
                }
                if limit.is_some_and(|limit| limit == 0 || limit > 86_400) {
                    return Err(format!("the time limit of step {number} is 1 to 86400 seconds"));
                }
            }
            Step::Claude { brief, ticket, .. } => {
                if brief.trim().is_empty() {
                    return Err(format!("step {number} has no brief"));
                }
                if ticket.is_empty() || !ticket.chars().all(|c| c.is_ascii_alphanumeric() || "-_.{}".contains(c)) {
                    return Err(format!("the ticket of step {number} has letters, digits, -, _, . and {{placeholders}} only"));
                }
            }
            Step::Show { source } => {
                if source.trim().is_empty() {
                    return Err(format!("step {number} has no source"));
                }
                if source.contains(['\n', '\r']) {
                    return Err(format!("the source of step {number} has more than one line"));
                }
            }
        }
    }
    Ok(())
}

/// The definitions of a project; none without the file. A file that is not correct JSON is an error.
fn read_definitions(project: &Project) -> Result<Vec<Action>, String> {
    definitions(project, None)
}

/// The definitions of a project, as `read_definitions` gives them. With `look` (the look of a task
/// read) the parsed file comes through the kept results of the task files: the file is opened only
/// when its stamp changed. Without it the file is read from the disk.
fn definitions(project: &Project, look: Option<&pipeline::TaskLook>) -> Result<Vec<Action>, String> {
    let path = project.actions_file();
    let parse = |text: &str| {
        serde_json::from_str::<Definitions>(text.trim_start_matches('\u{feff}'))
            .map(|definitions| definitions.actions)
            .map_err(|error| format!("{} is not correct JSON: {error}", path.display()))
    };
    match look {
        Some(look) => look.part(&path, parse).map_or_else(|| Ok(Vec::new()), |part| (*part).clone()),
        None => fs::read_to_string(&path).map_or_else(|_| Ok(Vec::new()), |text| parse(&text)),
    }
}

fn write_definitions(project: &Project, actions: Vec<Action>) -> Result<(), String> {
    let text = serde_json::to_string_pretty(&Definitions { actions }).map_err(err)?;
    write_file(&project.actions_file(), &format!("{text}\n"))
}

fn run_path(project: &Project, id: &str) -> PathBuf {
    project.actions_dir().join(format!("{id}.json"))
}

fn read_run(project: &Project, id: &str) -> Result<ActionRun, String> {
    check_id(id).map_err(|_| format!("invalid run id: {id}"))?;
    let path = run_path(project, id);
    let text = fs::read_to_string(&path).map_err(|error| format!("no run {id}: {error}"))?;
    serde_json::from_str(&text).map_err(|error| format!("{} is not correct JSON: {error}", path.display()))
}

/// Writes a run file through a temporary file and a rename: a reader sees the old or the new one.
fn write_run(project: &Project, run: &ActionRun) -> Result<(), String> {
    let path = run_path(project, &run.id);
    let temp = path.with_extension("tmp");
    let text = serde_json::to_string_pretty(run).map_err(err)?;
    write_file(&temp, &format!("{text}\n"))?;
    fs::rename(&temp, &path).map_err(|error| format!("{}: {error}", path.display()))
}

/// Every run of the project that reads.
fn read_runs(project: &Project) -> Vec<ActionRun> {
    runs(project, None)
}

/// Every run of the project that reads, as `read_runs` gives them. With `look` (the look of a task
/// read) the run files are those of its list of the folder, and each parsed run comes through the
/// kept results of the task files: a run file is opened only when its stamp changed (ticket
/// the-git-ticket-action-and-save-steps-run). Without it each run file is read from the disk.
fn runs(project: &Project, look: Option<&pipeline::TaskLook>) -> Vec<ActionRun> {
    let dir = project.actions_dir();
    match look {
        Some(look) => look
            .files_with(&dir, "json")
            .into_iter()
            .filter_map(|(_, path, _)| (*look.part(&path, |text| serde_json::from_str::<ActionRun>(text).ok())?).clone())
            .collect(),
        None => pipeline::files_with(&dir, "json")
            .into_iter()
            .filter_map(|(_, path, _)| serde_json::from_str::<ActionRun>(&fs::read_to_string(path).ok()?).ok())
            .collect(),
    }
}

/// Whether a process lives.
fn alive(pid: u32) -> bool {
    crate::core::info::parent_pids().contains_key(&pid)
}

/// Marks a command step or the load of a web address `failed` whose process ended with Dispatch:
/// this process does not run it, and the process of Dispatch that started it ended. Writes the
/// changed run files.
fn mark_orphans(project: &Project, runs: &mut [ActionRun]) {
    let own = std::process::id();
    let running = RUNNING.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
    for run in runs.iter_mut().filter(|run| run.state == "running") {
        let path = run_path(project, &run.id);
        let Some(step) = run.steps.get_mut(run.step) else { continue };
        if !matches!(step.kind.as_str(), "command" | "show") || step.state != "running" {
            continue;
        }
        let orphan = match step.owner {
            Some(owner) if owner == own => !running.contains(&path),
            Some(owner) => !alive(owner),
            None => true,
        };
        if !orphan {
            continue;
        }
        let at = now();
        let note = if step.kind == "show" { FETCH_ORPHAN_NOTE } else { ORPHAN_NOTE };
        step.state = "failed".to_string();
        step.ended = Some(at);
        step.owner = None;
        step.note = note.to_string();
        run.state = "failed".to_string();
        run.ended = Some(at);
        run.note = format!("step {}: {note}", run.step + 1);
        if let Err(error) = write_run(project, run) {
            eprintln!("action run not marked failed: {error}");
        }
    }
}

/// The actions of a project and their last runs, from the disk. The caller holds the read lock.
pub(crate) fn list(project: &Project) -> ActionList {
    list_with(project, None)
}

/// The actions of a project and their last runs, for `task_list`: with `look`, the look of the
/// task read, the files come through it (`definitions`, `runs`). The caller holds the read lock.
pub(crate) fn list_with(project: &Project, look: Option<&pipeline::TaskLook>) -> ActionList {
    let (actions, error) = match definitions(project, look) {
        Ok(actions) => (actions, String::new()),
        Err(error) => (Vec::new(), error),
    };
    let mut runs = runs(project, look);
    mark_orphans(project, &mut runs);
    runs.retain(|run| actions.iter().any(|action| action.id == run.action));
    runs.sort_by(|a, b| b.started.cmp(&a.started).then_with(|| b.id.cmp(&a.id)));
    let mut count: HashMap<String, usize> = HashMap::new();
    runs.retain(|run| {
        let seen = count.entry(run.action.clone()).or_default();
        *seen += 1;
        *seen <= RUNS_SHOWN
    });
    let mut schedules = schedules(project, look);
    schedules.retain(|id, _| actions.iter().any(|action| action.id == *id));
    ActionList { actions, runs, error, schedules }
}

fn schedule_path(project: &Project, id: &str) -> PathBuf {
    project.schedules_dir().join(format!("{id}.json"))
}

/// Every schedule of the project that reads, by the id of its action; with `look` as `runs`.
fn schedules(project: &Project, look: Option<&pipeline::TaskLook>) -> BTreeMap<String, Schedule> {
    let dir = project.schedules_dir();
    let parse = |text: &str| serde_json::from_str::<Schedule>(text).ok();
    match look {
        Some(look) => look.files_with(&dir, "json").into_iter().filter_map(|(id, path, _)| Some((id, (*look.part(&path, parse)?).clone()?))).collect(),
        None => pipeline::files_with(&dir, "json").into_iter().filter_map(|(id, path, _)| Some((id, parse(&fs::read_to_string(path).ok()?)?))).collect(),
    }
}

/// Writes a schedule file through a temporary file and a rename, as `write_run` does.
fn write_schedule(project: &Project, id: &str, schedule: &Schedule) -> Result<(), String> {
    let path = schedule_path(project, id);
    let temp = path.with_extension("tmp");
    let text = serde_json::to_string_pretty(schedule).map_err(err)?;
    write_file(&temp, &format!("{text}\n"))?;
    fs::rename(&temp, &path).map_err(|error| format!("{}: {error}", path.display()))
}

const DAY: i64 = 86_400_000;

/// A moment as a reading of the local clock, in milliseconds; `offset` is `getTimezoneOffset` of the
/// window in minutes.
fn local_millis(now: u64, offset: i32) -> u64 {
    (now as i64 - i64::from(offset) * 60_000).max(0) as u64
}

/// Whether a schedule is due at `local` (`local_millis`): the latest set time at or before now came
/// after the schedule was set and after its last start. Many missed times give one start (user
/// decision 3 of ticket add-scheduled-tasks-button-to-the).
fn schedule_due(schedule: &Schedule, local: u64) -> bool {
    if !schedule.on {
        return false;
    }
    let local = local as i64;
    let today = local.div_euclid(DAY);
    // 8 days: a weekly schedule before its time today counts from the same weekday of last week.
    let latest = (0..=7).map(|back| today - back).find_map(|day| {
        // The day 0 (1970-01-01) was a Thursday.
        let weekday = (day + 4).rem_euclid(7) as u8;
        let time = day * DAY + i64::from(schedule.at.min(1439)) * 60_000;
        (schedule.days.contains(&weekday) && time <= local).then_some(time)
    });
    latest.is_some_and(|time| time > schedule.since.max(schedule.last) as i64)
}

/// The names (`<run>.json`) of the run files that can move into the archive (ticket
/// old-runs-of-the-actions-move-to-the). Per field `action`, sorted as `list` sorts, a run stays
/// when it is among the `RUNS_SHOWN` newest, runs or is held, or its newest time is younger than
/// `age`. Only files that parse as a run count; no run file is written.
fn old_runs(project: &Project, now: u64, age: u64) -> Vec<String> {
    let mut runs: Vec<(String, ActionRun)> = pipeline::files_with(&project.actions_dir(), "json")
        .into_iter()
        .filter_map(|(_, path, _)| {
            let run = serde_json::from_str::<ActionRun>(&fs::read_to_string(&path).ok()?).ok()?;
            Some((path.file_name()?.to_string_lossy().into_owned(), run))
        })
        .collect();
    runs.sort_by(|(_, a), (_, b)| b.started.cmp(&a.started).then_with(|| b.id.cmp(&a.id)));
    let mut count: HashMap<String, usize> = HashMap::new();
    let mut names = Vec::new();
    for (name, run) in runs {
        let seen = count.entry(run.action.clone()).or_default();
        *seen += 1;
        let newest = run.ended.map_or(run.started, |ended| ended.max(run.started));
        let young = now.saturating_sub(newest) < age;
        if *seen <= RUNS_SHOWN || matches!(run.state.as_str(), "running" | "held") || young {
            continue;
        }
        names.push(name);
    }
    names.sort();
    names
}

/// Moves the old run files of the project into `archive/actions/` and gives their count (ticket
/// old-runs-of-the-actions-move-to-the; `docs/archive.md`). The caller holds the read lock.
pub(crate) fn archive_runs(project: &Project, now: u64, age: u64) -> Result<usize, String> {
    crate::core::archive::move_runs(project, &old_runs(project, now, age))
}

/// The next version after a tag: the tag without `v` with its last number plus one; `0.0.1`
/// without a tag; empty when the last part is no number.
fn next_version(tag: &str) -> String {
    let bare = tag.strip_prefix('v').unwrap_or(tag);
    if bare.is_empty() {
        return "0.0.1".to_string();
    }
    let (head, last) = bare.rsplit_once('.').map_or(("", bare), |(head, last)| (head, last));
    match last.parse::<u64>() {
        Ok(number) if head.is_empty() => (number + 1).to_string(),
        Ok(number) => format!("{head}.{}", number + 1),
        Err(_) => String::new(),
    }
}

/// The placeholders of a run: `{date}` (UTC, `YYYY-MM-DD`), `{last_tag}`, `{next}`, `{commits}`
/// since the last tag (`%h %s`, the whole log without a tag) and `{project}` (the root folder).
fn placeholder_values(project: &Project, at: u64) -> BTreeMap<String, String> {
    let last_tag = git(&project.root, &["describe", "--tags", "--abbrev=0"]).map(|tag| tag.trim().to_string()).unwrap_or_default();
    let range = if last_tag.is_empty() { "HEAD".to_string() } else { format!("{last_tag}..HEAD") };
    let log = git(&project.root, &["log", &range, "--format=%h %s"]).unwrap_or_default();
    let lines: Vec<&str> = log.lines().map(str::trim_end).filter(|line| !line.is_empty()).collect();
    let mut commits = lines.iter().take(COMMITS_MAX).copied().collect::<Vec<_>>().join("\n");
    if lines.len() > COMMITS_MAX {
        commits.push_str(&format!("\n… and {} more commits", lines.len() - COMMITS_MAX));
    }
    BTreeMap::from([
        ("date".to_string(), tickets::iso(at)[..10].to_string()),
        ("next".to_string(), next_version(&last_tag)),
        ("last_tag".to_string(), last_tag),
        ("commits".to_string(), commits),
        ("project".to_string(), project.root.display().to_string()),
    ])
}

/// A text with each `{name}` of the values replaced in one pass; an unknown `{word}` stays.
pub(crate) fn expand(text: &str, values: &BTreeMap<String, String>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        match after.find('}').map(|close| (close, &after[..close])) {
            Some((close, key)) if values.contains_key(key) => {
                out.push_str(&values[key]);
                rest = &after[close + 1..];
            }
            _ => {
                out.push('{');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// Saves an action: a new id adds it, a known id replaces it (a rename keeps the id and the runs).
/// Gives the actions with their runs.
pub fn action_save(cwd: String, action: Action) -> Result<ActionList, String> {
    let project = Project::find(&cwd)?;
    let action = Action { name: action.name.trim().to_string(), ..action };
    check_action(&action)?;
    let lock = pipeline::read_lock(&project.root);
    let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut actions = read_definitions(&project)?;
    match actions.iter_mut().find(|known| known.id == action.id) {
        Some(known) => *known = action,
        None => {
            // A schedule file that an earlier action of this id left (deleted on another computer)
            // must not start the new action.
            let _ = fs::remove_file(schedule_path(&project, &action.id));
            actions.push(action);
        }
    }
    write_definitions(&project, actions)?;
    Ok(list(&project))
}

/// Deletes an action, its schedule, its run files and the copies of their web addresses. Refused while a run of
/// it runs or waits.
pub fn action_delete(cwd: String, id: String) -> Result<ActionList, String> {
    let project = Project::find(&cwd)?;
    let lock = pipeline::read_lock(&project.root);
    let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut actions = read_definitions(&project)?;
    let Some(at) = actions.iter().position(|action| action.id == id) else { return Err(format!("no action {id}")) };
    let runs = read_runs(&project);
    if runs.iter().any(|run| run.action == id && matches!(run.state.as_str(), "running" | "held")) {
        return Err(format!("the action {} runs now", actions[at].name));
    }
    actions.remove(at);
    write_definitions(&project, actions)?;
    let _ = fs::remove_file(schedule_path(&project, &id));
    for run in runs.iter().filter(|run| run.action == id) {
        let _ = fs::remove_file(run_path(&project, &run.id));
        let _ = fs::remove_dir_all(web_dir(&project).join(&run.id));
    }
    // The archived runs of the action go too (decision 2 of ticket old-runs-of-the-actions-move-to-the).
    let archived: Vec<PathBuf> = pipeline::files_with(&crate::core::archive::actions_dir(&project), "json")
        .into_iter()
        .filter_map(|(_, path, _)| {
            let run = serde_json::from_str::<ActionRun>(&fs::read_to_string(&path).ok()?).ok()?;
            (run.action == id).then(|| {
                let _ = fs::remove_dir_all(web_dir(&project).join(&run.id));
                path
            })
        })
        .collect();
    if !archived.is_empty() {
        let _mark = pipeline::ArchiveMark::new(&project);
        for path in archived {
            let _ = fs::remove_file(path);
        }
    }
    Ok(list(&project))
}

/// Starts the plan run of a ticket through the worker script; a test gives a fake.
type Start<'a> = &'a dyn Fn(&Project, &[&str]) -> Result<String, String>;

fn script_start(project: &Project, args: &[&str]) -> Result<String, String> {
    pipeline::run_script(project, args)
}

/// Runs an action: the click on Run. Expands the placeholders, writes the run file and starts
/// the first step. Refused while a run of the same action runs or waits.
pub fn action_run(cwd: String, id: String) -> Result<ActionRun, String> {
    run_with(&cwd, &id, false, &script_start)
}

/// Saves the schedule of an action: its time, its weekdays and its switch. A new time, new days or
/// a switch to on counts from now, so a time that passed already starts nothing. `offset` is
/// `getTimezoneOffset` of the window. Gives the actions with their runs and schedules.
pub fn action_schedule(cwd: String, id: String, at: u16, days: Vec<u8>, on: bool, offset: i32) -> Result<ActionList, String> {
    schedule_at(&cwd, &id, at, days, on, now(), offset)
}

/// `action_schedule` with the clock as an argument; a test moves it.
fn schedule_at(cwd: &str, id: &str, at: u16, mut days: Vec<u8>, on: bool, now: u64, offset: i32) -> Result<ActionList, String> {
    let project = Project::find(cwd)?;
    check_id(id)?;
    if at > 1439 {
        return Err("the time is 00:00 to 23:59".to_string());
    }
    days.sort_unstable();
    days.dedup();
    if days.iter().any(|day| *day > 6) {
        return Err("a weekday is 0 (Sunday) to 6 (Saturday)".to_string());
    }
    if on && days.is_empty() {
        return Err("tick at least one weekday".to_string());
    }
    let lock = pipeline::read_lock(&project.root);
    let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if !read_definitions(&project)?.iter().any(|action| action.id == id) {
        return Err(format!("no action {id}"));
    }
    pipeline::ignore_line(&project, pipeline::SCHEDULES_IGNORE)?;
    let old = schedules(&project, None).remove(id).unwrap_or_default();
    if (old.at, &old.days, old.on) != (at, &days, on) {
        write_schedule(&project, id, &Schedule { at, days, on, since: local_millis(now, offset), last: old.last, note: String::new() })?;
    }
    Ok(list(&project))
}

/// Starts each action whose schedule is due, as a click on Run does; the driver window calls it at
/// most once a minute. The start is written down before it happens, so nothing starts twice, and a
/// refused start (the action still runs) leaves its reason in the schedule and waits for the next
/// set time. Gives the ids of the actions that were due.
pub fn action_schedule_run(cwd: String, offset: i32) -> Result<Vec<String>, String> {
    schedule_run_at(&cwd, now(), offset, &script_start)
}

/// `action_schedule_run` with the clock and the start of a plan run as arguments, for the tests.
fn schedule_run_at(cwd: &str, now: u64, offset: i32, start: Start) -> Result<Vec<String>, String> {
    let project = Project::find(cwd)?;
    let local = local_millis(now, offset);
    let mut due = Vec::new();
    {
        let lock = pipeline::read_lock(&project.root);
        let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut schedules = schedules(&project, None);
        for action in read_definitions(&project)? {
            let Some(schedule) = schedules.remove(&action.id).filter(|schedule| schedule_due(schedule, local)) else { continue };
            // Without the written start the action would start again at each call.
            match write_schedule(&project, &action.id, &Schedule { last: local, note: String::new(), ..schedule }) {
                Ok(()) => due.push(action.id),
                Err(error) => eprintln!("scheduled action {} not started: {error}", action.id),
            }
        }
    }
    // `run_with` takes the read lock itself.
    for id in &due {
        let Err(error) = run_with(cwd, id, true, start) else { continue };
        let lock = pipeline::read_lock(&project.root);
        let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(schedule) = schedules(&project, None).remove(id) {
            if let Err(error) = write_schedule(&project, id, &Schedule { note: error, ..schedule }) {
                eprintln!("the refused start of the scheduled action {id} is not noted: {error}");
            }
        }
    }
    Ok(due)
}

/// Moves a run on: the driver window calls it when the current step waits, or when the task of a
/// running Claude step ended. A Claude step that ended well is closed and the next step starts; a
/// step that failed stops the run. Refused while the current step still runs, and for a run that
/// ended, so two windows start nothing twice.
pub fn action_step(cwd: String, run: String) -> Result<ActionRun, String> {
    advance(&cwd, &run, &script_start)
}

fn run_with(cwd: &str, id: &str, scheduled: bool, start: Start) -> Result<ActionRun, String> {
    let project = Project::find(cwd)?;
    let run = {
        let lock = pipeline::read_lock(&project.root);
        let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let actions = read_definitions(&project)?;
        let action = actions.iter().find(|action| action.id == id).ok_or_else(|| format!("no action {id}"))?;
        if read_runs(&project).iter().any(|run| run.action == action.id && matches!(run.state.as_str(), "running" | "held")) {
            return Err(format!("the action {} runs already", action.name));
        }
        let at = now();
        let values = placeholder_values(&project, at);
        let steps = run_steps(action, &values);
        let run_id = free_run_id(&project, &action.id, at);
        let run = ActionRun { id: run_id, action: action.id.clone(), name: action.name.clone(), started: at, state: "running".to_string(), values, steps, scheduled, ..ActionRun::default() };
        write_run(&project, &run)?;
        run
    };
    advance(cwd, &run.id, start)
}

/// The steps of a new run: each step of the definition with the placeholders expanded, `waiting`.
fn run_steps(action: &Action, values: &BTreeMap<String, String>) -> Vec<RunStep> {
    action
        .steps
        .iter()
        .map(|step| match step {
            Step::Command { command, limit } => RunStep {
                kind: "command".to_string(),
                text: expand(command, values),
                limit: limit.unwrap_or(DEFAULT_LIMIT),
                state: "waiting".to_string(),
                ..RunStep::default()
            },
            Step::Claude { brief, ticket, auto } => RunStep {
                kind: "claude".to_string(),
                text: expand(brief, values),
                ticket: expand(ticket, values),
                auto: *auto,
                state: "waiting".to_string(),
                ..RunStep::default()
            },
            Step::Show { source } => RunStep {
                kind: "show".to_string(),
                text: expand(source.trim(), values),
                state: "waiting".to_string(),
                ..RunStep::default()
            },
        })
        .collect()
}

/// A run id that no run file has: `<action>-<yyyyMMdd-HHmmss>`, else with `-2`, `-3`, …
fn free_run_id(project: &Project, action: &str, at: u64) -> String {
    let base = format!("{action}-{}", stamp(at));
    let mut run_id = base.clone();
    let mut n = 2;
    while run_path(project, &run_id).exists() {
        run_id = format!("{base}-{n}");
        n += 1;
    }
    run_id
}

/// The answer to a start at the failed step: the new run, or the changes of the project that the
/// user must see first (ticket a-failed-action-can-start-again-at-the).
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ActionResume {
    /// The new run; none when the changes wait for the user.
    run: Option<ActionRun>,
    /// The changes of the project since the failed step started, one sentence each.
    changes: Vec<String>,
}

/// The line of a run without a recorded project state: older than the check, or no git.
const OLDER_CHANGE: &str = "This run is older than the check, or the project has no git: Dispatch cannot tell whether the project changed.";

/// The state of the project: the commit (`git rev-parse HEAD`) and the uncommitted files outside
/// `.dispatch`, which holds the run files themselves. Both empty without git.
fn project_state(project: &Project) -> (String, String) {
    let head = git(&project.root, &["rev-parse", "HEAD"]).map(|head| head.trim().to_string()).unwrap_or_default();
    let dirty = git(&project.root, &["status", "--porcelain", "--untracked-files=all", "--", ".", ":(exclude).dispatch"]).unwrap_or_default();
    (head, dirty.trim_end().to_string())
}

/// The changes of the project since a step started, one sentence each; none when it is the same.
fn changes_since(project: &Project, step: &RunStep, number: usize) -> Vec<String> {
    if step.head.is_empty() {
        return vec![OLDER_CHANGE.to_string()];
    }
    let (head, dirty) = project_state(project);
    let short = |commit: &str| commit.chars().take(7).collect::<String>();
    let mut changes = Vec::new();
    if head != step.head {
        changes.push(format!("The project has a new commit since step {number} started ({} → {}).", short(&step.head), short(&head)));
    }
    if dirty != step.dirty {
        changes.push(format!("The uncommitted files changed since step {number} started."));
    }
    changes
}

/// Starts a failed run again at its failed step: the click on "Run from step N". The steps before
/// it are copied from the failed run with their result and time, and do not run again; the values
/// of the failed run stay; the steps from the failed one on are those of the definition now. When
/// the project changed since the failed step started and `anyway` is false, gives the changes and
/// starts nothing. Refused for a run that did not fail, a failure at step 1, a failed Claude step
/// (its ticket exists already), and while a run of the action runs or waits.
pub fn action_resume(cwd: String, run: String, anyway: bool) -> Result<ActionResume, String> {
    resume_with(&cwd, &run, anyway, &script_start)
}

fn resume_with(cwd: &str, source_id: &str, anyway: bool, start: Start) -> Result<ActionResume, String> {
    let project = Project::find(cwd)?;
    let (run, changes) = {
        let lock = pipeline::read_lock(&project.root);
        let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let source = read_run(&project, source_id)?;
        if source.state != "failed" {
            return Err(format!("the run {source_id} did not fail"));
        }
        let index = source.step;
        if index == 0 {
            return Err("the run failed at step 1: use Run".to_string());
        }
        let Some(failed) = source.steps.get(index) else { return Err(format!("the run {source_id} has no step {}", index + 1)) };
        if failed.kind == "claude" {
            return Err(format!("step {} is a Claude task: its ticket exists already, so use Run", index + 1));
        }
        let actions = read_definitions(&project)?;
        let action = actions.iter().find(|action| action.id == source.action).ok_or_else(|| format!("no action {}", source.action))?;
        if action.steps.len() <= index {
            return Err(format!("the action {} has no step {} now", action.name, index + 1));
        }
        if read_runs(&project).iter().any(|run| run.action == action.id && matches!(run.state.as_str(), "running" | "held")) {
            return Err(format!("the action {} runs already", action.name));
        }
        let changes = changes_since(&project, failed, index + 1);
        if !changes.is_empty() && !anyway {
            return Ok(ActionResume { run: None, changes });
        }
        let at = now();
        let mut steps: Vec<RunStep> = source.steps[..index]
            .iter()
            .map(|step| RunStep { from: if step.from.is_empty() { source.id.clone() } else { step.from.clone() }, ..step.clone() })
            .collect();
        steps.extend(run_steps(action, &source.values).into_iter().skip(index));
        let run = ActionRun {
            id: free_run_id(&project, &action.id, at),
            action: action.id.clone(),
            name: action.name.clone(),
            started: at,
            state: "running".to_string(),
            step: index,
            values: source.values.clone(),
            steps,
            ..ActionRun::default()
        };
        write_run(&project, &run)?;
        (run, changes)
    };
    let run = advance(cwd, &run.id, start)?;
    Ok(ActionResume { run: Some(run), changes })
}

/// What `advance` starts after it released the lock.
enum Todo {
    Nothing,
    Command(usize),
    Claude(usize),
    /// A show step: `advance` resolves it at once, under the lock.
    Show(usize),
    /// A show step with a web address: it loads in a thread, without the lock.
    Fetch(usize),
}

fn advance(cwd: &str, run_id: &str, start: Start) -> Result<ActionRun, String> {
    let project = Project::find(cwd)?;
    // The end of the task of a running Claude step comes from the task list, which takes the
    // read lock itself: it is read before the lock.
    let peek = {
        let lock = pipeline::read_lock(&project.root);
        let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        read_run(&project, run_id)?
    };
    let peek_ticket = peek.steps.get(peek.step).filter(|step| step.kind == "claude" && step.state == "running").map(|step| step.ticket.clone());
    let end = match &peek_ticket {
        Some(ticket) => pipeline::task_end(cwd, ticket)?,
        None => None,
    };
    let (run, todo) = {
        let lock = pipeline::read_lock(&project.root);
        let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut run = read_run(&project, run_id)?;
        if !matches!(run.state.as_str(), "running" | "held") {
            return Err(format!("the run {run_id} has ended"));
        }
        let at = now();
        let index = run.step;
        let Some(step) = run.steps.get_mut(index) else { return Err(format!("the run {run_id} has no step {}", index + 1)) };
        if step.state == "running" {
            if step.kind != "claude" || peek_ticket.as_deref() != Some(step.ticket.as_str()) {
                return Err(format!("step {} still runs", index + 1));
            }
            match end {
                Some(true) => step.state = "done".to_string(),
                Some(false) => {
                    step.state = "failed".to_string();
                    step.note = format!("the task {} failed or was stopped", step.ticket);
                }
                None => return Err(format!("step {} still runs", index + 1)),
            }
            step.ended = Some(at);
        }
        let state = step.state.clone();
        let todo = match state.as_str() {
            "failed" => {
                let note = format!("step {} failed", index + 1);
                run.state = "failed".to_string();
                run.ended = Some(at);
                run.note = note;
                Todo::Nothing
            }
            "done" if index + 1 == run.steps.len() => {
                run.state = "done".to_string();
                run.ended = Some(at);
                Todo::Nothing
            }
            _ => {
                if run.steps[index].state == "done" {
                    run.step = index + 1;
                }
                match start_next(&project, &mut run, at) {
                    Todo::Show(index) => {
                        settle_show(&project, &mut run, index);
                        Todo::Nothing
                    }
                    todo => todo,
                }
            }
        };
        write_run(&project, &run)?;
        (run, todo)
    };
    match todo {
        Todo::Nothing | Todo::Show(_) => Ok(run),
        Todo::Command(index) => {
            spawn_command(&project, &run, index);
            Ok(run)
        }
        Todo::Fetch(index) => {
            spawn_fetch(&project, &run, index);
            Ok(run)
        }
        Todo::Claude(index) => match start_claude(&project, &run, index, start) {
            Ok(()) => Ok(run),
            Err(error) => {
                let lock = pipeline::read_lock(&project.root);
                let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                let mut run = read_run(&project, run_id)?;
                let at = now();
                if let Some(step) = run.steps.get_mut(index) {
                    step.state = "failed".to_string();
                    step.ended = Some(at);
                    step.note = error;
                }
                run.state = "failed".to_string();
                run.ended = Some(at);
                run.note = format!("step {} failed", index + 1);
                write_run(&project, &run)?;
                Ok(run)
            }
        },
    }
}

/// Marks the current step of a run as started, under the lock, and says what to start. Run queue off
/// holds no step: the user started the action (ticket when-project-has-run-queue-disabled-it).
fn start_next(project: &Project, run: &mut ActionRun, at: u64) -> Todo {
    let index = run.step;
    let path = run_path(project, &run.id);
    let Some(step) = run.steps.get_mut(index) else { return Todo::Nothing };
    if step.state != "waiting" {
        return Todo::Nothing;
    }
    run.state = "running".to_string();
    step.note.clear();
    step.state = "running".to_string();
    step.started = Some(at);
    // The state of the project right after the earlier steps passed: a later start at this step
    // compares the project with it.
    (step.head, step.dirty) = project_state(project);
    if step.kind == "command" {
        step.owner = Some(std::process::id());
        RUNNING.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(path);
        Todo::Command(index)
    } else if step.kind == "show" && is_web(&step.text) {
        step.owner = Some(std::process::id());
        RUNNING.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(path);
        Todo::Fetch(index)
    } else if step.kind == "show" {
        Todo::Show(index)
    } else {
        Todo::Claude(index)
    }
}

/// The most lines of a folder listing of a show step; a last line names the rest.
const FOLDER_LINES: usize = 1000;

/// Ends a show step that `start_next` started, under the lock: resolves its source, marks the step
/// done or failed, and settles the run as `finish_command` does. A file stat and a folder listing
/// are quick, so no thread runs it.
fn settle_show(project: &Project, run: &mut ActionRun, index: usize) {
    let result = resolve_show(project, run, index);
    settle_step(run, index, result, now());
}

/// Marks a show step done or failed by its result, and settles the run as `finish_command` does.
fn settle_step(run: &mut ActionRun, index: usize, result: Result<(), String>, at: u64) {
    let last = index + 1 == run.steps.len();
    let Some(step) = run.steps.get_mut(index) else { return };
    step.ended = Some(at);
    match result {
        Ok(()) => step.state = "done".to_string(),
        Err(error) => {
            step.state = "failed".to_string();
            step.note = error;
        }
    }
    if step.state == "done" {
        if last {
            run.state = "done".to_string();
            run.ended = Some(at);
        } else {
            run.step = index + 1;
        }
    } else {
        run.state = "failed".to_string();
        run.ended = Some(at);
        run.note = format!("step {} failed", index + 1);
    }
}

/// The view of a file by its extension: `image`, `markdown`, `html` or `text`.
fn view_of(path: &Path) -> &'static str {
    let extension = path.extension().map(|extension| extension.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    match extension.as_str() {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg" | "ico" => "image",
        "md" | "markdown" => "markdown",
        "html" | "htm" => "html",
        _ => "text",
    }
}

/// The entries of a folder, folders first with a trailing `/`, each group sorted without case; at
/// most `FOLDER_LINES` lines and a last line with the count of the rest.
fn folder_listing(folder: &Path) -> Result<String, String> {
    let entries = fs::read_dir(folder).map_err(|error| format!("the folder {} could not be read: {error}", folder.display()))?;
    let mut names: Vec<(bool, String)> = entries
        .filter_map(Result::ok)
        .map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_dir = entry.path().is_dir();
            (!is_dir, if is_dir { format!("{name}/") } else { name })
        })
        .collect();
    names.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase())));
    let mut lines: Vec<String> = names.iter().take(FOLDER_LINES).map(|(_, name)| name.clone()).collect();
    if names.len() > FOLDER_LINES {
        lines.push(format!("… and {} more", names.len() - FOLDER_LINES));
    }
    Ok(lines.join("\n"))
}

/// Resolves the source of a show step on the host: fills `view`, `target` and `output` of the
/// step, or gives why the viewer cannot show it.
fn resolve_show(project: &Project, run: &mut ActionRun, index: usize) -> Result<(), String> {
    let source = run.steps.get(index).map(|step| step.text.trim().to_string()).unwrap_or_default();
    let (view, target, output) = if source == "{output}" {
        let Some(before) = index.checked_sub(1).and_then(|before| run.steps.get(before)) else { return Err("no step before it".to_string()) };
        match before.kind.as_str() {
            "command" => ("text".to_string(), String::new(), before.output.clone()),
            // User decision 3: after a Claude task, the report of that task.
            "claude" => {
                let report = project.reports.join(format!("{}.md", before.ticket));
                if !report.is_file() {
                    return Err(format!("no report {}", report.display()));
                }
                ("markdown".to_string(), report.display().to_string(), String::new())
            }
            _ => return Err("the step before it is a show step".to_string()),
        }
    } else if is_web(&source) {
        return Err("a web address loads in its own thread".to_string());
    } else {
        let given = PathBuf::from(&source);
        let path = if given.is_absolute() { given } else { project.root.join(given) };
        if path.is_dir() {
            ("folder".to_string(), path.display().to_string(), folder_listing(&path)?)
        } else if path.is_file() {
            (view_of(&path).to_string(), path.display().to_string(), String::new())
        } else {
            return Err(format!("no file or folder {}", path.display()));
        }
    };
    if let Some(step) = run.steps.get_mut(index) {
        step.view = view;
        step.target = target;
        step.output = output;
    }
    Ok(())
}

/// Whether the source of a show step is a web address: `http://` or `https://`, without case.
fn is_web(source: &str) -> bool {
    let source = source.trim().to_ascii_lowercase();
    source.starts_with("http://") || source.starts_with("https://")
}

/// The folder of the copies of the web addresses of the show steps: one folder per run.
fn web_dir(project: &Project) -> PathBuf {
    project.actions_dir().join("web")
}

/// An error and its causes in one line.
fn error_chain(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut cause = error.source();
    while let Some(next) = cause {
        let part = next.to_string();
        if !text.contains(&part) {
            text = format!("{text}: {part}");
        }
        cause = next.source();
    }
    text
}

/// Loads a web address with a time limit of `seconds` and at most `most` bytes. Gives the content
/// type without its parameters, in lower case, and the body. Redirects are followed; an answer
/// that is not a success is an error (user decision 2).
fn fetch(url: &str, seconds: u64, most: u64) -> Result<(String, Vec<u8>), String> {
    use std::io::Read;
    let timeout = format!("the address did not answer within {seconds} s");
    let larger = if most >= 1024 * 1024 { format!("the page is larger than {} MB", most / (1024 * 1024)) } else { format!("the page is larger than {most} bytes") };
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(seconds))
        .user_agent(concat!("Dispatch/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|error| format!("no web client: {}", error_chain(&error)))?;
    let response = client.get(url).send().map_err(|error| if error.is_timeout() { timeout.clone() } else { format!("could not load {url}: {}", error_chain(&error.without_url())) })?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("the address answered {} {}", status.as_u16(), status.canonical_reason().unwrap_or("")).trim_end().to_string());
    }
    if response.content_length().is_some_and(|length| length > most) {
        return Err(larger);
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.split(';').next().unwrap_or("").trim().to_ascii_lowercase())
        .unwrap_or_default();
    let mut body = Vec::new();
    response.take(most + 1).read_to_end(&mut body).map_err(|error| {
        if error.kind() == std::io::ErrorKind::TimedOut || error.to_string().contains("timed out") {
            timeout.clone()
        } else {
            format!("could not load {url}: {}", error_chain(&error))
        }
    })?;
    if body.len() as u64 > most {
        return Err(larger);
    }
    Ok((content_type, body))
}

/// The file extension of a picture by the part of its content type after `image/`, or by the
/// extension of its path.
fn image_extension(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "png" => "png",
        "jpeg" | "jpg" => "jpg",
        "gif" => "gif",
        "webp" => "webp",
        "bmp" => "bmp",
        "svg+xml" | "svg" => "svg",
        "x-icon" | "vnd.microsoft.icon" | "ico" => "ico",
        _ => return None,
    })
}

/// The view and the file extension of the copy of a web address, by its content type; an empty
/// type goes by the extension of the path of the address.
fn web_view(content_type: &str, url: &str) -> Result<(&'static str, &'static str), String> {
    let path = reqwest::Url::parse(url).map(|url| url.path().to_ascii_lowercase()).unwrap_or_default();
    let markdown_path = path.ends_with(".md") || path.ends_with(".markdown");
    let picture = content_type.strip_prefix("image/").and_then(image_extension);
    match content_type {
        "text/html" | "application/xhtml+xml" => Ok(("html", "html")),
        "text/markdown" | "text/x-markdown" => Ok(("markdown", "md")),
        "text/plain" if markdown_path => Ok(("markdown", "md")),
        "application/json" | "application/xml" => Ok(("text", "txt")),
        kind if kind.starts_with("text/") => Ok(("text", "txt")),
        _ if picture.is_some() => Ok(("image", picture.unwrap_or("png"))),
        "" => {
            let extension = Path::new(&path).extension().map(|extension| extension.to_string_lossy().into_owned()).unwrap_or_default();
            Ok(match view_of(Path::new(&path)) {
                "image" => ("image", image_extension(&extension).unwrap_or("png")),
                "markdown" => ("markdown", "md"),
                "html" => ("html", "html"),
                _ => ("text", "txt"),
            })
        }
        kind => Err(format!("the address gives {kind}, which the window cannot show")),
    }
}

/// Loads the web address of a show step in a thread without the lock, writes the body to its copy
/// file `web/<run-id>/<step number>.<extension>`, and writes the end of the step under the lock.
fn spawn_fetch(project: &Project, run: &ActionRun, index: usize) {
    let cwd = project.root.to_string_lossy().into_owned();
    let folder = web_dir(project).join(&run.id);
    let run_id = run.id.clone();
    let url = run.steps[index].text.trim().to_string();
    let thread = std::thread::Builder::new().name(format!("action {run_id}")).spawn(move || {
        let result = fetch(&url, FETCH_SECONDS, FETCH_BYTES).and_then(|(content_type, body)| {
            let (view, extension) = web_view(&content_type, &url)?;
            let copy = folder.join(format!("{}.{extension}", index + 1));
            fs::create_dir_all(&folder).map_err(|error| format!("the folder {} could not be made: {error}", folder.display()))?;
            fs::write(&copy, body).map_err(|error| format!("the copy {} could not be written: {error}", copy.display()))?;
            Ok((view.to_string(), copy.display().to_string()))
        });
        finish_fetch(&cwd, &run_id, index, result);
    });
    if let Err(error) = thread {
        finish_fetch(&project.root.to_string_lossy(), &run.id, index, Err(format!("no thread: {error}")));
    }
}

/// Writes the end of the load of a web address: the view and the copy of the step, or the reason
/// why it failed; then deletes the copies of runs that have no run file.
fn finish_fetch(cwd: &str, run_id: &str, index: usize, result: Result<(String, String), String>) {
    let Ok(project) = Project::find(cwd) else { return };
    let path = run_path(&project, run_id);
    let lock = pipeline::read_lock(&project.root);
    let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    match read_run(&project, run_id) {
        Ok(mut run) => {
            if let Some(step) = run.steps.get_mut(index) {
                step.owner = None;
                if let Ok((view, target)) = &result {
                    step.view = view.clone();
                    step.target = target.clone();
                    step.output = String::new();
                }
            }
            settle_step(&mut run, index, result.map(|_| ()), now());
            if let Err(error) = write_run(&project, &run) {
                eprintln!("action run not written: {error}");
            }
        }
        Err(error) => eprintln!("action run not read after its web address: {error}"),
    }
    if let Ok(entries) = fs::read_dir(web_dir(&project)) {
        for entry in entries.filter_map(Result::ok) {
            let name = entry.file_name().to_string_lossy().into_owned();
            if entry.path().is_dir() && !run_path(&project, &name).exists() {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }
    RUNNING.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).retain(|known| *known != path);
}

/// Starts the task of a Claude step: opens its ticket in In progress, writes the brief and starts
/// the plan run through the worker script. A ticket id that a ticket or a task has is refused.
fn start_claude(project: &Project, run: &ActionRun, index: usize, start: Start) -> Result<(), String> {
    let step = &run.steps[index];
    let ticket = step.ticket.as_str();
    pipeline::check_ticket(ticket)?;
    tickets::open_in_progress(project, ticket, &run.name, &step.text)?;
    let started = format!("{} UTC", tickets::iso(run.started)[..16].replace('T', " "));
    let how = if run.scheduled { "started by its schedule" } else { "clicked by the user" };
    let brief = format!(
        "# {ticket}: {}\n\nDispatch wrote this brief from the action {} of the Actions panel, {how} on {started}.\n\n{}\n",
        run.name,
        run.name,
        step.text.trim()
    );
    write_file(&project.briefs().join(format!("{ticket}.md")), &brief)?;
    start(project, &["plan", ticket]).map(|_| ())
}

/// The shell of a command step in the project folder.
#[cfg(windows)]
fn shell(command: &str) -> Command {
    use std::os::windows::process::CommandExt;
    let mut shell = Command::new("cmd.exe");
    shell.raw_arg(format!("/d /s /c \"{command}\""));
    shell
}

#[cfg(not(windows))]
fn shell(command: &str) -> Command {
    let mut shell = Command::new("sh");
    shell.arg("-c").arg(command);
    shell
}

/// Runs a command in a folder with a time limit. Gives the exit code (`timeout` after the limit)
/// and the output tail, stdout and stderr together.
fn run_command(root: &Path, command: &str, limit: u64) -> (String, String) {
    let (reader, writer) = match std::io::pipe() {
        Ok(pipe) => pipe,
        Err(error) => return ("error".to_string(), format!("no pipe for the output: {error}")),
    };
    let writer_copy = match writer.try_clone() {
        Ok(copy) => copy,
        Err(error) => return ("error".to_string(), format!("no pipe for the output: {error}")),
    };
    let mut command_line = shell(command);
    command_line.current_dir(root).stdin(Stdio::null()).stdout(writer_copy).stderr(writer).no_window();
    let spawned = command_line.spawn();
    // The command keeps copies of the pipe ends; without them the reader ends with the process.
    drop(command_line);
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => return ("error".to_string(), format!("not started: {error}")),
    };
    let tail: Arc<Mutex<VecDeque<String>>> = Arc::default();
    let lines = tail.clone();
    let reading = std::thread::spawn(move || {
        for line in BufReader::new(reader).split(b'\n').map_while(Result::ok) {
            let line = String::from_utf8_lossy(&line).trim_end().chars().take(LINE_CHARS).collect::<String>();
            let mut lines = lines.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            lines.push_back(line);
            if lines.len() > OUTPUT_LINES {
                lines.pop_front();
            }
        }
    });
    let began = Instant::now();
    let exit = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code().map_or_else(|| "signal".to_string(), |code| code.to_string()),
            Ok(None) if began.elapsed() >= Duration::from_secs(limit) => {
                crate::core::rules_check::end_tree(child.id());
                let _ = child.wait();
                break "timeout".to_string();
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(200)),
            Err(error) => break format!("error: {error}"),
        }
    };
    // A program that the command left running can keep the pipe open: the tail waits 5 s at most.
    let deadline = Instant::now() + Duration::from_secs(5);
    while !reading.is_finished() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    let output = tail.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).iter().cloned().collect::<Vec<_>>().join("\n");
    (exit, output)
}

/// Runs a command step in a thread without the lock, and writes its result under the lock.
fn spawn_command(project: &Project, run: &ActionRun, index: usize) {
    let root = project.root.clone();
    let cwd = root.to_string_lossy().into_owned();
    let run_id = run.id.clone();
    let step = run.steps[index].clone();
    let thread = std::thread::Builder::new().name(format!("action {run_id}")).spawn(move || {
        let (exit, output) = run_command(&root, &step.text, step.limit);
        finish_command(&cwd, &run_id, index, exit, output, step.limit);
    });
    if let Err(error) = thread {
        finish_command(&project.root.to_string_lossy(), &run.id, index, "error".to_string(), format!("no thread: {error}"), 0);
    }
}

/// Writes the end of a command step: exit code 0 moves the run to the next step (the driver starts
/// it) or ends it done; another code fails the run.
fn finish_command(cwd: &str, run_id: &str, index: usize, exit: String, output: String, limit: u64) {
    let Ok(project) = Project::find(cwd) else { return };
    let path = run_path(&project, run_id);
    let lock = pipeline::read_lock(&project.root);
    let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    match read_run(&project, run_id) {
        Ok(mut run) => {
            let at = now();
            let last = index + 1 == run.steps.len();
            if let Some(step) = run.steps.get_mut(index) {
                step.ended = Some(at);
                step.owner = None;
                step.output = output;
                if exit == "0" {
                    step.state = "done".to_string();
                } else {
                    step.state = "failed".to_string();
                    if exit == "timeout" {
                        step.note = format!("stopped after the time limit of {limit} s");
                    }
                }
                step.exit = Some(exit);
            }
            if run.steps.get(index).is_some_and(|step| step.state == "done") {
                if last {
                    run.state = "done".to_string();
                    run.ended = Some(at);
                } else {
                    run.step = index + 1;
                }
            } else {
                run.state = "failed".to_string();
                run.ended = Some(at);
                run.note = format!("step {} failed", index + 1);
            }
            if let Err(error) = write_run(&project, &run) {
                eprintln!("action run not written: {error}");
            }
        }
        Err(error) => eprintln!("action run not read after its command: {error}"),
    }
    RUNNING.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).retain(|known| *known != path);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::pipeline::tests::{action_scratch, clean, fake_script, git_scratch};

    fn cwd_of(project: &Project) -> String {
        project.root.to_string_lossy().into_owned()
    }

    fn git_ok(root: &Path, args: &[&str]) -> String {
        let output = Command::new("git").arg("-C").arg(root).args(args).stdin(Stdio::null()).output().unwrap();
        assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    fn commit(root: &Path, file: &str, subject: &str) {
        write_file(&root.join(file), subject).unwrap();
        git_ok(root, &["add", "--all"]);
        git_ok(root, &["commit", "-q", "-m", subject]);
    }

    fn command(text: &str) -> Step {
        Step::Command { command: text.to_string(), limit: None }
    }

    /// A step command of a test: the Windows line for cmd.exe, the Mac line for sh (ticket
    /// mac-worker-pipeline).
    fn shell(windows: &'static str, mac: &'static str) -> &'static str {
        if cfg!(windows) { windows } else { mac }
    }

    fn save(cwd: &str, id: &str, steps: Vec<Step>) -> Action {
        let action = Action { id: id.to_string(), name: format!("Action {id}"), steps };
        action_save(cwd.to_string(), action.clone()).unwrap();
        action
    }

    /// The run file after its command step ended: polls up to 10 minutes. The limit only guards a
    /// hang; on a busy computer the start of one process can take seconds.
    fn wait_step(cwd: &str, run_id: &str, index: usize) -> ActionRun {
        wait_step_for(cwd, run_id, index, Duration::from_secs(600))
    }

    /// The run file after its command step ended: polls up to `most`.
    fn wait_step_for(cwd: &str, run_id: &str, index: usize, most: Duration) -> ActionRun {
        let project = Project::find(cwd).unwrap();
        let began = Instant::now();
        loop {
            let run = read_run(&project, run_id).unwrap();
            if run.steps[index].state != "running" {
                return run;
            }
            assert!(began.elapsed() < most, "step {index} of {run_id} still runs after {most:?}");
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    #[test]
    fn definitions_are_written_read_renamed_and_deleted() {
        let project = git_scratch("actions-defs");
        let cwd = cwd_of(&project);
        let action = Action {
            id: "build".to_string(),
            name: " Build ".to_string(),
            steps: vec![command("echo built"), Step::Claude { brief: "Check {date}".to_string(), ticket: "check-{date}".to_string(), auto: true }],
        };
        let list = action_save(cwd.clone(), action.clone()).unwrap();
        let saved = Action { name: "Build".to_string(), ..action.clone() };
        assert_eq!(list.actions, vec![saved.clone()]);
        let text = fs::read_to_string(project.actions_file()).unwrap();
        assert!(text.contains("\"kind\": \"claude\"") && text.contains("\"auto\": true"), "{text}");
        // A rename keeps the id; the list has one action.
        let renamed = Action { name: "Build all".to_string(), ..saved.clone() };
        let list = action_save(cwd.clone(), renamed.clone()).unwrap();
        assert_eq!(list.actions, vec![renamed.clone()]);
        assert_eq!(read_definitions(&Project::find(&cwd).unwrap()).unwrap(), vec![renamed.clone()]);
        // The rules of a definition.
        let refused = |action: Action| action_save(cwd.clone(), action).unwrap_err();
        assert!(refused(Action { name: "  ".to_string(), ..renamed.clone() }).contains("no name"));
        assert!(refused(Action { steps: Vec::new(), ..renamed.clone() }).contains("1 to 10 steps"));
        assert!(refused(Action { id: "a b".to_string(), ..renamed.clone() }).contains("invalid action id"));
        assert!(refused(Action { steps: vec![command("echo a\necho b")], ..renamed.clone() }).contains("more than one line"));
        assert!(refused(Action { steps: vec![Step::Claude { brief: "b".to_string(), ticket: "a b".to_string(), auto: false }], ..renamed.clone() }).contains("ticket of step 1"));
        // A second action, then the delete of the first.
        save(&cwd, "other", vec![command("echo other")]);
        let list = action_delete(cwd.clone(), "build".to_string()).unwrap();
        assert_eq!(list.actions.iter().map(|action| action.id.as_str()).collect::<Vec<_>>(), ["other"]);
        assert!(action_delete(cwd.clone(), "build".to_string()).unwrap_err().contains("no action build"));
        // A definitions file that is not JSON: the list says why, and a save does not overwrite it.
        write_file(&project.actions_file(), "{ not json").unwrap();
        let shown = super::list(&Project::find(&cwd).unwrap());
        assert!(shown.actions.is_empty() && shown.error.contains("is not correct JSON"), "{shown:?}");
        assert!(action_save(cwd.clone(), renamed).unwrap_err().contains("is not correct JSON"));
        clean(&project);
    }

    #[test]
    fn command_step_records_exit_code_and_output() {
        let project = git_scratch("actions-command");
        let cwd = cwd_of(&project);
        // stdout and stderr together, and the exit code; a failed step ends the run.
        // The command waits for go.txt (at most 60 s), so it still runs during the checks below.
        save(&cwd, "fail", vec![command(shell("echo first&& echo second 1>&2&& (for /l %i in (1,1,60) do @if not exist go.txt @ping -n 2 127.0.0.1 >nul)& exit /b 3", "echo first && echo second 1>&2 && (i=0; while [ ! -e go.txt ] && [ $i -lt 60 ]; do sleep 1; i=$((i+1)); done); exit 3")),command("echo never> never.txt")]);
        let run = action_run(cwd.clone(), "fail".to_string()).unwrap();
        assert_eq!((run.state.as_str(), run.steps[0].state.as_str(), run.steps[0].owner), ("running", "running", Some(std::process::id())));
        assert!(action_step(cwd.clone(), run.id.clone()).unwrap_err().contains("step 1 still runs"));
        assert!(action_run(cwd.clone(), "fail".to_string()).unwrap_err().contains("runs already"));
        write_file(&project.root.join("go.txt"), "go").unwrap();
        let run = wait_step(&cwd, &run.id, 0);
        assert_eq!(run.steps[0].exit.as_deref(), Some("3"));
        assert_eq!(run.steps[0].output, "first\nsecond");
        assert_eq!((run.state.as_str(), run.steps[0].state.as_str(), run.steps[1].state.as_str()), ("failed", "failed", "waiting"));
        assert!(run.ended.is_some() && run.note == "step 1 failed", "{run:?}");
        assert!(action_step(cwd.clone(), run.id.clone()).unwrap_err().contains("has ended"));
        assert!(!project.root.join("never.txt").exists());
        // A chain of two commands: the first ends well, the run waits at step 2 for the driver, and
        // `action_step` starts it.
        save(&cwd, "two", vec![command("echo one"), command("echo two> two.txt")]);
        let run = action_run(cwd.clone(), "two".to_string()).unwrap();
        let run = wait_step(&cwd, &run.id, 0);
        assert_eq!((run.state.as_str(), run.step, run.steps[0].exit.as_deref(), run.steps[1].state.as_str()), ("running", 1, Some("0"), "waiting"));
        let run = action_step(cwd.clone(), run.id).unwrap();
        assert_eq!(run.steps[1].state, "running");
        let run = wait_step(&cwd, &run.id, 1);
        assert_eq!((run.state.as_str(), run.steps[1].output.as_str()), ("done", ""));
        assert!(project.root.join("two.txt").is_file());
        // The output tail: the last 200 lines.
        save(&cwd, "long", vec![command(shell("for /l %i in (1,1,250) do @echo line %i", "i=1; while [ $i -le 250 ]; do echo line $i; i=$((i+1)); done"))]);
        let run = action_run(cwd.clone(), "long".to_string()).unwrap();
        let run = wait_step(&cwd, &run.id, 0);
        let lines: Vec<&str> = run.steps[0].output.lines().collect();
        assert_eq!((lines.len(), lines[0], lines[199]), (200, "line 51", "line 250"));
        // The time limit ends the process tree; the exit is `timeout`. The command sleeps about
        // 15 minutes; the bound of 5 minutes proves that the limit stopped the step long before the
        // command could end by itself. The span also holds about 9 process starts (git, cmd, ping,
        // taskkill), and one start took up to 11 s on a busy computer, so the bound keeps a wide margin.
        let action = Action { id: "slow".to_string(), name: "Slow".to_string(), steps: vec![Step::Command { command: shell("ping -n 900 127.0.0.1 >nul", "sleep 899").to_string(), limit: Some(1) }] };
        action_save(cwd.clone(), action).unwrap();
        let began = Instant::now();
        let bound = Duration::from_secs(300);
        let run = action_run(cwd.clone(), "slow".to_string()).unwrap();
        let run = wait_step_for(&cwd, &run.id, 0, Duration::from_secs(600));
        assert!(began.elapsed() < bound, "the step ended after {:?}, the bound is {bound:?}", began.elapsed());
        assert_eq!((run.steps[0].exit.as_deref(), run.state.as_str()), (Some("timeout"), "failed"));
        assert!(run.steps[0].note.contains("time limit of 1 s"), "{run:?}");
        // A command step of this process that no thread runs (Dispatch ended): the list marks it failed.
        let project = Project::find(&cwd).unwrap();
        let mut orphan = run.clone();
        orphan.id = "slow-orphan".to_string();
        orphan.state = "running".to_string();
        orphan.steps[0].state = "running".to_string();
        orphan.steps[0].owner = Some(std::process::id());
        write_run(&project, &orphan).unwrap();
        let shown = list(&project);
        let marked = shown.runs.iter().find(|run| run.id == "slow-orphan").unwrap();
        assert_eq!((marked.state.as_str(), marked.steps[0].note.as_str()), ("failed", ORPHAN_NOTE));
        assert_eq!(read_run(&project, "slow-orphan").unwrap().state, "failed");
        clean(&project);
    }

    /// A command step that ends before the first read of the task list: the list of `task_list`
    /// (under its read lock, as the task read calls it) gives the run done, with the exit code and
    /// the output (ticket actions-panel-stays-on-running-after-a).
    #[test]
    fn a_quick_command_step_is_done_in_the_list() {
        let project = git_scratch("actions-quick");
        let cwd = cwd_of(&project);
        save(&cwd, "quick", vec![command("echo quick")]);
        let started = action_run(cwd.clone(), "quick".to_string()).unwrap();
        let began = Instant::now();
        let most = Duration::from_secs(60);
        let run = loop {
            let shown = {
                let lock = pipeline::read_lock(&project.root);
                let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                list(&project)
            };
            let run = shown.runs.into_iter().find(|run| run.id == started.id).expect("the run is in the list");
            if run.state != "running" {
                break run;
            }
            assert!(began.elapsed() < most, "the run {} still runs in the list after {most:?}", started.id);
            std::thread::sleep(Duration::from_millis(100));
        };
        assert_eq!((run.state.as_str(), run.steps[0].state.as_str()), ("done", "done"), "{run:?}");
        assert!(run.ended.is_some(), "{run:?}");
        assert_eq!((run.steps[0].exit.as_deref(), run.steps[0].output.as_str()), (Some("0"), "quick"));
        clean(&project);
    }

    #[test]
    fn placeholders_take_the_tag_and_the_commits() {
        let project = git_scratch("actions-values");
        let root = project.root.clone();
        let at = now();
        let values = placeholder_values(&project, at);
        assert_eq!((values["last_tag"].as_str(), values["next"].as_str(), values["commits"].as_str()), ("", "0.0.1", ""));
        assert_eq!(values["date"], tickets::iso(at)[..10]);
        assert_eq!(values["project"], root.display().to_string());
        commit(&root, "a.txt", "first change");
        git_ok(&root, &["tag", "v1.2.9"]);
        commit(&root, "b.txt", "second change");
        let values = placeholder_values(&project, at);
        assert_eq!((values["last_tag"].as_str(), values["next"].as_str()), ("v1.2.9", "1.2.10"));
        assert!(values["commits"].ends_with(" second change") && !values["commits"].contains("first"), "{values:?}");
        assert_eq!(values["commits"].lines().count(), 1);
        // One pass: a value with braces stays as it is, and an unknown word stays.
        let mut with_braces = values.clone();
        with_braces.insert("commits".to_string(), "abc {next}".to_string());
        assert_eq!(expand("v{next} {unknown} {commits} {", &with_braces), "v1.2.10 {unknown} abc {next} {");
        assert_eq!((next_version("v7"), next_version("1.0"), next_version("v1.0-beta")), ("8".to_string(), "1.1".to_string(), String::new()));
        clean(&project);
    }

    #[test]
    fn release_chain_runs_the_command_after_the_done_task() {
        let (project, fake) = action_scratch("actions-release");
        let root = project.root.clone();
        let cwd = cwd_of(&project);
        let start = |project: &Project, args: &[&str]| fake_script(project, &fake, args);
        // A repository with a tag and a bare clone as origin: the push goes only there.
        commit(&root, "start.txt", "start");
        git_ok(&root, &["tag", "v0.0.1"]);
        let origin = root.parent().unwrap().join("origin.git");
        git_ok(&root, &["init", "-q", "--bare", &origin.to_string_lossy()]);
        git_ok(&root, &["remote", "add", "origin", &origin.to_string_lossy()]);
        commit(&root, "feature.txt", "feature x");
        let branch = git_ok(&root, &["symbolic-ref", "--short", "HEAD"]).trim().to_string();
        save(
            &cwd,
            "release",
            vec![
                Step::Claude { brief: "Release version {next}. The commits since {last_tag}:\n{commits}".to_string(), ticket: "release-{next}".to_string(), auto: true },
                command(&format!("git tag v{{next}} && git push -q origin {branch} v{{next}}")),
            ],
        );
        let run = run_with(&cwd, "release", false, &start).unwrap();
        assert_eq!((run.state.as_str(), run.steps[0].state.as_str(), run.steps[0].ticket.as_str()), ("running", "running", "release-0.0.2"));
        assert_eq!(run.steps[1].text, format!("git tag v0.0.2 && git push -q origin {branch} v0.0.2"));
        // The brief, the ticket in In progress and the plan run through the script.
        let brief = fs::read_to_string(project.briefs().join("release-0.0.2.md")).unwrap();
        assert!(brief.starts_with("# release-0.0.2: Action release\n\nDispatch wrote this brief from the action Action release of the Actions panel"), "{brief}");
        assert!(brief.contains("Release version 0.0.2. The commits since v0.0.1:\n") && brief.contains(" feature x"), "{brief}");
        assert_eq!(fs::read_to_string(project.reports.join("release-0.0.2.state")).unwrap().trim(), "planning");
        assert!(project.plans().join("release-0.0.2.md").is_file());
        let tickets = fs::read_to_string(project.tickets_file()).unwrap();
        assert!(tickets.contains("\"id\":\"release-0.0.2\"") && tickets.contains("\"status\":\"in_progress\""), "{tickets}");
        // The task runs: the step waits.
        assert!(advance(&cwd, &run.id, &start).unwrap_err().contains("step 1 still runs"));
        // The work run ends done (the test writes the report as the pipeline tests do): the next
        // call closes the Claude step and starts the command, which tags and pushes.
        write_file(&project.reports.join("release-0.0.2.md"), "state: done\nneeds: nothing\nfiles: none\nplan: x\n\ndone\n").unwrap();
        let run = advance(&cwd, &run.id, &start).unwrap();
        assert_eq!((run.steps[0].state.as_str(), run.step, run.steps[1].state.as_str()), ("done", 1, "running"));
        let run = wait_step(&cwd, &run.id, 1);
        assert_eq!((run.state.as_str(), run.steps[1].exit.as_deref()), ("done", Some("0")), "{run:?}");
        assert_eq!(git_ok(&origin, &["tag"]).trim(), "v0.0.2");
        assert!(git_ok(&origin, &["log", "--format=%s", &branch]).contains("feature x"));
        // The ticket followed its task to Done.
        let list = pipeline::task_list(cwd.clone()).unwrap();
        let value = serde_json::to_value(&list).unwrap();
        let ticket = value["tickets"].as_array().unwrap().iter().find(|ticket| ticket["id"] == "release-0.0.2").unwrap();
        assert_eq!(ticket["status"], "done");
        clean(&project);
    }

    #[test]
    fn failed_claude_step_stops_the_chain() {
        let (project, fake) = action_scratch("actions-failed");
        let root = project.root.clone();
        let cwd = cwd_of(&project);
        let start = |project: &Project, args: &[&str]| fake_script(project, &fake, args);
        commit(&root, "start.txt", "start");
        save(&cwd, "fix", vec![Step::Claude { brief: "Fix it".to_string(), ticket: "t-fix".to_string(), auto: false }, command("echo never> never.txt")]);
        // Run queue off holds no Claude step: the click starts the plan run at once.
        pipeline::set_paused(cwd.clone(), true).unwrap();
        let run = run_with(&cwd, "fix", false, &start).unwrap();
        assert_eq!((run.state.as_str(), run.steps[0].state.as_str(), run.steps[0].note.as_str()), ("running", "running", ""));
        assert!(project.briefs().join("t-fix.md").exists());
        pipeline::set_paused(cwd.clone(), false).unwrap();
        // The task fails: the chain stops before the command, and the panel gets the failed run.
        write_file(&project.reports.join("t-fix.md"), "state: failed\nneeds: nothing\nfiles: none\nplan: x\n\nfailed\n").unwrap();
        let run = advance(&cwd, &run.id, &start).unwrap();
        assert_eq!((run.state.as_str(), run.steps[0].state.as_str(), run.steps[1].state.as_str()), ("failed", "failed", "waiting"));
        assert_eq!((run.note.as_str(), run.steps[0].note.as_str()), ("step 1 failed", "the task t-fix failed or was stopped"));
        assert!(advance(&cwd, &run.id, &start).unwrap_err().contains("has ended"));
        assert!(!root.join("never.txt").exists());
        let shown = list(&Project::find(&cwd).unwrap());
        assert_eq!(shown.runs.first().map(|run| run.state.as_str()), Some("failed"));
        // A second run takes the same ticket id: refused, and the run fails with the reason.
        let again = run_with(&cwd, "fix", false, &start).unwrap();
        assert_eq!(again.state, "failed");
        assert!(again.steps[0].note.contains("the ticket t-fix exists already"), "{again:?}");
        // A refusal of the script fails the run with its text.
        save(&cwd, "refused", vec![Step::Claude { brief: "x".to_string(), ticket: "t-refused".to_string(), auto: false }]);
        let refuse = |_: &Project, _: &[&str]| Err::<String, String>("no brief at somewhere".to_string());
        let run = run_with(&cwd, "refused", false, &refuse).unwrap();
        assert_eq!((run.state.as_str(), run.steps[0].note.as_str()), ("failed", "no brief at somewhere"));
        clean(&project);
    }

    #[test]
    fn a_failed_run_starts_again_at_the_failed_step() {
        let project = git_scratch("actions-resume");
        let root = project.root.clone();
        let cwd = cwd_of(&project);
        // go.txt lets step 2 pass, next.txt is the output of step 3; both ignored, so they change
        // no uncommitted file.
        write_file(&root.join(".git").join("info").join("exclude"), "go.txt\nnext.txt\n").unwrap();
        commit(&root, "start.txt", "start");
        git_ok(&root, &["tag", "v1.0.0"]);
        save(&cwd, "rel", vec![command("echo one"), command(shell("if exist go.txt (exit /b 0) else (exit /b 4)", "if [ -e go.txt ]; then exit 0; else exit 4; fi")), command("echo {next}> next.txt")]);
        let resume = |run: &str, anyway: bool| resume_with(&cwd, run, anyway, &script_start);
        // Step 1 fails: no start at step 1.
        save(&cwd, "first", vec![command(shell("exit /b 5", "exit 5")), command("echo never")]);
        let first = action_run(cwd.clone(), "first".to_string()).unwrap();
        let first = wait_step(&cwd, &first.id, 0);
        assert_eq!((first.state.as_str(), first.step), ("failed", 0));
        assert!(resume(&first.id, true).unwrap_err().contains("failed at step 1"));
        // Run: step 1 passes, step 2 fails.
        let run = action_run(cwd.clone(), "rel".to_string()).unwrap();
        let run = wait_step(&cwd, &run.id, 0);
        let run = action_step(cwd.clone(), run.id).unwrap();
        let failed = wait_step(&cwd, &run.id, 1);
        assert_eq!((failed.state.as_str(), failed.step, failed.steps[1].exit.as_deref()), ("failed", 1, Some("4")));
        assert_eq!(failed.steps[1].head, git_ok(&root, &["rev-parse", "HEAD"]).trim());
        assert!(failed.steps.iter().all(|step| step.from.is_empty()));
        // A tag changes {next} but not the project: the start needs no question, and the old values stay.
        write_file(&root.join("go.txt"), "go").unwrap();
        git_ok(&root, &["tag", "v2.0.0"]);
        let answer = resume(&failed.id, false).unwrap();
        assert!(answer.changes.is_empty(), "{answer:?}");
        let resumed = answer.run.unwrap();
        assert_ne!(resumed.id, failed.id);
        assert_eq!((resumed.state.as_str(), resumed.step, resumed.steps[1].state.as_str()), ("running", 1, "running"));
        assert_eq!(resumed.values, failed.values);
        let taken = &resumed.steps[0];
        assert_eq!(taken.from, failed.id);
        assert_eq!((taken.state.as_str(), taken.started, taken.ended, taken.exit.as_deref(), taken.output.as_str()), ("done", failed.steps[0].started, failed.steps[0].ended, Some("0"), "one"));
        assert!(resumed.steps[1..].iter().all(|step| step.from.is_empty()));
        let resumed = wait_step(&cwd, &resumed.id, 1);
        let resumed = action_step(cwd.clone(), resumed.id).unwrap();
        let resumed = wait_step(&cwd, &resumed.id, 2);
        assert_eq!(resumed.state, "done", "{resumed:?}");
        assert_eq!(fs::read_to_string(root.join("next.txt")).unwrap().trim(), "1.0.1");
        // Run still starts at step 1, with new values and nothing taken.
        fs::remove_file(root.join("go.txt")).unwrap();
        commit(&root, "later.txt", "later");
        git_ok(&root, &["tag", "v3.0.0"]);
        let again = action_run(cwd.clone(), "rel".to_string()).unwrap();
        assert_eq!((again.step, again.steps[0].state.as_str()), (0, "running"));
        assert!(again.steps.iter().all(|step| step.from.is_empty()));
        assert_eq!(again.values["next"], "3.0.1");
        let again = wait_step(&cwd, &again.id, 0);
        let again = action_step(cwd.clone(), again.id).unwrap();
        let again = wait_step(&cwd, &again.id, 1);
        assert_eq!((again.state.as_str(), again.step), ("failed", 1));
        // A new uncommitted file: the panel gets the change and no run starts.
        write_file(&root.join("extra.txt"), "extra").unwrap();
        let answer = resume(&again.id, false).unwrap();
        assert!(answer.run.is_none());
        assert_eq!(answer.changes, vec!["The uncommitted files changed since step 2 started.".to_string()]);
        // A new commit: the change names both commits.
        commit(&root, "extra.txt", "extra");
        let answer = resume(&again.id, false).unwrap();
        assert!(answer.run.is_none());
        assert_eq!(answer.changes.len(), 1, "{answer:?}");
        assert!(answer.changes[0].starts_with("The project has a new commit since step 2 started ("), "{answer:?}");
        // Start anyway: the run starts, with the changes in the answer.
        let answer = resume(&again.id, true).unwrap();
        assert_eq!(answer.changes.len(), 1);
        let started = answer.run.unwrap();
        assert_eq!((started.state.as_str(), started.step, started.steps[0].from.as_str()), ("running", 1, again.id.as_str()));
        let started = wait_step(&cwd, &started.id, 1);
        assert_eq!(started.state, "failed");
        // A start from a resumed run keeps the run where the step really ran.
        write_file(&root.join("go.txt"), "go").unwrap();
        let chained = resume(&started.id, true).unwrap().run.unwrap();
        assert_eq!(chained.steps[0].from, again.id);
        let chained = wait_step(&cwd, &chained.id, 1);
        let chained = action_step(cwd.clone(), chained.id).unwrap();
        assert_eq!(wait_step(&cwd, &chained.id, 2).state, "done");
        // A run file of an older Dispatch (no head, no dirty): it loads, and the change says that
        // Dispatch cannot tell.
        let old = r#"{"id":"rel-old","action":"rel","name":"Action rel","started":1,"ended":3,"state":"failed","step":1,"values":{"next":"0.9.0"},"steps":[{"kind":"command","text":"echo one","ticket":"","auto":false,"limit":3600,"state":"done","started":1,"ended":2,"exit":"0","output":"one","note":"","owner":null},{"kind":"command","text":"x","ticket":"","auto":false,"limit":3600,"state":"failed","started":2,"ended":3,"exit":"1","output":"","note":"","owner":null},{"kind":"command","text":"y","ticket":"","auto":false,"limit":3600,"state":"waiting","started":null,"ended":null,"exit":null,"output":"","note":"","owner":null}],"note":"step 2 failed"}"#;
        write_file(&project.actions_dir().join("rel-old.json"), old).unwrap();
        let shown = list(&Project::find(&cwd).unwrap());
        assert!(shown.runs.iter().any(|run| run.id == "rel-old" && run.steps[0].head.is_empty()));
        let answer = resume("rel-old", false).unwrap();
        assert_eq!((answer.run.is_none(), answer.changes), (true, vec![OLDER_CHANGE.to_string()]));
        // A failed Claude step: refused, because its ticket exists already.
        let mut claude = read_run(&Project::find(&cwd).unwrap(), "rel-old").unwrap();
        claude.id = "rel-claude".to_string();
        claude.steps[1].kind = "claude".to_string();
        claude.steps[1].ticket = "t-release".to_string();
        write_run(&Project::find(&cwd).unwrap(), &claude).unwrap();
        assert!(resume("rel-claude", true).unwrap_err().contains("is a Claude task"));
        // A run that did not fail.
        assert!(resume(&chained.id, true).unwrap_err().contains("did not fail"));
        clean(&project);
    }

    #[test]
    fn show_step_resolves_a_file_a_folder_and_the_output() {
        let project = git_scratch("actions-show");
        let root = project.root.clone();
        let cwd = cwd_of(&project);
        let show = |source: &str| Step::Show { source: source.to_string() };
        // The output of the command step before: a text view of its output, and the run ends done.
        save(&cwd, "out", vec![command("echo see https://example.com"), show("{output}")]);
        let run = action_run(cwd.clone(), "out".to_string()).unwrap();
        let run = wait_step(&cwd, &run.id, 0);
        assert_eq!((run.state.as_str(), run.step, run.steps[1].state.as_str()), ("running", 1, "waiting"));
        let run = action_step(cwd.clone(), run.id).unwrap();
        assert_eq!((run.state.as_str(), run.steps[1].state.as_str()), ("done", "done"), "{run:?}");
        assert_eq!((run.steps[1].view.as_str(), run.steps[1].target.as_str(), run.steps[1].output.as_str()), ("text", "", "see https://example.com"));
        assert!(run.ended.is_some() && run.steps[1].ended.is_some(), "{run:?}");
        // A Markdown file of the project: the target is absolute, the step ends in the call of Run.
        write_file(&root.join("docs").join("links.md"), "# Links\n").unwrap();
        save(&cwd, "md", vec![show("docs/links.md")]);
        let run = action_run(cwd.clone(), "md".to_string()).unwrap();
        assert_eq!((run.state.as_str(), run.steps[0].state.as_str(), run.steps[0].view.as_str()), ("done", "done", "markdown"), "{run:?}");
        assert!(Path::new(&run.steps[0].target).is_absolute() && Path::new(&run.steps[0].target).is_file(), "{run:?}");
        // A folder: the listing, folders first with a trailing slash.
        write_file(&root.join("docs").join("B.png"), "x").unwrap();
        write_file(&root.join("docs").join("sub").join("a.txt"), "x").unwrap();
        save(&cwd, "folder", vec![show("docs")]);
        let run = action_run(cwd.clone(), "folder".to_string()).unwrap();
        assert_eq!((run.state.as_str(), run.steps[0].view.as_str(), run.steps[0].output.as_str()), ("done", "folder", "sub/\nB.png\nlinks.md"), "{run:?}");
        // The view by the extension.
        assert_eq!((view_of(Path::new("a.SVG")), view_of(Path::new("a.htm")), view_of(Path::new("a.log"))), ("image", "html", "text"));
        // A missing file: the step and the run fail, and the note names the path.
        save(&cwd, "missing", vec![show("docs/none.md"), command("echo never> never.txt")]);
        let run = action_run(cwd.clone(), "missing".to_string()).unwrap();
        assert_eq!((run.state.as_str(), run.steps[0].state.as_str(), run.note.as_str()), ("failed", "failed", "step 1 failed"), "{run:?}");
        assert!(run.steps[0].note.starts_with("no file or folder ") && run.steps[0].note.contains("none.md"), "{run:?}");
        assert!(!root.join("never.txt").exists());
        // A web address loads in its own thread (show_step_loads_a_web_address).
        assert!(is_web("https://example.com/") && is_web(" HTTP://x") && !is_web("docs/x.md"));
        // The output of the step before, as step 1.
        save(&cwd, "first", vec![show("{output}")]);
        let run = action_run(cwd.clone(), "first".to_string()).unwrap();
        assert_eq!((run.state.as_str(), run.steps[0].note.as_str()), ("failed", "no step before it"));
        // The rules of a definition.
        let refused = |source: &str| action_save(cwd.clone(), Action { id: "bad".to_string(), name: "Bad".to_string(), steps: vec![show(source)] }).unwrap_err();
        assert!(refused("  ").contains("step 1 has no source"));
        assert!(refused("a\nb").contains("more than one line"));
        let text = fs::read_to_string(project.actions_file()).unwrap();
        assert!(text.contains("\"kind\": \"show\"") && text.contains("\"source\": \"docs\""), "{text}");
        clean(&project);
    }

    /// A local web server for the show tests: it answers each request by the path of its request
    /// line, and runs until the test process ends.
    fn web_server() -> String {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for mut stream in listener.incoming().map_while(Result::ok) {
                let mut head = Vec::new();
                let mut byte = [0u8; 1];
                while !head.ends_with(b"\r\n\r\n") && stream.read(&mut byte).unwrap_or(0) == 1 {
                    head.push(byte[0]);
                }
                let head = String::from_utf8_lossy(&head).into_owned();
                let path = head.split_whitespace().nth(1).unwrap_or("/").to_string();
                let (code, kind, body) = match path.as_str() {
                    "/page" => ("200 OK", "text/html; charset=utf-8", "<h1>A page</h1>"),
                    "/notes.md" => ("200 OK", "text/plain", "# Notes\n"),
                    "/file.pdf" => ("200 OK", "application/pdf", "%PDF-1.4"),
                    "/twenty" => ("200 OK", "text/plain", "twenty bytes of text"),
                    _ => ("404 Not Found", "text/html", "<p>no page</p>"),
                };
                let answer = format!("HTTP/1.1 {code}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = stream.write_all(answer.as_bytes());
            }
        });
        address
    }

    #[test]
    fn show_step_loads_a_web_address() {
        let project = git_scratch("actions-web");
        let cwd = cwd_of(&project);
        let base = web_server();
        let show = |source: &str| Step::Show { source: source.to_string() };
        // An HTML page: the step runs in a thread, then the run ends done with a copy of the body.
        save(&cwd, "page", vec![show(&format!("{base}/page"))]);
        let run = action_run(cwd.clone(), "page".to_string()).unwrap();
        let run = wait_step(&cwd, &run.id, 0);
        assert_eq!((run.state.as_str(), run.steps[0].state.as_str(), run.steps[0].view.as_str()), ("done", "done", "html"), "{run:?}");
        let copy = PathBuf::from(&run.steps[0].target);
        assert!(copy.starts_with(project.actions_dir().join("web").join(&run.id)), "{run:?}");
        assert_eq!(fs::read_to_string(&copy).unwrap(), "<h1>A page</h1>");
        assert_eq!(run.steps[0].owner, None);
        // Plain text at a path that ends in .md: Markdown.
        save(&cwd, "notes", vec![show(&format!("{base}/notes.md"))]);
        let run = action_run(cwd.clone(), "notes".to_string()).unwrap();
        let run = wait_step(&cwd, &run.id, 0);
        assert_eq!((run.state.as_str(), run.steps[0].view.as_str()), ("done", "markdown"), "{run:?}");
        assert!(run.steps[0].target.ends_with("1.md"), "{run:?}");
        // An error answer fails the step and names the answer.
        save(&cwd, "missing", vec![show(&format!("{base}/missing"))]);
        let run = action_run(cwd.clone(), "missing".to_string()).unwrap();
        let run = wait_step(&cwd, &run.id, 0);
        assert_eq!((run.state.as_str(), run.steps[0].state.as_str(), run.note.as_str()), ("failed", "failed", "step 1 failed"), "{run:?}");
        assert!(run.steps[0].note.contains("404"), "{run:?}");
        // A content type that the window cannot show.
        save(&cwd, "pdf", vec![show(&format!("{base}/file.pdf"))]);
        let run = action_run(cwd.clone(), "pdf".to_string()).unwrap();
        let run = wait_step(&cwd, &run.id, 0);
        assert_eq!(run.state, "failed");
        assert!(run.steps[0].note.contains("cannot show"), "{run:?}");
        // An address that does not answer.
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        save(&cwd, "none", vec![show(&format!("http://127.0.0.1:{port}/"))]);
        let run = action_run(cwd.clone(), "none".to_string()).unwrap();
        let run = wait_step(&cwd, &run.id, 0);
        assert_eq!(run.state, "failed");
        assert!(run.steps[0].note.starts_with("could not load"), "{run:?}");
        // A body above the limit.
        assert!(fetch(&format!("{base}/twenty"), 30, 10).unwrap_err().contains("larger than"));
        assert_eq!(web_view("image/svg+xml", "https://example.com/logo").unwrap(), ("image", "svg"));
        assert_eq!(web_view("", "https://example.com/a.PNG").unwrap(), ("image", "png"));
        // A show step that loaded when Dispatch ended: failed at the next list.
        let mut orphan = read_run(&Project::find(&cwd).unwrap(), &run.id).unwrap();
        orphan.id = "page-orphan".to_string();
        orphan.state = "running".to_string();
        orphan.ended = None;
        orphan.note.clear();
        orphan.steps[0].state = "running".to_string();
        orphan.steps[0].owner = None;
        write_run(&Project::find(&cwd).unwrap(), &orphan).unwrap();
        let listed = list(&Project::find(&cwd).unwrap());
        let orphan = listed.runs.iter().find(|run| run.id == "page-orphan").unwrap();
        assert_eq!((orphan.state.as_str(), orphan.steps[0].note.as_str()), ("failed", FETCH_ORPHAN_NOTE), "{orphan:?}");
        // The copies go with their action.
        let page = listed.runs.iter().find(|run| run.action == "page").unwrap().id.clone();
        assert!(project.actions_dir().join("web").join(&page).is_dir());
        action_delete(cwd.clone(), "page".to_string()).unwrap();
        assert!(!project.actions_dir().join("web").join(&page).exists());
        clean(&project);
    }

    #[test]
    #[ignore = "needs the internet"]
    fn a_real_web_address_loads() {
        let project = git_scratch("actions-web-real");
        let cwd = cwd_of(&project);
        save(&cwd, "real", vec![Step::Show { source: "https://example.com/".to_string() }]);
        let run = action_run(cwd.clone(), "real".to_string()).unwrap();
        let run = wait_step(&cwd, &run.id, 0);
        assert_eq!((run.state.as_str(), run.steps[0].view.as_str()), ("done", "html"), "{run:?}");
        assert!(fs::read_to_string(&run.steps[0].target).unwrap().contains("Example Domain"), "{run:?}");
        clean(&project);
    }

    #[test]
    fn task_list_marks_the_ticket_of_an_auto_step() {
        let (project, fake) = action_scratch("actions-auto");
        let cwd = cwd_of(&project);
        let start = |project: &Project, args: &[&str]| fake_script(project, &fake, args);
        save(&cwd, "auto", vec![Step::Claude { brief: "By itself".to_string(), ticket: "t-auto".to_string(), auto: true }]);
        save(&cwd, "manual", vec![Step::Claude { brief: "With a click".to_string(), ticket: "t-manual".to_string(), auto: false }]);
        run_with(&cwd, "auto", false, &start).unwrap();
        run_with(&cwd, "manual", false, &start).unwrap();
        let value = serde_json::to_value(pipeline::task_list(cwd.clone()).unwrap()).unwrap();
        let auto = |name: &str| value["tasks"].as_array().unwrap().iter().find(|task| task["name"] == name).unwrap()["auto"].clone();
        assert_eq!((auto("t-auto"), auto("t-manual")), (serde_json::json!(true), serde_json::json!(false)));
        assert_eq!(value["actions"]["actions"].as_array().unwrap().len(), 2);
        assert_eq!(value["actions"]["runs"].as_array().unwrap().len(), 2);
        // The task ended: the run is no longer at a running step, so the mark goes.
        write_file(&project.reports.join("t-auto.md"), "state: done\nneeds: nothing\nfiles: none\nplan: x\n\ndone\n").unwrap();
        let run_id = list(&Project::find(&cwd).unwrap()).runs.iter().find(|run| run.action == "auto").unwrap().id.clone();
        let run = advance(&cwd, &run_id, &start).unwrap();
        assert_eq!(run.state, "done");
        let value = serde_json::to_value(pipeline::task_list(cwd.clone()).unwrap()).unwrap();
        let task = value["tasks"].as_array().unwrap().iter().find(|task| task["name"] == "t-auto").unwrap().clone();
        assert_eq!(task["auto"], serde_json::json!(false));
        clean(&project);
    }

    // The tests of the move of old runs (ticket old-runs-of-the-actions-move-to-the).
    const ARCHIVE_DAY: u64 = 24 * 3600 * 1000;

    /// A run of `action` that started at `at` and ended one second later, in the state `state`; a
    /// `running` run is at a running Claude step, so `list` does not mark it failed.
    fn archive_run(project: &Project, id: &str, action: &str, at: u64, state: &str) {
        let running = state == "running";
        let step = RunStep { kind: "claude".to_string(), ticket: "t-x".to_string(), state: if running { "running" } else { "done" }.to_string(), started: Some(at), ..RunStep::default() };
        let run = ActionRun { id: id.to_string(), action: action.to_string(), name: format!("Action {action}"), started: at, ended: (!running).then_some(at + 1000), state: state.to_string(), steps: vec![step], ..ActionRun::default() };
        write_run(project, &run).unwrap();
    }

    /// The files below `.dispatch` with their bytes, by their path with `/`.
    fn archive_files(project: &Project) -> BTreeMap<String, Vec<u8>> {
        fn walk(dir: &Path, base: &Path, out: &mut BTreeMap<String, Vec<u8>>) {
            for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, base, out);
                } else {
                    out.insert(path.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/"), fs::read(&path).unwrap());
                }
            }
        }
        let mut out = BTreeMap::new();
        walk(&project.reports, &project.reports, &mut out);
        out
    }

    /// The names of the run files directly in a folder, sorted.
    fn archive_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir).into_iter().flatten().flatten().filter(|entry| entry.path().is_file()).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    }

    /// A project with the actions `a` and `b` and old and young runs (`now` minus days):
    /// - `a`: 2 young runs, 12 old done runs `a-old-00` (oldest) to `a-old-11`, and an old running
    ///   and an old held run older than all of them;
    /// - `b`: 3 old runs; `gone` (no definition): 12 old runs;
    /// - a file that does not parse, a `.tmp` file and the web copy of `a-old-00`.
    fn archive_scratch(name: &str, now: u64) -> Project {
        let project = git_scratch(name);
        let cwd = cwd_of(&project);
        save(&cwd, "a", vec![command("echo a")]);
        save(&cwd, "b", vec![command("echo b")]);
        let old = now - 30 * ARCHIVE_DAY;
        for index in 0..12u64 {
            archive_run(&project, &format!("a-old-{index:02}"), "a", old + index * 60_000, "done");
            archive_run(&project, &format!("gone-old-{index:02}"), "gone", old + index * 60_000, "failed");
        }
        archive_run(&project, "a-young-1", "a", now - ARCHIVE_DAY, "done");
        archive_run(&project, "a-young-2", "a", now - 2 * ARCHIVE_DAY, "failed");
        archive_run(&project, "a-running", "a", old - ARCHIVE_DAY, "running");
        archive_run(&project, "a-held", "a", old - 2 * ARCHIVE_DAY, "held");
        for index in 0..3u64 {
            archive_run(&project, &format!("b-old-{index}"), "b", old + index * 60_000, "done");
        }
        write_file(&project.actions_dir().join("broken.json"), "{ not json").unwrap();
        write_file(&project.actions_dir().join("stray.tmp"), "half").unwrap();
        write_file(&web_dir(&project).join("a-old-00").join("page.html"), "<p>copy</p>").unwrap();
        project
    }

    /// Ticket old-runs-of-the-actions-move-to-the: the move keeps the 10 newest runs of each action,
    /// the young runs and the running and held runs; each other run file is in `archive/actions`
    /// with the same name and bytes, the panel shows the same rows, the other files stay, and a
    /// second call moves nothing.
    #[test]
    fn archive_runs_moves_only_the_old_runs_and_keeps_the_panel() {
        let now = now();
        let project = archive_scratch("actions-archive-move", now);
        let age = crate::core::archive::OLD_AGE_MS;
        let before_list = serde_json::to_value(list(&project)).unwrap();
        let before = archive_files(&project);
        let running = fs::read(run_path(&project, "a-running")).unwrap();

        assert_eq!(archive_runs(&project, now, age).unwrap(), 6);
        let archived = crate::core::archive::actions_dir(&project);
        assert_eq!(archive_names(&archived), ["a-old-00.json", "a-old-01.json", "a-old-02.json", "a-old-03.json", "gone-old-00.json", "gone-old-01.json"]);
        let mut live: Vec<String> = ["a-held", "a-running", "a-young-1", "a-young-2", "b-old-0", "b-old-1", "b-old-2", "broken"].iter().map(|name| format!("{name}.json")).collect();
        live.extend((4..12).map(|index| format!("a-old-{index:02}.json")));
        live.extend((2..12).map(|index| format!("gone-old-{index:02}.json")));
        live.push("stray.tmp".to_string());
        live.sort();
        assert_eq!(archive_names(&project.actions_dir()), live);
        // The old running run stays with the same bytes; the web copy of a moved run stays.
        assert_eq!(fs::read(run_path(&project, "a-running")).unwrap(), running);
        assert!(web_dir(&project).join("a-old-00").join("page.html").is_file());
        // The files before are the files after, with the archive path turned back.
        let after: BTreeMap<String, Vec<u8>> = archive_files(&project).into_iter().map(|(rel, bytes)| (rel.strip_prefix("archive/").map_or(rel.clone(), str::to_string), bytes)).collect();
        assert!(after == before, "the files changed: {:?}", after.keys().collect::<Vec<_>>());
        // The panel shows the same rows.
        assert_eq!(serde_json::to_value(list(&project)).unwrap(), before_list);

        // A second call moves nothing.
        let whole = archive_files(&project);
        assert_eq!(archive_runs(&project, now, age).unwrap(), 0);
        assert!(archive_files(&project) == whole, "the second call changed a file");
        clean(&project);
    }

    /// Ticket old-runs-of-the-actions-move-to-the, decision 2: Delete action removes the live and the
    /// archived runs of the action and their web copies; the runs of another action stay.
    #[test]
    fn archive_delete_action_removes_its_archived_runs() {
        let now = now();
        let project = archive_scratch("actions-archive-delete", now);
        let cwd = cwd_of(&project);
        assert_eq!(archive_runs(&project, now, crate::core::archive::OLD_AGE_MS).unwrap(), 6);
        // The running and the held run end, so the delete is not refused.
        archive_run(&project, "a-running", "a", now - 40 * ARCHIVE_DAY, "done");
        archive_run(&project, "a-held", "a", now - 40 * ARCHIVE_DAY, "done");
        action_delete(cwd.clone(), "a".to_string()).unwrap();
        let archived = crate::core::archive::actions_dir(&project);
        assert_eq!(archive_names(&archived), ["gone-old-00.json", "gone-old-01.json"]);
        assert!(!web_dir(&project).join("a-old-00").exists());
        let live = archive_names(&project.actions_dir());
        assert!(!live.iter().any(|name| name.starts_with("a-") && name.ends_with(".json")), "{live:?}");
        assert!(live.contains(&"b-old-0.json".to_string()) && live.contains(&"gone-old-11.json".to_string()) && live.contains(&"broken.json".to_string()), "{live:?}");
        clean(&project);
    }

    /// Friday 2026-12-25, as a day number since 1970-01-01.
    const FRIDAY: u64 = 20_812;
    /// A moment of the local clock: days after that Friday, hours and minutes.
    fn clock(days: i64, hours: u64, minutes: u64) -> u64 {
        (FRIDAY as i64 + days) as u64 * DAY as u64 + (hours * 60 + minutes) * 60_000
    }
    const EVERY_DAY: [u8; 7] = [0, 1, 2, 3, 4, 5, 6];

    fn schedule(at: u16, days: &[u8], since: u64, last: u64) -> Schedule {
        Schedule { at, days: days.to_vec(), on: true, since, last, note: String::new() }
    }

    #[test]
    fn schedule_due_at_the_set_time_on_the_set_days() {
        assert_eq!(&tickets::iso(clock(0, 3, 0))[..16], "2026-12-25T03:00");
        let since = clock(-1, 12, 0);
        // Before the time, at the time and after it.
        let nightly = schedule(180, &EVERY_DAY, since, 0);
        assert!(!schedule_due(&nightly, clock(0, 2, 59)));
        assert!(schedule_due(&nightly, clock(0, 3, 0)));
        assert!(schedule_due(&nightly, clock(0, 9, 0)));
        // The switch off, and no weekday.
        assert!(!schedule_due(&Schedule { on: false, ..nightly.clone() }, clock(0, 9, 0)));
        assert!(!schedule_due(&schedule(180, &[], since, 0), clock(0, 9, 0)));
        // Friday is 5: a Saturday schedule waits for Saturday, a Friday one is due.
        assert!(!schedule_due(&schedule(180, &[6], since, 0), clock(0, 23, 59)));
        assert!(schedule_due(&schedule(180, &[6], since, 0), clock(1, 3, 0)));
        assert!(schedule_due(&schedule(180, &[5], since, 0), clock(0, 3, 0)));
        // The first sight: the time of today passed before the user set the schedule.
        let late = schedule(180, &EVERY_DAY, clock(0, 12, 0), 0);
        assert!(!schedule_due(&late, clock(0, 12, 0)) && !schedule_due(&late, clock(1, 2, 59)) && schedule_due(&late, clock(1, 3, 0)));
        // A weekly schedule that ran last Friday: not due before the time today, due after it.
        let weekly = schedule(180, &[5], since, clock(-7, 3, 0));
        assert!(!schedule_due(&weekly, clock(0, 2, 59)) && schedule_due(&weekly, clock(0, 3, 0)));
        // A week without Dispatch: a missed weekly time is due on the day before the next one.
        let missed = schedule(180, &[5], clock(-8, 12, 0), 0);
        assert!(schedule_due(&missed, clock(-1, 12, 0)) && schedule_due(&missed, clock(0, 2, 59)));
        // Midnight and the last minute of the day.
        assert!(schedule_due(&schedule(0, &[5], since, 0), clock(0, 0, 0)));
        assert!(!schedule_due(&schedule(1439, &[5], since, 0), clock(0, 23, 58)) && schedule_due(&schedule(1439, &[5], since, 0), clock(0, 23, 59)));
    }

    #[test]
    fn schedule_time_is_the_local_time_across_midnight_and_a_clock_change() {
        // UTC+9 (offset -540): Friday 00:30 there is Thursday 15:30 UTC.
        assert_eq!(local_millis(clock(-1, 15, 30), -540), clock(0, 0, 30));
        // UTC-8 (offset 480): Thursday 23:30 there is Friday 07:30 UTC.
        assert_eq!(local_millis(clock(0, 7, 30), 480), clock(-1, 23, 30));
        let since = clock(-1, 12, 0);
        let friday = schedule(30, &[5], since, 0);
        assert!(!schedule_due(&friday, local_millis(clock(-1, 15, 29), -540)));
        assert!(schedule_due(&friday, local_millis(clock(-1, 15, 30), -540)));
        assert!(!schedule_due(&friday, local_millis(clock(0, 7, 30), 480)));
        // The clock goes back one hour (offset -120, then -60) after the start at 20:00: the time of
        // yesterday does not come again, and 02:30, which the clock shows twice, gives one start.
        let evening = schedule(1200, &EVERY_DAY, since, local_millis(clock(0, 18, 0) + 20_000, -120));
        assert!(!schedule_due(&evening, local_millis(clock(1, 8, 0), -60)));
        assert!(schedule_due(&evening, local_millis(clock(1, 19, 0), -60)));
        let night = schedule(150, &EVERY_DAY, since, local_millis(clock(0, 0, 30) + 20_000, -120));
        assert!(!schedule_due(&night, local_millis(clock(0, 1, 30), -60)) && !schedule_due(&night, local_millis(clock(0, 1, 59), -60)));
        // The clock goes forward from 02:00 to 03:00: 02:30 is due at 03:00.
        let spring = schedule(150, &EVERY_DAY, since, 0);
        assert!(!schedule_due(&spring, local_millis(clock(0, 0, 59), -60)) && schedule_due(&spring, local_millis(clock(0, 1, 0), -120)));
    }

    #[test]
    fn schedule_save_checks_and_keeps_the_time_of_an_unchanged_schedule() {
        let project = git_scratch("actions-schedule-save");
        let cwd = cwd_of(&project);
        save(&cwd, "build", vec![command("echo built")]);
        let set = |at: u16, days: &[u8], on: bool, now: u64| schedule_at(&cwd, "build", at, days.to_vec(), on, now, 0).map(|list| list.schedules["build"].clone());
        assert!(list(&project).schedules.is_empty());
        assert_eq!(set(180, &[5, 1, 5], true, clock(0, 12, 0)).unwrap(), schedule(180, &[1, 5], clock(0, 12, 0), 0));
        // The same values again keep `since`; a new time, new days and a switch to on count from now.
        assert_eq!(set(180, &[1, 5], true, clock(0, 13, 0)).unwrap().since, clock(0, 12, 0));
        assert_eq!(set(200, &[1, 5], true, clock(0, 14, 0)).unwrap().since, clock(0, 14, 0));
        assert_eq!(set(200, &[1], true, clock(0, 15, 0)).unwrap().since, clock(0, 15, 0));
        assert!(!set(200, &[1], false, clock(0, 16, 0)).unwrap().on);
        assert_eq!(set(200, &[1], true, clock(1, 9, 0)).unwrap().since, clock(1, 9, 0));
        // What the host refuses.
        assert!(set(1440, &[1], true, 0).unwrap_err().contains("23:59"));
        assert!(set(200, &[7], true, 0).unwrap_err().contains("weekday"));
        assert!(set(200, &[], true, 0).unwrap_err().contains("at least one weekday"));
        assert!(set(200, &[], false, 0).is_ok());
        for bad in ["../build", "a b", "a/b", ""] {
            assert!(schedule_at(&cwd, bad, 200, vec![1], true, 0, 0).is_err(), "{bad}");
        }
        assert!(schedule_at(&cwd, "gone", 200, vec![1], true, 0, 0).unwrap_err().contains("no action gone"));
        assert_eq!(fs::read_dir(project.schedules_dir()).unwrap().count(), 1);
        // The task list of the window has the schedules by the same names.
        let value = serde_json::to_value(list(&project)).unwrap();
        assert_eq!(value["schedules"]["build"]["at"], 200);
        clean(&project);
    }

    #[test]
    fn schedule_starts_a_due_action_once() {
        let project = git_scratch("actions-schedule-run");
        let cwd = cwd_of(&project);
        let none = |_: &Project, _: &[&str]| Err::<String, String>("no plan run in this test".to_string());
        let tick = |now: u64| schedule_run_at(&cwd, now, 0, &none).unwrap();
        let count = || read_runs(&project).len();
        save(&cwd, "build", vec![command("echo built")]);
        save(&cwd, "other", vec![command("echo other")]);
        assert!(tick(clock(0, 12, 0)).is_empty());
        schedule_at(&cwd, "build", 180, EVERY_DAY.to_vec(), true, clock(0, 12, 0), 0).unwrap();
        assert!(tick(clock(0, 12, 1)).is_empty() && tick(clock(1, 2, 59)).is_empty());
        assert_eq!(count(), 0);
        // The set time: one start, marked as scheduled, and no second one on that day.
        assert_eq!(tick(clock(1, 3, 0)), ["build"]);
        let run = read_runs(&project).remove(0);
        assert!(run.scheduled && run.action == "build", "{run:?}");
        assert_eq!(wait_step(&cwd, &run.id, 0).state, "done");
        assert!(tick(clock(1, 3, 1)).is_empty() && tick(clock(1, 23, 59)).is_empty() && tick(clock(2, 2, 59)).is_empty());
        assert_eq!(count(), 1);
        // Five days without Dispatch: one late start.
        assert_eq!(tick(clock(6, 10, 0)), ["build"]);
        assert!(tick(clock(6, 10, 1)).is_empty());
        assert_eq!(count(), 2);
        let late = read_runs(&project).into_iter().find(|one| one.id != run.id).unwrap();
        wait_step(&cwd, &late.id, 0);
        // The switch off starts nothing; a click still runs the action and is not scheduled.
        schedule_at(&cwd, "build", 180, EVERY_DAY.to_vec(), false, clock(6, 11, 0), 0).unwrap();
        assert!(tick(clock(8, 10, 0)).is_empty());
        let clicked = action_run(cwd.clone(), "build".to_string()).unwrap();
        assert!(!clicked.scheduled);
        wait_step(&cwd, &clicked.id, 0);
        clean(&project);
    }

    #[test]
    fn schedule_refused_start_leaves_its_reason_and_waits_for_the_next_time() {
        let project = git_scratch("actions-schedule-busy");
        let cwd = cwd_of(&project);
        let none = |_: &Project, _: &[&str]| Err::<String, String>("no plan run in this test".to_string());
        let tick = |now: u64| schedule_run_at(&cwd, now, 0, &none).unwrap();
        // The command waits for go.txt (at most 60 s), so the action still runs at its set time.
        save(&cwd, "slow", vec![command(shell("(for /l %i in (1,1,60) do @if not exist go.txt @ping -n 2 127.0.0.1 >nul)& exit /b 0", "i=0; while [ ! -e go.txt ] && [ $i -lt 60 ]; do sleep 1; i=$((i+1)); done; exit 0"))]);
        let run = action_run(cwd.clone(), "slow".to_string()).unwrap();
        schedule_at(&cwd, "slow", 180, EVERY_DAY.to_vec(), true, clock(0, 12, 0), 0).unwrap();
        assert_eq!(tick(clock(1, 3, 0)), ["slow"]);
        assert_eq!(read_runs(&project).len(), 1);
        let kept = list(&project).schedules["slow"].clone();
        assert!(kept.note.contains("runs already") && kept.last == clock(1, 3, 0) && kept.on, "{kept:?}");
        // It does not come again each minute, also after the run ended.
        write_file(&project.root.join("go.txt"), "go").unwrap();
        wait_step(&cwd, &run.id, 0);
        assert!(tick(clock(1, 3, 1)).is_empty());
        // The next set time starts it and clears the reason.
        assert_eq!(tick(clock(2, 3, 0)), ["slow"]);
        assert_eq!(list(&project).schedules["slow"].note, "");
        let next = read_runs(&project).into_iter().find(|one| one.id != run.id).unwrap();
        wait_step(&cwd, &next.id, 0);
        clean(&project);
    }

    #[test]
    fn schedule_of_a_deleted_action_starts_nothing() {
        let project = git_scratch("actions-schedule-delete");
        let cwd = cwd_of(&project);
        let none = |_: &Project, _: &[&str]| Err::<String, String>("no plan run in this test".to_string());
        let set = || schedule_at(&cwd, "build", 180, EVERY_DAY.to_vec(), true, clock(0, 12, 0), 0).unwrap();
        save(&cwd, "build", vec![command("echo built")]);
        set();
        action_delete(cwd.clone(), "build".to_string()).unwrap();
        assert!(!schedule_path(&project, "build").exists());
        // Another computer deleted the action: the file stays, starts nothing and does not show; a
        // new action of the same id does not get it.
        save(&cwd, "build", vec![command("echo built")]);
        set();
        write_definitions(&project, Vec::new()).unwrap();
        assert!(schedule_path(&project, "build").is_file() && list(&project).schedules.is_empty());
        assert!(schedule_run_at(&cwd, clock(1, 3, 0), 0, &none).unwrap().is_empty());
        save(&cwd, "build", vec![command("echo new")]);
        assert!(list(&project).schedules.is_empty() && schedule_run_at(&cwd, clock(1, 3, 0), 0, &none).unwrap().is_empty());
        assert!(read_runs(&project).is_empty());
        // A change of an action keeps its schedule.
        set();
        save(&cwd, "build", vec![command("echo changed")]);
        assert_eq!(list(&project).schedules.len(), 1);
        clean(&project);
    }

    #[test]
    fn schedule_brief_says_that_the_schedule_started_the_task() {
        let (project, fake) = action_scratch("actions-schedule-brief");
        let cwd = cwd_of(&project);
        let start = |project: &Project, args: &[&str]| fake_script(project, &fake, args);
        save(&cwd, "nightly", vec![Step::Claude { brief: "Look at the log".to_string(), ticket: "t-nightly".to_string(), auto: false }]);
        schedule_at(&cwd, "nightly", 180, EVERY_DAY.to_vec(), true, clock(0, 12, 0), 0).unwrap();
        assert_eq!(schedule_run_at(&cwd, clock(1, 3, 0), 0, &start).unwrap(), ["nightly"]);
        let brief = fs::read_to_string(project.briefs().join("t-nightly.md")).unwrap();
        assert!(brief.contains("of the Actions panel, started by its schedule on ") && !brief.contains("clicked by the user"), "{brief}");
        clean(&project);
    }

    /// Two computers share the branch `dispatch/tasks`: a schedule on it would run on both.
    #[test]
    fn schedule_file_is_not_on_the_tasks_branch() {
        let (project, _fake) = action_scratch("actions-schedule-branch");
        let cwd = cwd_of(&project);
        save(&cwd, "build", vec![command("echo built")]);
        schedule_at(&cwd, "build", 180, EVERY_DAY.to_vec(), true, clock(0, 12, 0), 0).unwrap();
        assert!(schedule_path(&project, "build").is_file());
        pipeline::task_list(cwd.clone()).unwrap();
        let files = git_ok(&project.root, &["ls-tree", "-r", "--name-only", "dispatch/tasks"]);
        assert!(files.lines().any(|file| file == ".dispatch/actions.json"), "{files}");
        assert!(!files.contains("schedules/"), "{files}");
        let ignore = fs::read_to_string(project.reports.join(".gitignore")).unwrap();
        assert_eq!(ignore.lines().filter(|line| *line == "schedules/").count(), 1, "{ignore}");
        clean(&project);
    }
}
