//! The list of the Claude Code chats on this computer, for the chat panel.

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::core::claude::cli;
use crate::core::claude::session::{find_claude_session, running_sessions, session_status};
use crate::core::commandtimes::{command_key, last_time, read_times, record_time, CommandTime, LONG_COMMAND_MS, TIMES_FILE};
use crate::core::info::{is_descendant, parent_pids};
use crate::core::{err, Core};

/// The list reads only this many bytes from the start and from the end of a transcript.
/// A transcript can have many megabytes.
const PART_BYTES: u64 = 64 * 1024;

#[derive(Serialize)]
pub struct Chat {
    /// The session id. `claude --resume <id>` opens the chat.
    id: String,
    title: String,
    /// The folder in which Claude Code finds the chat.
    cwd: Option<String>,
    /// Milliseconds since the Unix epoch.
    modified: u64,
    /// The start of the chat: the creation time of its transcript, in the same unit.
    created: u64,
    /// A Claude Code process has the chat open.
    running: bool,
    /// The terminal of this app in which the chat runs.
    pane: Option<String>,
}

/// What the app read from one transcript. `None` is a transcript without a title.
type Summary = Option<(String, Option<String>)>;

/// The summary of each transcript, with the change time, the size and the start time of the file
/// at the read; since ticket the-worker-list-and-the-chat-list-learn also the kept chat list.
#[derive(Default)]
pub struct ChatCache(Mutex<ChatMemory>);

/// What the chat list keeps between two calls.
#[derive(Default)]
pub(crate) struct ChatMemory {
    /// Each transcript of the last look, with the change time, the size and the start time of the
    /// file at the read, and its summary. An entry of a file that left leaves.
    files: HashMap<PathBuf, (u64, u64, u64, Summary)>,
    /// The entries are a full listing: a call can build its rows from them.
    full: bool,
    /// The session id and the process id of each session file of the last read.
    sessions: Vec<(String, u32)>,
    /// The time of the last full listing.
    listed: Option<std::time::Instant>,
}

/// The lines in which Claude Code writes the title of a chat.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TitleEntry {
    custom_title: Option<String>,
    ai_title: Option<String>,
    last_prompt: Option<String>,
}

fn read_part(file: &mut fs::File, start: u64, len: u64) -> Option<String> {
    let mut bytes = vec![0; len as usize];
    file.seek(SeekFrom::Start(start)).ok()?;
    file.read_exact(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// The values of the `cwd` fields in JSON text. It reads the text without a full parse.
fn cwd_values(text: &str) -> impl Iterator<Item = String> + '_ {
    const KEY: &str = "\"cwd\":";
    text.match_indices(KEY).filter_map(|(at, _)| {
        let rest = &text[at + KEY.len()..];
        let mut escaped = false;
        let end = rest.bytes().enumerate().skip(1).find_map(|(index, byte)| {
            let close = byte == b'"' && !escaped;
            escaped = byte == b'\\' && !escaped;
            close.then_some(index)
        })?;
        serde_json::from_str(&rest[..=end]).ok()
    })
}

/// Claude Code makes the name of a project folder from the start folder of the chat.
fn is_project_of(folder: &str, cwd: &str) -> bool {
    let name: String = cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    name.eq_ignore_ascii_case(folder)
}

pub(super) fn read_summary(path: &Path, size: u64) -> Summary {
    let mut file = fs::File::open(path).ok()?;
    let len = size.min(PART_BYTES);
    let tail = read_part(&mut file, size - len, len)?;

    // Claude Code writes the title again and again. The last one is near the end of the file.
    let (mut custom, mut ai, mut prompt) = (None, None, None);
    for line in tail.lines() {
        let Some(kind) = line.strip_prefix("{\"type\":\"") else { continue };
        if !["custom-title", "ai-title", "last-prompt"].iter().any(|title| kind.starts_with(title)) {
            continue;
        }
        if let Ok(entry) = serde_json::from_str::<TitleEntry>(line) {
            custom = entry.custom_title.or(custom);
            ai = entry.ai_title.or(ai);
            prompt = entry.last_prompt.or(prompt);
        }
    }
    let title = custom.or(ai).or(prompt)?;

    // A chat can go to a different folder. Claude Code resumes it in the folder of its project.
    let head = read_part(&mut file, 0, len)?;
    let folder = path.parent()?.file_name()?.to_str()?;
    let first = cwd_values(&head).next();
    let last = cwd_values(&tail).last();
    let cwd = match (first, last) {
        (Some(first), _) if is_project_of(folder, &first) => Some(first),
        (first, last) => last.or(first),
    };
    Some((title, cwd))
}

/// A background session of Claude Code, as `claude agents --json --all` gives it.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Worker {
    /// `claude attach <id>` opens the worker.
    id: String,
    name: Option<String>,
    cwd: Option<String>,
    session_id: Option<String>,
    /// Milliseconds since the Unix epoch.
    started_at: Option<u64>,
    /// The end of a worker that does not run: the `at` of the last line of its
    /// `~/.claude/jobs/<id>/timeline.jsonl`, as Claude Code wrote it (an ISO time). Not
    /// `lastTerminalAt` of its `state.json`: that field is hours late for some workers
    /// (worker-durations). Claude Code does not give the end; this app reads it.
    #[serde(skip_deserializing)]
    ended_at: Option<String>,
    /// `working`, `blocked`, `done`, `failed` or `stopped`.
    state: Option<String>,
    /// `waiting` while the session waits at a prompt, `idle` when its turn ended.
    status: Option<String>,
    /// Why a blocked worker waits for the user.
    waiting_for: Option<String>,
    /// For a worker at a permission prompt (`blocked` and `waiting`): the prompt as the screen of
    /// its session shows it (ticket a-worker-that-waits-at-a-permission). `claude agents` gives
    /// only `waitingFor: permission prompt`. None for every other worker and when the screen has
    /// no prompt box.
    #[serde(skip_deserializing)]
    prompt: Option<WorkerPrompt>,
    /// The process of the session while Claude Code still runs one for it.
    pid: Option<u32>,
    /// Claude Code still holds the session (ticket stale-workers-list): its state before `settle`
    /// was `blocked` or `working`, or it has a process. `settle` hides the first fact, so it is
    /// kept here; `claude stop` can end such a session.
    #[serde(skip_deserializing)]
    held: bool,
    /// The agents that the worker started. This app counts them. Claude Code does not give them.
    #[serde(skip_deserializing)]
    agents: u32,
    /// The agents that wrote to their transcript a short time ago. It is an estimate.
    #[serde(skip_deserializing)]
    agents_active: u32,
    /// For a `done` run of the pipeline (`<ticket> [plan]` or `<ticket> [work]`): true when this
    /// run wrote its result, the plan or the report; false when not (ticket early-done-line). A
    /// turn can end while the background commands of the session still run, and the session goes
    /// on by itself later. None for every other worker. The window counts the end only then.
    #[serde(skip_deserializing)]
    result: Option<bool>,
    /// For a `done` run of the pipeline without its result (`result` false): true when the job has
    /// nothing left in flight (`inFlight.tasks` and `inFlight.queued` of its
    /// `~/.claude/jobs/<id>/state.json` are 0), false when it still has background work that can
    /// go on by itself, None without the file or the fields (ticket a-plan-run-that-ends-without-a-plan).
    /// True means the run ended for good without its plan or report.
    #[serde(skip_deserializing)]
    finished: Option<bool>,
    /// For a run with `finished` true: the `needs` text of `~/.claude/jobs/<id>/state.json`, why the
    /// job stopped in the words of Claude Code (ticket a-work-run-that-ended-without-a-report), for
    /// example "login required — run /login · Login reached its time limit". A model that ends its
    /// turn with a question writes it there too. None without the field.
    #[serde(skip_deserializing)]
    reason: Option<String>,
    /// For a done work run with its result (`result` true): the `state:` line of its report
    /// (ticket voice-said-that-task-is-done-but-i-had). None for every other worker.
    #[serde(skip_deserializing)]
    report_state: Option<String>,
    /// For the newest run of the pipeline of its name that is `done` or `stopped` without its result:
    /// the text of the last message of its transcript when Claude Code wrote it as an API error, for
    /// example "Login reached its time limit · Please run /login" (ticket
    /// a-run-that-stopped-at-a-login-or-limit). `claude stop` takes `needs` and `inFlight` out of
    /// `state.json`; the transcript keeps the error. None for every other worker.
    #[serde(skip_deserializing)]
    error: Option<String>,
    /// For a worker with `error`: the `error` field of that transcript line, the kind of the stop,
    /// for example `rate_limit` (the 5-hour or weekly usage limit) or `authentication_failed` (ticket
    /// if-claude-hourly-or-weekly-limits-are). None without one.
    #[serde(skip_deserializing)]
    error_kind: Option<String>,
    /// For the newest run of the pipeline of its name that is `failed` without its result: the
    /// `reapedMidWorkAt` text of its `~/.claude/jobs/<id>/state.json`, the time (ISO) at which the
    /// daemon found the session dead while it worked (ticket a-failed-plan-run-or-work-run-gives-a).
    /// Such a job has no `needs`. None for every other worker.
    #[serde(skip_deserializing)]
    reaped_at: Option<String>,
    /// True for a run that `settle_turn_end` made done only through the result of a later job of
    /// the same task (ticket a-finished-work-run-that-claude-code). The window keeps quiet about
    /// that end: the report exists.
    #[serde(skip_deserializing)]
    superseded: bool,
    /// For a run of the pipeline that the list keeps at `working` with `status: idle`, without its
    /// plan or report from this run, and whose job has nothing in flight: true (ticket
    /// a-worker-that-waits-with-no-turn-does). The turn ended and nothing goes on by itself; a
    /// follow-up continues the run. The state stays `working`, so the run still holds its task.
    #[serde(skip_deserializing)]
    idle: bool,
    /// True for a work run that `keep_in_flight` keeps at `working`, from `blocked`, from `done` or from
    /// `working` and `idle`: its turn ended while its background work goes on. Only for the later steps of
    /// `workers_of`.
    #[serde(skip)]
    parked: bool,
    /// For a `working` run of the pipeline that is not `idle`: the background command that it waits
    /// on when the wait looks hung (ticket 1-2). The job has an open shell task that started at least
    /// `STUCK_LIMIT_MS` ago, the transcript got no write for that time, and no output file of an open
    /// task grew in that time, and no open command did work (`CommandWork`). None for every other worker.
    #[serde(skip_deserializing)]
    stuck: Option<StuckWait>,
    /// As `stuck`, but an open command still did work in that time: the first such command (ticket
    /// a-working-test-no-longer-shows-as-stuck). Its own field: an older window reads `stuck` as hung.
    #[serde(skip_deserializing)]
    quiet: Option<StuckWait>,
    /// For a `working` run of the pipeline whose turn ended while a background command runs: the
    /// command that runs longest, from `LONG_COMMAND_MS` on (ticket
    /// the-task-card-shows-when-a-long-test-can). None while the run is `stuck` or `quiet`.
    #[serde(skip_deserializing)]
    waits: Option<StuckWait>,
}

/// The background command that a quiet run waits on (ticket 1-2).
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StuckWait {
    /// The id of the background task, `fan[].id` of the job state.
    task: String,
    /// The words of the worker for the command, None when the call has none.
    description: Option<String>,
    /// The whole command, cut at `COMMAND_CHARS` characters.
    command: String,
    /// The output file of the command, None when the transcript does not name it.
    output: Option<String>,
    /// The last write of the transcript, in milliseconds since the Unix epoch.
    since: u64,
    /// The start of the command, in the same unit.
    started: u64,
    /// The measured time of the last run of the same command in milliseconds, None without one.
    last: Option<u64>,
    /// `BackgroundCommand::key` of the command.
    #[serde(skip)]
    key: String,
}

/// The permission prompt of a worker, read from the screen of its session (ticket
/// a-worker-that-waits-at-a-permission).
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkerPrompt {
    /// The title line of the box, for example "Bash command".
    tool: String,
    /// The lines between the two dashed rules of the box (the command), or every text line of the
    /// box without these rules.
    command: String,
    /// The other text lines of the box: the description of the command, and why Claude Code asks.
    reason: Option<String>,
    /// The seconds from "will automatically block this request in M:SS", None without that line.
    seconds_left: Option<u32>,
}

impl Worker {
    /// Claude Code marks a session that ended its turn with a question as `blocked`, with the
    /// same word as a session at a permission prompt. Only the prompt waits (`status` is
    /// `waiting`). A worker puts its question into the report and ends its turn, so that
    /// worker is done: its card shows the question, and a resume of it is no copy.
    fn settle(&mut self) {
        self.held = matches!(self.state.as_deref(), Some("blocked" | "working")) || self.pid.is_some();
        if self.state.as_deref() == Some("blocked") && self.status.as_deref() != Some("waiting") {
            self.state = Some("done".to_string());
            self.waiting_for = None;
        }
    }

    /// Whether this is a work run whose turn ended and whose background command can still run. Claude
    /// Code marks it `blocked`, or `done` from the words of its last message (ticket
    /// a-run-that-claude-code-marks-done-keeps), and it is not at a prompt, or `working` with the
    /// status `idle` (`busy` and `shell` can still have a turn). A dead job can keep its old numbers
    /// after its session ended, so a blocked or done run needs a process or a status.
    fn can_park(&self) -> bool {
        let turn_ended = match self.state.as_deref() {
            Some("blocked" | "done") => self.status.as_deref() != Some("waiting") && (self.pid.is_some() || self.status.is_some()),
            Some("working") => self.status.as_deref() == Some("idle"),
            _ => false,
        };
        turn_ended
            && self.name.as_deref().and_then(run_of).is_some_and(|(_, plan)| !plan)
    }

    /// Before `settle`: a run of `can_park` with background work in flight (`job_finished` of its job
    /// is `Some(false)`) is `working` and keeps its work folder, also with a written report (tickets
    /// a-run-keeps-its-work-folder-while-its and the-window-shows-a-run-as-done-only-when).
    /// `Worker-State` of the worker script has the same rule.
    fn keep_in_flight(&mut self, in_flight_done: Option<bool>) {
        if self.can_park() && in_flight_done == Some(false) {
            self.state = Some("working".to_string());
            self.waiting_for = None;
            self.parked = true;
        }
    }

    /// The daemon of Claude Code settles a session that it still marks `blocked` as crashed when
    /// it shuts down, hours after the turn ended (late-crash-label: job 653e9fa1, "exit 66 before
    /// init"), and the list then says `failed`. The timeline gets no line for it. A `failed`
    /// worker whose last step is `blocked` and whose task has a report ended its turn with a
    /// question: it is done. A crash while it worked (last step `working`) or a worker without a
    /// report stays failed.
    fn settle_late_crash(&mut self, last_state: Option<&str>, has_report: bool) {
        if self.state.as_deref() == Some("failed") && last_state == Some("blocked") && has_report {
            self.state = Some("done".to_string());
            self.waiting_for = None;
        }
    }

    /// Claude Code can keep a session at `working` after its turn ended (ticket
    /// title-task-card-shows-working-after-the: job 73d83b4a stayed `working` for 30 minutes after
    /// its last line). The session is then `idle`. A run of the pipeline that is idle and wrote its
    /// result (the plan or the report) in this run is done. `busy` and `shell` still run: a
    /// background command can go on by itself. `held` stays: Claude Code still holds the session.
    /// A result of a later job of the same task (`later_result`) ends an older idle run too
    /// (ticket a-finished-work-run-that-claude-code). A `parked` run, blocked, done or idle, ends only by such
    /// a later result: its own report can be written while its command still runs.
    fn settle_turn_end(&mut self, result_written: bool, later_result: bool) {
        let ended = if self.parked { later_result } else { self.status.as_deref() == Some("idle") && (result_written || later_result) };
        if self.state.as_deref() == Some("working") && ended {
            self.state = Some("done".to_string());
        }
    }

    /// A run that `settle_turn_end` left at `working` while its session is `idle` has no turn: it
    /// waits for a follow-up (ticket a-worker-that-waits-with-no-turn-does). `in_flight_done` is
    /// `job_finished` of its job: `Some(false)` means background work can still go on by itself,
    /// so the run still works. None (no file or fields) counts as nothing in flight.
    fn settle_idle(&mut self, in_flight_done: Option<bool>) {
        self.idle = self.state.as_deref() == Some("working") && self.status.as_deref() == Some("idle") && in_flight_done != Some(false);
    }
}

/// An agent counts as active when Claude Code wrote to its transcript in this time.
const AGENT_ACTIVE_TIME: Duration = Duration::from_secs(60);

/// Counts the agents of a session: all of them, and the ones that are active.
/// Claude Code writes `<project>/<session>/subagents/agent-<id>.jsonl` for each agent.
/// `folders` is `flow::session_folders`: only the folders that hold a folder `<session>` are asked.
fn count_agents(folders: &HashMap<String, Vec<PathBuf>>, session_id: &str) -> (u32, u32) {
    // The id becomes a part of a path.
    if !session_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return (0, 0);
    }
    let candidates = folders.get(session_id).map(Vec::as_slice).unwrap_or_default();
    let dir = candidates.iter().map(|project| project.join(session_id).join("subagents")).find(|dir| dir.is_dir());
    let (mut all, mut active) = (0, 0);
    for entry in dir.and_then(|dir| fs::read_dir(dir).ok()).into_iter().flatten().flatten() {
        if entry.path().extension().is_none_or(|ext| ext != "jsonl") {
            continue;
        }
        all += 1;
        let age = entry.metadata().ok().and_then(|meta| meta.modified().ok()).and_then(|time| time.elapsed().ok());
        if age.is_some_and(|age| age < AGENT_ACTIVE_TIME) {
            active += 1;
        }
    }
    (all, active)
}

/// The `at` and the `state` of the last line of a worker's timeline that is JSON and has a text
/// `at`. Claude Code writes one line for each step of the worker; the last one is its end, and its
/// state tells how the turn ended (`blocked` for a question, `working` for a crash while it
/// worked). A last line that is empty or half written is skipped, and the line before it counts.
pub(super) fn timeline_end(text: &str) -> Option<(String, Option<String>)> {
    text.lines().rev().find_map(|line| {
        let entry: Value = serde_json::from_str(line.trim()).ok()?;
        let at = entry.get("at")?.as_str()?.to_string();
        Some((at, entry.get("state").and_then(Value::as_str).map(str::to_string)))
    })
}

/// The end of a worker that ended and the state of its last step, from
/// `<home>/.claude/jobs/<id>/timeline.jsonl`.
fn worker_end(claude: &Path, id: &str) -> Option<(String, Option<String>)> {
    // The id becomes a part of a path.
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return None;
    }
    timeline_end(&fs::read_to_string(claude.join("jobs").join(id).join("timeline.jsonl")).ok()?)
}

/// How long after the last change of a job file its `inFlight.queued` counts. Claude Code can keep the
/// number for weeks after the message was answered (jobs 7726c12c and 0892a627). `Job-InFlight` of the
/// worker script has the same time.
const QUEUED_COUNTS: Duration = Duration::from_secs(10 * 60);

/// Whether a job has nothing left in flight, from the text of its `state.json`: true when
/// `inFlight.tasks` and `inFlight.queued` are 0, false when either is above 0, None when the
/// text is no JSON or lacks a field (Claude Code 2.1.319). `age` is the time since the last change of
/// the file: `queued` counts only below `QUEUED_COUNTS`, or when the age is unknown. `tasks` does not
/// count when `inFlight.kinds` names only the watch of a published page, which does not end by itself
/// (job 0b87da06). `Job-InFlight` of the worker script has the same rules.
pub(super) fn job_finished(text: &str, age: Option<Duration>) -> Option<bool> {
    let state: Value = serde_json::from_str(text).ok()?;
    let in_flight = state.get("inFlight")?;
    let tasks = in_flight.get("tasks")?.as_u64()?;
    let queued = in_flight.get("queued")?.as_u64()?;
    let only_watch = in_flight.get("kinds").and_then(Value::as_array).is_some_and(|kinds| !kinds.is_empty() && kinds.iter().all(|kind| kind.as_str() == Some("artifact_watch")));
    let queued_counts = age.is_none_or(|age| age < QUEUED_COUNTS);
    Some((tasks == 0 || only_watch) && (queued == 0 || !queued_counts))
}

/// An open background command of a job, from `fan[]` of its `state.json` (ticket 1-2).
#[derive(Debug, PartialEq, Clone)]
pub(super) struct FanTask {
    /// The id of the background task, as the transcript names it.
    pub(super) id: String,
    /// The command, cut by Claude Code at about 200 characters with `…`.
    pub(super) label: String,
    /// Milliseconds since the Unix epoch.
    pub(super) started_at: u64,
}

/// The open background commands of a job, from the text of its `state.json`: the entries of `fan`
/// with `kind` `shell` and without `doneAt` (Claude Code 2.1.337, job b5119916; job c93a6139 kept an
/// ended command with `doneAt` and `failed`). An empty list when the text is no JSON or has no `fan`;
/// an entry without its id or start is left out.
pub(super) fn job_fan(text: &str) -> Vec<FanTask> {
    let Ok(state) = serde_json::from_str::<Value>(text) else { return Vec::new() };
    let Some(fan) = state.get("fan").and_then(Value::as_array) else { return Vec::new() };
    fan.iter()
        .filter(|task| task.get("kind").and_then(Value::as_str) == Some("shell") && task.get("doneAt").is_none_or(Value::is_null))
        .filter_map(|task| {
            Some(FanTask {
                id: task.get("id")?.as_str()?.to_string(),
                label: task.get("label").and_then(Value::as_str).unwrap_or_default().to_string(),
                started_at: task.get("startedAt")?.as_u64()?,
            })
        })
        .collect()
}

/// A background command that ended.
#[derive(Debug, PartialEq, Clone)]
pub(super) struct EndedTask {
    pub(super) task: FanTask,
    /// Milliseconds since the Unix epoch.
    pub(super) done_at: u64,
    /// It ended with an error, or something killed it.
    pub(super) failed: bool,
}

/// The ended background commands of a job, from the entries of `fan` that `job_fan` leaves out:
/// Claude Code keeps an ended command there with `doneAt` (ticket the-task-card-shows-when-a-long-test-can).
pub(super) fn job_ended(text: &str) -> Vec<EndedTask> {
    let Ok(state) = serde_json::from_str::<Value>(text) else { return Vec::new() };
    let Some(fan) = state.get("fan").and_then(Value::as_array) else { return Vec::new() };
    fan.iter()
        .filter(|task| task.get("kind").and_then(Value::as_str) == Some("shell"))
        .filter_map(|task| {
            Some(EndedTask {
                task: FanTask {
                    id: task.get("id")?.as_str()?.to_string(),
                    label: task.get("label").and_then(Value::as_str).unwrap_or_default().to_string(),
                    started_at: task.get("startedAt")?.as_u64()?,
                },
                done_at: task.get("doneAt")?.as_u64()?,
                failed: task.get("failed").and_then(Value::as_bool).unwrap_or(false),
            })
        })
        .collect()
}

/// What the transcript says about a background command (ticket a-working-test-no-longer-shows-as-stuck).
#[derive(Debug, PartialEq, Clone)]
pub(super) struct BackgroundCommand {
    /// `input.description` of the Bash call, the words of the worker.
    pub(super) description: Option<String>,
    /// The whole command, cut at `COMMAND_CHARS` characters.
    pub(super) command: String,
    pub(super) output: Option<String>,
    /// `command_key` of the command before the cut; empty when only a cut text is known.
    pub(super) key: String,
}

/// The tooltip of a card shows this much of a command.
const COMMAND_CHARS: usize = 2_000;

/// The command of the background task `task`, its description and its output file, from the text
/// of a transcript (ticket 1-2). The result line of the Bash call names the task in
/// `toolUseResult.backgroundTaskId` and the file in `toolUseResult.backgroundOutputPath`; its
/// `tool_use_id` leads to the call with `input.command` and `input.description` (Claude Code
/// 2.1.337, job b5119916). None without the result line or the call.
pub(super) fn background_output(transcript: &str, task: &str) -> Option<BackgroundCommand> {
    let parts = |line: &Value| line.get("message").and_then(|message| message.get("content")).and_then(Value::as_array).cloned().unwrap_or_default();
    let (use_id, output) = transcript.lines().filter(|line| line.contains(task)).find_map(|line| {
        let line: Value = serde_json::from_str(line).ok()?;
        let result = line.get("toolUseResult")?;
        if result.get("backgroundTaskId")?.as_str()? != task {
            return None;
        }
        let output = result.get("backgroundOutputPath").and_then(Value::as_str).map(str::to_string);
        let use_id = parts(&line).iter().find(|part| part.get("type").and_then(Value::as_str) == Some("tool_result"))?.get("tool_use_id")?.as_str()?.to_string();
        Some((use_id, output))
    })?;
    let (description, command) = transcript.lines().filter(|line| line.contains(&use_id)).find_map(|line| {
        let line: Value = serde_json::from_str(line).ok()?;
        parts(&line).iter().find_map(|part| {
            if part.get("type").and_then(Value::as_str) != Some("tool_use") || part.get("id").and_then(Value::as_str) != Some(use_id.as_str()) {
                return None;
            }
            let input = part.get("input")?;
            let description = input.get("description").and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty()).map(str::to_string);
            Some((description, input.get("command")?.as_str()?.trim().to_string()))
        })
    })?;
    Some(BackgroundCommand { description, command: command.chars().take(COMMAND_CHARS).collect(), output, key: command_key(&command) })
}

/// A wait on a background command counts as stuck after this time without a sign of life (ticket
/// 1-2, user decision 2).
const STUCK_LIMIT_MS: u64 = 30 * 60_000;

/// The shortest time over which the processor time of a command is compared.
const WORK_WINDOW_MS: u64 = 60_000;
/// A command worked in a window when it used at least this share of one processor core, in percent.
/// Measured on 2026-12-22 over 3 minutes: see `.claude/memory.md`, ticket
/// a-working-test-no-longer-shows-as-stuck.
const WORK_PERCENT: u64 = 5;
/// A command without work gets its sign only after this time of measurement.
const WORK_FIRST_MS: u64 = 5 * 60_000;
/// Several windows ask at once: a sample needs this distance to the last one.
const WORK_SAMPLE_MS: u64 = 4_000;

/// Whether an open background command works (ticket a-working-test-no-longer-shows-as-stuck).
#[derive(Debug, PartialEq, Clone, Copy)]
enum WorkSign {
    /// It used processor time in the last `STUCK_LIMIT_MS`.
    Works,
    /// It used none, or this computer gives no processor times.
    Idle,
    /// The measurement is younger than `WORK_FIRST_MS` and saw no work yet.
    Unknown,
}

/// A process at one sample.
#[derive(Debug, PartialEq, Clone, Copy)]
struct ProcessSample {
    pid: u32,
    /// Milliseconds since the Unix epoch. Windows gives an id again soon, so the id and the start
    /// time together name a process.
    started: u64,
    /// The processor time since the start, in milliseconds.
    used: u64,
}

/// The processor time of one open background command with its child processes, from sample to
/// sample. One sample shows no work; the difference of two does.
#[derive(Debug, Default)]
struct CommandWork {
    /// The processes of the last sample by id and start time, with the processor time of each.
    seen: HashMap<(u32, u64), u64>,
    first_at: Option<u64>,
    /// The last try, also when it found no process.
    tried_at: Option<u64>,
    window_at: u64,
    window_used: u64,
    worked_at: Option<u64>,
}

/// Whether `used` milliseconds of processor time in `time` milliseconds count as work. A share, not
/// a sum: after a gap in the reads the window is as long as the gap.
fn is_work(used: u64, time: u64) -> bool {
    time > 0 && used.saturating_mul(100) >= time.saturating_mul(WORK_PERCENT)
}

impl CommandWork {
    /// Whether the time for the next sample came.
    fn due(&self, now: u64) -> bool {
        self.tried_at.is_none_or(|at| now.abs_diff(at) >= WORK_SAMPLE_MS)
    }

    /// Adds a sample: the growth of each known process and the whole time of each new one. The time
    /// of a process at the first sample has no known age and does not count. New processes alone
    /// are no work: a wait loop starts them too.
    fn add(&mut self, now: u64, processes: &[ProcessSample]) {
        self.tried_at = Some(now);
        if self.first_at.is_none() {
            if processes.is_empty() {
                return;
            }
            (self.first_at, self.window_at) = (Some(now), now);
        } else {
            self.window_used += processes
                .iter()
                .map(|process| process.used.saturating_sub(self.seen.get(&(process.pid, process.started)).copied().unwrap_or(0)))
                .sum::<u64>();
        }
        self.seen = processes.iter().map(|process| ((process.pid, process.started), process.used)).collect();
        let time = now.saturating_sub(self.window_at);
        if time >= WORK_WINDOW_MS {
            if is_work(self.window_used, time) {
                self.worked_at = Some(now);
            }
            (self.window_at, self.window_used) = (now, 0);
        }
    }

    /// Without any process found: idle, so a wait that nobody can measure still shows as stuck.
    fn sign(&self, now: u64) -> WorkSign {
        let Some(first_at) = self.first_at else { return WorkSign::Idle };
        if self.worked_at.is_some_and(|at| now.saturating_sub(at) < STUCK_LIMIT_MS) {
            return WorkSign::Works;
        }
        if now.saturating_sub(first_at) < WORK_FIRST_MS { WorkSign::Unknown } else { WorkSign::Idle }
    }
}

/// The living processes of a command: those of `seen` (id and start time, of the last sample or the
/// top process) and all below them. A process of `seen` that ended still leads to its children: Git
/// Bash can replace a process. A process whose parent ended before any sample belongs to the command
/// when its console host does (`console_host`).
fn command_processes(parents: &HashMap<u32, u32>, times: impl Fn(u32) -> Option<(u64, u64)>, host: impl Fn(u32) -> Option<u32>, seen: &[(u32, u64)]) -> Vec<ProcessSample> {
    let sample = |pid: u32| times(pid).map(|(started, used)| ProcessSample { pid, started, used });
    // Each process of the command with its start time; `found` holds the living ones.
    let mut known: HashMap<u32, u64> = HashMap::new();
    let mut found: HashMap<u32, ProcessSample> = HashMap::new();
    for &(pid, started) in seen {
        if !parents.contains_key(&pid) {
            known.insert(pid, started);
        } else if let Some(process) = sample(pid).filter(|process| process.started == started) {
            known.insert(pid, started);
            found.insert(pid, process);
        }
    }
    let orphans: Vec<(u32, u32)> = parents.iter().filter(|(_, parent)| !parents.contains_key(parent)).filter_map(|(&pid, _)| Some((pid, host(pid)?))).collect();
    loop {
        let below = parents.iter().filter(|(pid, _)| !found.contains_key(pid)).filter_map(|(&pid, parent)| {
            let started = known.get(parent)?;
            sample(pid).filter(|process| process.started >= *started)
        });
        let hosted = orphans.iter().filter(|(pid, host)| !found.contains_key(pid) && found.contains_key(host)).filter_map(|&(pid, _)| sample(pid));
        let more: Vec<ProcessSample> = below.chain(hosted).collect();
        if more.is_empty() {
            return found.into_values().collect();
        }
        for process in more {
            known.insert(process.pid, process.started);
            found.insert(process.pid, process);
        }
    }
}

/// The measured work of each open background command, by job id and task id as `STUCK_OUTPUTS`. Each
/// call of the worker list keeps only the commands that it saw.
static COMMAND_WORK: std::sync::OnceLock<Mutex<HashMap<(String, String), CommandWork>>> = std::sync::OnceLock::new();

/// Samples each open command of the job `job` with the session process `session`, and gives the sign
/// of each. `parents` keeps the process list for the other runs of the same call.
fn command_signs(job: &str, session: Option<u32>, fan: &[FanTask], now: u64, parents: &mut Option<HashMap<u32, u32>>) -> Vec<WorkSign> {
    use crate::core::info::{console_host, process_started_ms, process_times};
    let Some(session) = session.filter(|_| cfg!(windows)) else { return vec![WorkSign::Idle; fan.len()] };
    let mut kept = COMMAND_WORK.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    fan.iter()
        .map(|task| {
            let work = kept.entry((job.to_string(), task.id.clone())).or_default();
            if work.due(now) {
                let parents = parents.get_or_insert_with(parent_pids);
                let mut seen: Vec<(u32, u64)> = work.seen.keys().copied().collect();
                if seen.is_empty() {
                    seen.extend(command_process(parents, process_started_ms, session, task.started_at).and_then(|pid| Some((pid, process_started_ms(pid)?))));
                }
                work.add(now, &if seen.is_empty() { Vec::new() } else { command_processes(parents, process_times, console_host, &seen) });
            }
            work.sign(now)
        })
        .collect()
}

/// What a quiet wait shows: the index of the command to name and whether it works. `oldest` is the
/// command of `stuck_of`. A run with one working command is not hung: that command, the first of
/// them. Else None while a sign is unknown.
fn quiet_wait(fan: &[FanTask], signs: &[WorkSign], oldest: usize) -> Option<(usize, bool)> {
    let works = fan.iter().zip(signs).enumerate().filter(|(_, (_, sign))| **sign == WorkSign::Works).min_by_key(|(_, (task, _))| task.started_at);
    match works {
        Some((i, _)) => Some((i, true)),
        None if signs.contains(&WorkSign::Unknown) => None,
        None => Some((oldest, false)),
    }
}

/// The index of the open background command that a run waits on when the wait looks hung, else None
/// (ticket 1-2). Stuck: the transcript got no write for `limit` (`transcript_at`), each task started
/// at least `limit` ago, and no task has an output file written less than `limit` ago
/// (`output_at`). With more tasks: the one that started first.
fn stuck_of(fan: &[FanTask], transcript_at: Option<u64>, output_at: impl Fn(&FanTask) -> Option<u64>, now: u64, limit: u64) -> Option<usize> {
    let old = |at: u64| now.saturating_sub(at) >= limit;
    if fan.is_empty() || !transcript_at.is_some_and(old) || !fan.iter().all(|task| old(task.started_at)) {
        return None;
    }
    if fan.iter().any(|task| output_at(task).is_some_and(|at| !old(at))) {
        return None;
    }
    fan.iter().enumerate().min_by_key(|(_, task)| task.started_at).map(|(i, _)| i)
}

/// What the transcript says about each background task that the worker list looked up, by job id
/// and task id: the transcript of a run can be several MB, and it is read once per task. Each call
/// of the worker list keeps only the tasks that it looked up.
static STUCK_OUTPUTS: std::sync::OnceLock<Mutex<HashMap<(String, String), BackgroundCommand>>> = std::sync::OnceLock::new();

/// The modified time of a file in milliseconds since the Unix epoch.
fn modified_ms(path: &Path) -> Option<u64> {
    Some(fs::metadata(path).ok()?.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64)
}

/// The transcript `<project>/<session id>.jsonl` of a session, as `worker_error` finds it.
pub(super) fn transcript_path(projects: &[PathBuf], session_id: &str) -> Option<PathBuf> {
    // The id becomes a part of a path.
    if session_id.is_empty() || !session_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return None;
    }
    projects.iter().map(|project| project.join(format!("{session_id}.jsonl"))).find(|path| path.is_file())
}

/// What the transcript says about each task of `fan`, from `STUCK_OUTPUTS` or from one read of the
/// transcript. A task that the transcript does not name has the text of its label, which Claude
/// Code can have cut. `looked` gets the keys of `STUCK_OUTPUTS` that this call used.
fn background_commands(transcript: &Path, job: &str, fan: &[FanTask], looked: &mut Vec<(String, String)>) -> Vec<BackgroundCommand> {
    let mut kept = STUCK_OUTPUTS.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut text: Option<String> = None;
    fan.iter()
        .map(|task| {
            let key = (job.to_string(), task.id.clone());
            looked.push(key.clone());
            kept.entry(key)
                .or_insert_with(|| {
                    let text = text.get_or_insert_with(|| fs::read(transcript).map(|bytes| String::from_utf8_lossy(&bytes).into_owned()).unwrap_or_default());
                    background_output(text, &task.id).unwrap_or_else(|| {
                        let command = task.label.trim().to_string();
                        let key = if command.ends_with('…') { String::new() } else { command_key(&command) };
                        BackgroundCommand { description: None, command, output: None, key }
                    })
                })
                .clone()
        })
        .collect()
}

/// The background command that the job `job` of the session `session_id` waits on when the wait is
/// quiet for `STUCK_LIMIT_MS` (ticket 1-2), and whether that command still works by `signs`.
/// `looked` gets the keys of `STUCK_OUTPUTS` that this call used.
fn stuck_wait(projects: &[PathBuf], job: &str, session_id: &str, fan: &[FanTask], signs: &[WorkSign], now: u64, looked: &mut Vec<(String, String)>) -> Option<(StuckWait, bool)> {
    let transcript = transcript_path(projects, session_id)?;
    let transcript_at = modified_ms(&transcript);
    // The checks without the output files first: most runs end here, before any read of the transcript.
    stuck_of(fan, transcript_at, |_| None, now, STUCK_LIMIT_MS)?;
    let outputs = background_commands(&transcript, job, fan, looked);
    let output_at = |task: &FanTask| {
        let i = fan.iter().position(|other| other.id == task.id)?;
        modified_ms(Path::new(outputs[i].output.as_deref()?))
    };
    let oldest = stuck_of(fan, transcript_at, output_at, now, STUCK_LIMIT_MS)?;
    let (i, works) = quiet_wait(fan, signs, oldest)?;
    Some((wait_of(&fan[i], outputs[i].clone(), transcript_at?), works))
}

/// The wait on `task`, still without the time of its last run.
fn wait_of(task: &FanTask, command: BackgroundCommand, since: u64) -> StuckWait {
    let BackgroundCommand { description, command, output, key } = command;
    StuckWait { task: task.id.clone(), description, command, output, since, started: task.started_at, last: None, key }
}

/// The open command that runs longest, when it is `LONG_COMMAND_MS` old and the run does nothing
/// but wait (ticket the-task-card-shows-when-a-long-test-can): `status` of the session file is `shell`
/// after the end of the turn while a command runs (measured 2026-12-22, Claude Code 2.1.354).
/// `claude agents` says `busy` then too.
fn waits_on<'a>(fan: &'a [FanTask], now: u64, status: impl FnOnce() -> Option<String>) -> Option<&'a FanTask> {
    let oldest = fan.iter().min_by_key(|task| task.started_at)?;
    (now.saturating_sub(oldest.started_at) >= LONG_COMMAND_MS && status().as_deref() == Some("shell")).then_some(oldest)
}

/// The file with the command times of the project of each task that the worker list looked up, by
/// job id and task id: `Project::find` costs file calls. Pruned as `STUCK_OUTPUTS`.
static TIMES_FILES: std::sync::OnceLock<Mutex<HashMap<(String, String), Option<PathBuf>>>> = std::sync::OnceLock::new();

/// The file with the command times of the project of `cwd`.
fn times_file(cwd: &str) -> Option<PathBuf> {
    Some(crate::core::pipeline::Project::find(cwd).ok()?.work_dir().join(TIMES_FILE))
}

/// `times_file` for a task, kept for the next calls.
fn times_file_of(job: &str, task: &str, cwd: &str, looked: &mut Vec<(String, String)>) -> Option<PathBuf> {
    let key = (job.to_string(), task.to_string());
    looked.push(key.clone());
    let mut kept = TIMES_FILES.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    kept.entry(key).or_insert_with(|| times_file(cwd)).clone()
}

/// The ended commands whose time `record_commands` handled, by job id and task id.
static TIMED: std::sync::OnceLock<Mutex<std::collections::HashSet<(String, String)>>> = std::sync::OnceLock::new();

/// Writes the time of each newly ended long command of a run into the file of its project. Each
/// command is handled once: Claude Code keeps its entry in the job state. `timed` gets its key.
fn record_commands(projects: &[PathBuf], job: &str, session_id: &str, cwd: &str, ended: &[EndedTask], looked: &mut Vec<(String, String)>, timed: &mut Vec<(String, String)>) {
    for EndedTask { task, done_at, failed } in ended {
        let ms = done_at.saturating_sub(task.started_at);
        if ms < LONG_COMMAND_MS {
            continue;
        }
        let key = (job.to_string(), task.id.clone());
        timed.push(key.clone());
        if !TIMED.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(key) {
            continue;
        }
        let Some(path) = times_file_of(job, &task.id, cwd, looked) else { continue };
        if read_times(&path).iter().any(|time| time.task == task.id) {
            continue;
        }
        let Some(transcript) = transcript_path(projects, session_id) else { continue };
        let Some(command) = background_commands(&transcript, job, std::slice::from_ref(task), looked).pop().filter(|command| !command.key.is_empty()) else { continue };
        // A time that cannot be written is lost: the next run of the command gives a new one.
        let _ = record_time(&path, CommandTime { task: task.id.clone(), key: command.key, ms, end: *done_at, failed: *failed, stopped: false });
    }
}

/// The time of the last run of the command of `wait`.
fn last_run(job: &str, wait: &StuckWait, cwd: &str, looked: &mut Vec<(String, String)>) -> Option<u64> {
    last_time(&read_times(&times_file_of(job, &wait.task, cwd, looked)?), &wait.key)
}

/// Why a job stopped, from the text of its `state.json`: its `needs` field, trimmed and at most 200
/// characters (ticket a-work-run-that-ended-without-a-report). None when the text is no JSON or the
/// field is missing, no text or empty (Claude Code 2.1.321, job ea33c60b).
pub(super) fn job_needs(text: &str) -> Option<String> {
    let state: Value = serde_json::from_str(text).ok()?;
    let needs = state.get("needs")?.as_str()?.trim();
    if needs.is_empty() {
        return None;
    }
    Some(needs.chars().take(200).collect())
}

/// The time at which the daemon found a job dead while it worked, from the text of its
/// `state.json`: its `reapedMidWorkAt` field, trimmed (ticket a-failed-plan-run-or-work-run-gives-a).
/// None when the text is no JSON or the field is missing, no text or empty.
pub(super) fn job_reaped(text: &str) -> Option<String> {
    let state: Value = serde_json::from_str(text).ok()?;
    let at = state.get("reapedMidWorkAt")?.as_str()?.trim();
    if at.is_empty() {
        return None;
    }
    Some(at.to_string())
}

/// The path `<home>/.claude/jobs/<id>/state.json`.
fn job_file(claude: &Path, id: &str) -> Option<PathBuf> {
    // The id becomes a part of a path.
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return None;
    }
    Some(claude.join("jobs").join(id).join("state.json"))
}

/// The text of `job_file`.
fn job_state(claude: &Path, id: &str) -> Option<String> {
    fs::read_to_string(job_file(claude, id)?).ok()
}

/// The time from the last change of `job_file` to `now`. None when the change time is unknown.
fn job_age(claude: &Path, id: &str, now: SystemTime) -> Option<Duration> {
    let changed = fs::metadata(job_file(claude, id)?).ok()?.modified().ok()?;
    Some(now.duration_since(changed).unwrap_or_default())
}

/// `job_finished` of `<home>/.claude/jobs/<id>/state.json`.
pub(super) fn worker_finished(claude: &Path, id: &str, now: SystemTime) -> Option<bool> {
    job_finished(&job_state(claude, id)?, job_age(claude, id, now))
}

/// Whether an entry of the worker list is a work run whose turn ended while its own background work is
/// in flight: the rule of `keep_in_flight`, for the checks of the pipeline that read the list themselves
/// (ticket a-run-that-waits-for-its-own-background). An entry that is no `Worker` gives false.
pub(crate) fn command_in_flight(session: &Value, claude: &Path) -> bool {
    serde_json::from_value::<Worker>(session.clone())
        .is_ok_and(|worker| worker.can_park() && worker_finished(claude, &worker.id, SystemTime::now()) == Some(false))
}

/// The error of a transcript, from the text of its end: the text of its last `user` or `assistant`
/// line when that line is a message of the model that Claude Code wrote as an API error
/// (`isApiErrorMessage`), trimmed and at most 200 characters (ticket a-run-that-stopped-at-a-login-or-limit).
/// Other lines (`system`, `last-prompt`, `cost-state`) and a half line at the start are skipped. A
/// resumed copy has the old error near its start and its own lines after it: no error then.
#[cfg(test)]
fn transcript_error(text: &str) -> Option<String> {
    api_error(&last_message(text)?)
}

/// The kind of the error of a transcript: the `error` field of the line that `transcript_error`
/// reads, for example `rate_limit` or `authentication_failed` (ticket
/// if-claude-hourly-or-weekly-limits-are). None without an error or without the field.
#[cfg(test)]
fn transcript_error_kind(text: &str) -> Option<String> {
    error_kind(&last_message(text)?)
}

/// The last `user` or `assistant` line of a transcript part, as JSON.
fn last_message(text: &str) -> Option<Value> {
    text.lines().rev().find_map(|line| {
        let entry: Value = serde_json::from_str(line.trim()).ok()?;
        matches!(entry.get("type")?.as_str()?, "user" | "assistant").then_some(entry)
    })
}

/// The `error` field of a line that `api_error` takes as an error.
fn error_kind(last: &Value) -> Option<String> {
    api_error(last)?;
    last.get("error")?.as_str().map(str::to_string)
}

/// The text of a message line that Claude Code wrote as an API error, as `transcript_error` gives it.
fn api_error(last: &Value) -> Option<String> {
    if last.get("type").and_then(Value::as_str) != Some("assistant") || last.get("isApiErrorMessage").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let content = last.get("message")?.get("content")?.as_array()?;
    let error = content.iter().find_map(|part| part.get("text")?.as_str())?.trim();
    if error.is_empty() {
        return None;
    }
    Some(error.chars().take(200).collect())
}

/// `transcript_error` and `transcript_error_kind` of the last `PART_BYTES` of `<project>/<session>.jsonl`.
pub(super) fn worker_error(projects: &[PathBuf], session_id: &str) -> Option<(String, Option<String>)> {
    // The id becomes a part of a path.
    if session_id.is_empty() || !session_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return None;
    }
    let path = projects.iter().map(|project| project.join(format!("{session_id}.jsonl"))).find(|path| path.is_file())?;
    let mut file = fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    let len = size.min(PART_BYTES);
    let last = last_message(&read_part(&mut file, size - len, len)?)?;
    Some((api_error(&last)?, error_kind(&last)))
}

/// The text of a terminal screen without its control codes: a cursor position (CSI `H` or `f`) starts
/// a new line, a cursor forward (CSI `C`) gives its spaces, every other CSI and OSC code and `\r` go.
pub(super) fn screen_text(screen: &str) -> String {
    let mut out = String::with_capacity(screen.len());
    let mut chars = screen.chars();
    while let Some(c) = chars.next() {
        match c {
            '\x1b' => match chars.next() {
                Some('[') => {
                    let mut params = String::new();
                    let mut last = None;
                    for c in chars.by_ref() {
                        if ('\x40'..='\x7e').contains(&c) {
                            last = Some(c);
                            break;
                        }
                        params.push(c);
                    }
                    match last {
                        Some('H' | 'f') => out.push('\n'),
                        Some('C') => out.extend(std::iter::repeat_n(' ', params.parse::<usize>().unwrap_or(1).min(1000))),
                        _ => {}
                    }
                }
                Some(']') => {
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            },
            '\n' | '\t' => out.push(c),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

/// The rows of a screen text. Claude Code writes a row of the full width without a line end, and
/// the terminal wraps it; the longest run of `─` (the top rule of a box) gives that width. Each
/// longer line becomes rows of that width (job 76547e4f: 200 columns).
fn screen_rows(text: &str) -> Vec<String> {
    let width = text.split(|c| c != '─').map(|run| run.chars().count()).max().unwrap_or(0);
    let mut rows = Vec::new();
    for line in text.split('\n') {
        let chars: Vec<char> = line.chars().collect();
        if width < 20 || chars.len() <= width {
            rows.push(line.to_string());
        } else {
            rows.extend(chars.chunks(width).map(|chunk| chunk.iter().collect::<String>()));
        }
    }
    rows
}

/// A row that is only a rule of the character `rule`, at least 10 long.
fn is_rule(row: &str, rule: char) -> bool {
    let row = row.trim();
    row.chars().count() >= 10 && row.chars().all(|c| c == rule)
}

/// The seconds of "will automatically block this request in M:SS" in a row (the words of the
/// prompt that the ticket quotes from `claude logs`).
fn countdown(row: &str) -> Option<u32> {
    let rest = row.split("automatically block this request in ").nth(1)?;
    let time: String = rest.chars().take_while(|c| c.is_ascii_digit() || *c == ':').collect();
    let (minutes, seconds) = time.split_once(':')?;
    Some(minutes.parse::<u32>().ok()? * 60 + seconds.parse::<u32>().ok()?)
}

/// Lines without their common indent and without empty lines at the start and the end.
fn block(lines: &[&str]) -> String {
    let indent = lines.iter().filter(|line| !line.trim().is_empty()).map(|line| line.len() - line.trim_start_matches(' ').len()).min().unwrap_or(0);
    let lines: Vec<&str> = lines.iter().map(|line| line.get(indent..).unwrap_or("").trim_end()).collect();
    lines.join("\n").trim_matches('\n').to_string()
}

/// The last permission prompt on the screen of a session, from the output of `claude logs <id>`
/// (Claude Code 2.1.319, job 76547e4f). The box starts at a rule of `─` over the full width; its
/// first row is the title ("Bash command"), a row "Tip: …" can follow; dashed rules (`╌`) frame
/// the command; the row "Do you want to …" ends the box, and the options and "Esc to cancel"
/// follow. None when the screen has no such box.
pub(super) fn permission_prompt(screen: &str) -> Option<WorkerPrompt> {
    let rows = screen_rows(&screen_text(screen));
    let question = rows.iter().rposition(|row| row.trim_start().starts_with("Do you want to"))?;
    let top = rows[..question].iter().rposition(|row| is_rule(row, '─'))?;
    let title_at = (top + 1..question).find(|&at| !rows[at].trim().is_empty())?;
    let tool = rows[title_at].trim().split("   ").next().unwrap_or("").trim().to_string();
    // The countdown can stand in the box or under the options, up to "Esc to cancel".
    let end = (question..rows.len()).find(|&at| rows[at].trim_start().starts_with("Esc to cancel")).unwrap_or((question + 12).min(rows.len() - 1));
    let seconds_left = rows[top..=end].iter().find_map(|row| countdown(row));
    let (mut framed, mut other) = (Vec::new(), Vec::new());
    let (mut inside, mut rules) = (false, 0);
    for row in &rows[title_at + 1..question] {
        if is_rule(row, '╌') {
            inside = !inside;
            rules += 1;
        } else if inside {
            framed.push(row.as_str());
        } else if !row.trim().is_empty() && !row.trim_start().starts_with("Tip:") && countdown(row).is_none() {
            other.push(row.as_str());
        }
    }
    let (command, reason) = if rules >= 2 { (block(&framed), Some(block(&other))) } else { (block(&other), None) };
    let reason = reason.filter(|reason| !reason.is_empty()).map(|reason| reason.chars().take(500).collect());
    Some(WorkerPrompt { tool, command: command.chars().take(2000).collect(), reason, seconds_left })
}

/// The bytes of the end of `claude logs <id>` that `worker_prompt` reads: the prompt is on the last
/// screen, and the output repeats the screen many times (job 76547e4f: 327 KB, 3 KB per screen).
const LOGS_TAIL_BYTES: usize = 64 * 1024;

/// The permission prompt of a background session, from `claude logs <id>`.
fn worker_prompt(id: &str) -> Option<WorkerPrompt> {
    check_session_id(id).ok()?;
    let output = cli::logs(id).ok()?;
    if !output.status.success() {
        return None;
    }
    let tail = &output.stdout[output.stdout.len().saturating_sub(LOGS_TAIL_BYTES)..];
    permission_prompt(&String::from_utf8_lossy(tail))
}

/// The ticket of a run of the pipeline and whether it is the plan run, from the name that
/// worker.ps1 gives it. None for a bare ticket id of the older script and for any other name.
fn run_of(name: &str) -> Option<(&str, bool)> {
    let (ticket, plan) = match name.strip_suffix(" [plan]") {
        Some(ticket) => (ticket, true),
        None => (name.strip_suffix(" [work]")?, false),
    };
    crate::core::pipeline::check_ticket(ticket).ok()?;
    Some((ticket, plan))
}

/// A result file is from a run when it changed at or after the start of the run and before the
/// start of the next job with the same name in the same folder: a later reply job must not make an
/// older job look finished. Approve writes the decisions into the plan after the plan run; that is
/// before the next plan job, so it still counts. Milliseconds since the Unix epoch.
fn from_run(modified: Option<u64>, start: u64, next_start: Option<u64>) -> bool {
    modified.is_some_and(|modified| modified >= start && next_start.is_none_or(|next| modified < next))
}

/// A result file is from a later job of the same name when it changed at or after the start of
/// that job: an older idle run is then superseded (ticket a-finished-work-run-that-claude-code).
fn from_later_run(modified: Option<u64>, next_start: Option<u64>) -> bool {
    modified.zip(next_start).is_some_and(|(modified, next)| modified >= next)
}

/// The `result` of a worker: `modified` gives the time of the result file of a ticket's run
/// (true for the plan run), or None without that file.
fn run_result(
    state: Option<&str>,
    name: Option<&str>,
    started_at: Option<u64>,
    next_start: Option<u64>,
    modified: impl FnOnce(&str, bool) -> Option<u64>,
) -> Option<bool> {
    if state != Some("done") {
        return None;
    }
    let ((ticket, plan), start) = (run_of(name?)?, started_at?);
    Some(from_run(modified(ticket, plan), start, next_start))
}

/// The background sessions of Claude Code on this computer, also the ones that ended.
///
/// The check of ticket the-worker-list-and-the-chat-list-learn did not show that each worker
/// change gives a signal, so each call starts `claude agents`. The watch counts and logs whether a
/// mark of `jobs` or `sessions` came since the call before: reason `none` is a call that a kept
/// output could have answered.
pub fn worker_list(core: &Core) -> Result<Vec<Worker>, String> {
    let started = std::time::Instant::now();
    let claude_dir = core.home_dir().ok().map(|home| home.join(".claude"));
    let marked = claude_dir.as_deref().map(|claude| {
        crate::core::watch::claude_start(claude);
        crate::core::watch::take_workers(claude)
    });
    let output = cli::agents().map_err(err)?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    let sessions: Vec<Value> = serde_json::from_slice(&output.stdout).map_err(err)?;
    let claude: Option<PathBuf> = core.home_dir().ok().map(|home| home.join(".claude"));
    let mut ended = ENDED_WORKERS.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut reports = REPORT_STATES.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let workers = workers_of(sessions, claude.as_deref(), &mut ended, &mut reports, SystemTime::now());
    if let (Some(claude), Some(marked)) = (claude_dir.as_deref(), marked) {
        crate::core::watch::note_claude(claude, |counts| {
            counts.worker_takes += 1;
            counts.worker_unmarked += u64::from(!marked);
        });
        crate::core::watch::log_claude(claude, "worker_list", "read", if marked { "mark" } else { "none" }, started.elapsed());
    }
    Ok(workers)
}

/// Marks the start of a part of the worker list for the measuring test `load_of_the_worker_list`
/// (ticket the-worker-list-does-no-work-for-ended): the test counts the operations of each part.
/// No code outside the tests.
macro_rules! worker_part {
    ($name:expr) => {
        #[cfg(test)]
        worker_tests::part_mark($name);
    };
}

/// The project of a folder, once per folder and call. `Project::find` reads the files of git.
fn project_of<'a>(found: &'a mut HashMap<String, Option<crate::core::pipeline::Project>>, cwd: &str) -> Option<&'a crate::core::pipeline::Project> {
    worker_part!("project find");
    let project = found.entry(cwd.to_string()).or_insert_with(|| crate::core::pipeline::Project::find(cwd).ok()).as_ref();
    worker_part!("rest");
    project
}

/// The stamp of the file `name` of the folder `dir`, from one folder list per folder and call.
fn listed_stamp(listed: &mut HashMap<PathBuf, HashMap<String, FileStamp>>, dir: PathBuf, name: &str) -> Option<FileStamp> {
    worker_part!("plan and report lists");
    let stamp = listed.entry(dir).or_insert_with_key(|dir| listed_files(dir)).get(name).copied();
    worker_part!("rest");
    stamp
}

/// The workers of the parsed list of `claude agents --json --all` at the time `now`: the three loops
/// of `worker_list`, with the kept facts of the ended workers and the kept report states.
pub(super) fn workers_of(sessions: Vec<Value>, claude: Option<&Path>, ended: &mut EndedWorkers, reports: &mut ReportStates, now: SystemTime) -> Vec<Worker> {
    // The list has the interactive sessions too. They have no `id`, and are not workers. The text
    // of each entry is a part of the key of the kept facts of an ended worker.
    let (mut workers, entries): (Vec<Worker>, Vec<String>) = sessions
        .into_iter()
        .filter(|session| session.get("kind").is_some_and(|kind| kind != "interactive"))
        .filter_map(|session| {
            let entry = session.to_string();
            Some((serde_json::from_value(session).ok()?, entry))
        })
        .unzip();
    worker_part!("chat folder list");
    // The chat folders come from the transcript index (ticket the-worker-list-and-the-chat-list-learn).
    let projects: Vec<PathBuf> = claude.map(|claude| crate::core::flow::chat_folders(&claude.join("projects"))).unwrap_or_default();
    worker_part!("session folders");
    let folders = claude.map(|claude| crate::core::flow::session_folders(&claude.join("projects"))).unwrap_or_default();
    worker_part!("rest");
    // While no window asks, a worker can run and end unseen: after a pause every record is read again.
    if ended.1.last_call.is_some_and(|last| now.duration_since(last).is_ok_and(|gap| gap > ENDED_PAUSE)) {
        ended.0.clear();
    }
    ended.1.last_call = Some(now);
    for worker in &mut workers {
        if worker.can_park() {
            worker_part!("job state");
            worker.keep_in_flight(claude.and_then(|claude| worker_finished(claude, &worker.id, now)));
            worker_part!("rest");
        }
        worker.settle();
        // Only a session at a permission prompt runs `claude logs`.
        if worker.state.as_deref() == Some("blocked") && worker.status.as_deref() == Some("waiting") {
            worker_part!("prompt");
            worker.prompt = worker_prompt(&worker.id);
            worker_part!("rest");
        }
    }
    // A worker that runs has no end yet: the window counts from its start until now.
    let live: Vec<bool> = workers.iter().map(|worker| matches!(worker.state.as_deref(), Some("working" | "blocked"))).collect();
    // The start of the next job with the same name in the same folder, for each worker with a folder.
    let next_starts: Vec<Option<u64>> = workers
        .iter()
        .map(|worker| {
            let (cwd, start) = (worker.cwd.as_deref()?, worker.started_at?);
            workers
                .iter()
                .filter(|other| other.name == worker.name && other.cwd.as_deref() == Some(cwd))
                .filter_map(|other| other.started_at.filter(|other| *other > start))
                .min()
        })
        .collect();
    let why = quiet_rule(&workers, &entries, &next_starts, &live, ended, now);
    #[cfg(test)]
    worker_tests::note_reasons(workers.iter().map(|worker| worker.id.clone()).zip(why.iter().copied()).collect());
    let quiet: Vec<bool> = why.iter().map(|why| *why == "quiet").collect();
    // For each worker that does not run and is read again: whether this call saw a change, and its
    // last change and watched files before this call.
    let prior: Vec<Option<(bool, Option<SystemTime>, Option<Vec<Watched>>)>> = workers
        .iter()
        .enumerate()
        .map(|(i, worker)| {
            if live[i] || quiet[i] {
                return None;
            }
            let known = ended.0.get(&worker.id);
            let seen = matches!(why[i], "changed" | "round") || (known.is_none() && ended.1.was_live.contains(&worker.id));
            Some((seen, known.and_then(|known| known.changed), known.map(|known| known.watched.clone())))
        })
        .collect();
    // Whether the late crash rule asked for the report of a worker.
    let mut late_check = vec![false; workers.len()];
    for (i, (worker, entry)) in workers.iter_mut().zip(&entries).enumerate() {
        if quiet[i] {
            ended.0[&worker.id].apply(worker);
            continue;
        }
        if !live[i] {
            let state = worker.state.clone();
            let (end, agents) = ended.facts(claude, &folders, worker, entry);
            let last_state = end.as_ref().and_then(|(_, state)| state.clone());
            worker.ended_at = end.map(|(at, _)| at);
            // The report check runs git; only a failed worker whose last step is blocked needs it.
            if worker.state.as_deref() == Some("failed") && last_state.as_deref() == Some("blocked") {
                worker_part!("report check of a late crash");
                let has_report = crate::core::pipeline::Project::has_report(worker.cwd.as_deref(), worker.name.as_deref());
                worker_part!("rest");
                worker.settle_late_crash(last_state.as_deref(), has_report);
                late_check[i] = true;
            }
            if let Some(known) = ended.0.get_mut(&worker.id) {
                known.late_done = worker.state != state;
            }
            // A worker that ended has no active agent.
            (worker.agents, worker.agents_active) = (agents, 0);
            continue;
        }
        // A worker that runs loses its record: when it ends again with the same entry text, it is
        // read again.
        ended.0.remove(&worker.id);
        ended.1.was_live.insert(worker.id.clone());
        let Some(session_id) = &worker.session_id else { continue };
        worker_part!("agents of a live worker");
        (worker.agents, worker.agents_active) = count_agents(&folders, session_id);
        worker_part!("rest");
        // A worker that ended has no active agent.
        if worker.state.as_deref() != Some("working") {
            worker.agents_active = 0;
        }
    }
    ended.keep_only(workers.iter().map(|worker| worker.id.as_str()).collect());
    // The result of each done run. `Project::find` runs git: once per folder.
    let mut found: HashMap<String, Option<crate::core::pipeline::Project>> = HashMap::new();
    // The plans and the reports of each project: one folder list per folder and call, not one file
    // call per worker. A plan can change after its run, so nothing of it is kept between calls.
    let mut listed: HashMap<PathBuf, HashMap<String, FileStamp>> = HashMap::new();
    // The stuck check (ticket 1-2): the time of this call and the kept commands that it looked up.
    let now_ms = now.duration_since(UNIX_EPOCH).map_or(0, |since| since.as_millis() as u64);
    let mut stuck_looked: Vec<(String, String)> = Vec::new();
    // The open commands that this call saw, and the process list, read once and only for them.
    let mut commands_seen: Vec<(String, String)> = Vec::new();
    let mut parents: Option<HashMap<u32, u32>> = None;
    // The ended long commands that this call saw.
    let mut timed: Vec<(String, String)> = Vec::new();
    for (i, worker) in workers.iter_mut().enumerate() {
        // A quiet worker has its facts from its record.
        if quiet[i] {
            continue;
        }
        let Some(cwd) = worker.cwd.clone() else { continue };
        let next_start = next_starts[i];
        let mut modified = |ticket: &str, plan: bool| {
            let project = project_of(&mut found, &cwd)?;
            let dir = if plan { project.plans() } else { project.reports.clone() };
            let (time, _) = listed_stamp(&mut listed, dir, &format!("{ticket}.md"))?;
            Some(time.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64)
        };
        // A run that is idle but still `working` ended when it wrote its result in this run. A parked
        // run ends only by the result of a later job.
        if worker.state.as_deref() == Some("working") && (worker.status.as_deref() == Some("idle") || worker.parked) {
            let run = worker.name.as_deref().and_then(run_of).zip(worker.started_at);
            let written = run.is_some_and(|((ticket, plan), start)| from_run(modified(ticket, plan), start, next_start));
            let later = run.is_some_and(|((ticket, plan), _)| from_later_run(modified(ticket, plan), next_start));
            worker.settle_turn_end(written, later);
            worker.superseded = !written && later && worker.state.as_deref() == Some("done");
            // The first loop reads the end only for a worker that does not run.
            if worker.state.as_deref() == Some("done") {
                worker_part!("timeline read");
                worker.ended_at = claude.and_then(|claude| worker_end(claude, &worker.id)).map(|(at, _)| at);
                worker_part!("rest");
                worker.agents_active = 0;
            }
        }
        // A run of the pipeline that is still `working` and idle has no turn, unless its job still
        // has background work in flight.
        // A run that waits on a background command can hang there (ticket 1-2). Claude Code lists
        // such a session as `busy` (job b5119916: its session file says `shell`), so the check runs
        // for each status but a prompt.
        if worker.state.as_deref() == Some("working") && worker.status.as_deref() != Some("waiting") && worker.name.as_deref().and_then(run_of).is_some() {
            worker_part!("job state");
            let text = claude.and_then(|claude| job_state(claude, &worker.id));
            worker_part!("rest");
            // A parked run waits for its command: it is never idle.
            if worker.status.as_deref() == Some("idle") && !worker.parked {
                worker.settle_idle(text.as_deref().and_then(|text| job_finished(text, claude.and_then(|claude| job_age(claude, &worker.id, now)))));
            }
            if let (Some(text), Some(session_id)) = (text.as_deref(), worker.session_id.as_deref()) {
                worker_part!("stuck check");
                record_commands(&projects, &worker.id, session_id, &cwd, &job_ended(text), &mut stuck_looked, &mut timed);
                worker_part!("rest");
            }
            let fan = text.as_deref().map(job_fan).unwrap_or_default();
            if let (false, false, Some(session_id)) = (worker.idle, fan.is_empty(), worker.session_id.as_deref()) {
                worker_part!("stuck check");
                // Each read samples the commands: their work must be known when minute 30 comes.
                commands_seen.extend(fan.iter().map(|task| (worker.id.clone(), task.id.clone())));
                let signs = command_signs(&worker.id, worker.pid, &fan, now_ms, &mut parents);
                match stuck_wait(&projects, &worker.id, session_id, &fan, &signs, now_ms, &mut stuck_looked) {
                    Some((wait, true)) => worker.quiet = Some(wait),
                    Some((wait, false)) => worker.stuck = Some(wait),
                    None => {
                        // The turn of a parked run has ended, as the status `shell` says.
                        let status = || if worker.parked { Some("shell".to_string()) } else { session_status(claude?, worker.pid?) };
                        if let (Some(task), Some(transcript)) = (waits_on(&fan, now_ms, status), transcript_path(&projects, session_id)) {
                            let command = background_commands(&transcript, &worker.id, std::slice::from_ref(task), &mut stuck_looked).pop();
                            worker.waits = command.zip(modified_ms(&transcript)).map(|(command, since)| wait_of(task, command, since));
                        }
                    }
                }
                for wait in [&mut worker.stuck, &mut worker.quiet, &mut worker.waits].into_iter().flatten() {
                    wait.last = last_run(&worker.id, wait, &cwd, &mut stuck_looked);
                }
                worker_part!("rest");
            }
        }
        worker.result = run_result(worker.state.as_deref(), worker.name.as_deref(), worker.started_at, next_start, &mut modified);
        if worker.result == Some(false) {
            // One read of the state file gives both facts.
            worker_part!("job state");
            let text = claude.and_then(|claude| job_state(claude, &worker.id));
            worker_part!("rest");
            worker.finished = text.as_deref().and_then(|text| job_finished(text, claude.and_then(|claude| job_age(claude, &worker.id, now))));
            if worker.finished == Some(true) {
                worker.reason = text.as_deref().and_then(job_needs);
            }
        }
        // The newest run of its name that ended without its result may have stopped at an error of
        // Claude Code. Only that one reads its transcript: the list has hundreds of old sessions.
        // A failed run counts as a stopped one (ticket a-failed-plan-run-or-work-run-gives-a).
        let without_result = match worker.state.as_deref() {
            Some("done") => worker.result == Some(false),
            Some("stopped") | Some("failed") => worker.name.as_deref().and_then(run_of).zip(worker.started_at).is_some_and(|((ticket, plan), start)| !from_run(modified(ticket, plan), start, next_start)),
            _ => false,
        };
        // A run that is idle with no turn may have stopped at an error too, for example a usage limit
        // (ticket if-claude-hourly-or-weekly-limits-are).
        let idle = worker.idle && worker.state.as_deref() == Some("working");
        if (without_result || idle) && next_start.is_none() {
            worker_part!("transcript error");
            let (error, kind) = worker.session_id.as_deref().and_then(|id| worker_error(&projects, id)).unzip();
            worker_part!("rest");
            worker.error = error;
            worker.error_kind = kind.flatten();
            // A failed job that the daemon found dead has no error; its state file says when it died.
            if worker.state.as_deref() == Some("failed") {
                worker_part!("job state");
                worker.reaped_at = claude.and_then(|claude| job_state(claude, &worker.id)).as_deref().and_then(job_reaped);
                worker_part!("rest");
            }
        }
    }
    if let Some(kept) = STUCK_OUTPUTS.get() {
        kept.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).retain(|key, _| stuck_looked.contains(key));
    }
    if let Some(kept) = COMMAND_WORK.get() {
        kept.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).retain(|key, _| commands_seen.contains(key));
    }
    if let Some(kept) = TIMES_FILES.get() {
        kept.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).retain(|key, _| stuck_looked.contains(key));
    }
    if let Some(kept) = TIMED.get() {
        kept.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).retain(|key| timed.contains(key));
    }
    // The state of the report of each done work run with its result, from the same project cache.
    // A report is read again only when its time or its length, or that of its facts file, changed in
    // the folder list.
    let mut asked = std::collections::HashSet::new();
    for (i, worker) in workers.iter_mut().enumerate() {
        if quiet[i] {
            continue;
        }
        let (Some(true), Some(cwd)) = (worker.result, worker.cwd.as_deref()) else { continue };
        let Some((ticket, false)) = worker.name.as_deref().and_then(run_of) else { continue };
        let Some(reports_dir) = project_of(&mut found, cwd).map(|project| project.reports.clone()) else { continue };
        let name = format!("{ticket}.md");
        let stamp = listed_stamp(&mut listed, reports_dir.clone(), &name);
        let facts = listed_stamp(&mut listed, reports_dir.clone(), &format!("{ticket}.facts"));
        let path = reports_dir.join(name);
        worker_part!("report state");
        worker.report_state = reports.state(&path, stamp, facts);
        worker_part!("rest");
        asked.insert(path);
    }
    reports.0.retain(|path, _| asked.contains(path));
    // The record of each worker that does not run and was read in this call.
    worker_part!("record");
    for (i, worker) in workers.iter().enumerate() {
        let Some((seen, before_changed, before_watched)) = prior[i].clone() else { continue };
        ended.1.was_live.remove(&worker.id);
        let mut watched: Vec<Watched> = Vec::new();
        if let (Some(claude), Ok(())) = (claude, check_session_id(&worker.id)) {
            let timeline = ended.0.get(&worker.id).and_then(|known| known.timeline);
            watched.push((claude.join("jobs").join(&worker.id).join("timeline.jsonl"), timeline));
        }
        if let Some(cwd) = worker.cwd.as_deref() {
            let name = worker.name.as_deref().unwrap_or_default();
            // The plan or the report of the run, and the report that the late crash rule asked for.
            let mut files: Vec<(String, bool)> = Vec::new();
            if let Some((ticket, plan)) = run_of(name) {
                files.push((ticket.to_string(), plan));
            }
            if late_check[i] {
                let ticket = name.strip_suffix(" [plan]").or_else(|| name.strip_suffix(" [work]")).unwrap_or(name);
                if crate::core::pipeline::check_ticket(ticket).is_ok() {
                    files.push((ticket.to_string(), false));
                }
            }
            if !files.is_empty() {
                if let Some(project) = project_of(&mut found, cwd) {
                    for (ticket, plan) in files {
                        let path = if plan { project.plans() } else { project.reports.clone() }.join(format!("{ticket}.md"));
                        if !watched.iter().any(|(known, _)| *known == path) {
                            let stamp = file_stamp(&path);
                            watched.push((path, stamp));
                        }
                    }
                }
            }
        }
        let Some(known) = ended.0.get_mut(&worker.id) else { continue };
        let young = known.timeline.is_some_and(|(time, _)| within(now, time, ENDED_FRESH));
        let changed = match &before_watched {
            Some(before) => seen || *before != watched,
            None => seen || young,
        };
        known.changed = if changed { Some(now) } else { before_changed };
        known.watched = watched;
        known.checked = Some(now);
        known.next_start = next_starts[i];
        known.result = worker.result;
        known.finished = worker.finished;
        known.reason = worker.reason.clone();
        known.error = worker.error.clone();
        known.error_kind = worker.error_kind.clone();
        known.reaped_at = worker.reaped_at.clone();
        known.report_state = worker.report_state.clone();
    }
    worker_part!("rest");
    workers
}

/// A worker that ended stays fresh for this time after the last change that this process saw and
/// after the change time of its timeline: it is read again at each call.
const ENDED_FRESH: Duration = Duration::from_secs(120);

/// A done run without its result whose job still has work in flight is read again at each call
/// while its timeline is younger than this: it can become lost with no timeline line.
const ENDED_PENDING: Duration = Duration::from_secs(24 * 60 * 60);

/// After a gap of more than this between two calls, every record is read again.
const ENDED_PAUSE: Duration = Duration::from_secs(60);

/// The quiet workers whose watched files each call asks: the oldest checks first. With about 1,750
/// ended workers and a call each 5 s, each worker is checked about every 30 minutes (decision 1 of
/// ticket the-worker-list-does-no-work-for-ended).
const SLOW_ROUND: usize = 6;

/// Whether `time` is less than `span` before `now`. A time after `now` counts as within.
fn within(now: SystemTime, time: SystemTime, span: Duration) -> bool {
    now.duration_since(time).map_or(true, |age| age < span)
}

/// The change time and the length of a file, from the file. None without the file.
fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = fs::metadata(path).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

/// Why each worker is read or not at this call: `quiet` for a worker that takes every fact from its
/// record and asks no file. Else `live` (it runs), `new` (no record), `changed` (its entry or the
/// start of the next job of its name changed), `fresh` (a change a short time ago), `pending`
/// (background work in flight), `round` (the slow round saw a changed file) or `later` (a later job of
/// its name and folder is not quiet). The slow round asks the watched files of the oldest checks.
fn quiet_rule(workers: &[Worker], entries: &[String], next_starts: &[Option<u64>], live: &[bool], ended: &mut EndedWorkers, now: SystemTime) -> Vec<&'static str> {
    let mut why: Vec<&'static str> = workers
        .iter()
        .enumerate()
        .map(|(i, worker)| {
            if live[i] {
                return "live";
            }
            match ended.0.get(&worker.id) {
                None => "new",
                Some(known) if known.entry != entries[i] || known.next_start != next_starts[i] => "changed",
                Some(known) if known.fresh(now) => "fresh",
                Some(known) if known.pending(now) => "pending",
                Some(_) => "quiet",
            }
        })
        .collect();
    worker_part!("slow round");
    let mut round: Vec<(Option<SystemTime>, &str, usize)> =
        workers.iter().enumerate().filter(|(i, _)| why[*i] == "quiet").map(|(i, worker)| (ended.0[&worker.id].checked, worker.id.as_str(), i)).collect();
    round.sort_unstable();
    for (_, id, i) in round.into_iter().take(SLOW_ROUND) {
        let Some(known) = ended.0.get_mut(id) else { continue };
        if known.watched.iter().any(|(path, stamp)| file_stamp(path) != *stamp) {
            why[i] = "round";
        } else {
            known.checked = Some(now);
        }
    }
    worker_part!("rest");
    // A job stays fresh while a later job of its name and folder is not quiet.
    let mut newest: HashMap<(Option<&str>, &str), u64> = HashMap::new();
    for (i, worker) in workers.iter().enumerate() {
        let (Some(cwd), Some(start)) = (worker.cwd.as_deref(), worker.started_at) else { continue };
        if why[i] != "quiet" {
            let known = newest.entry((worker.name.as_deref(), cwd)).or_insert(start);
            *known = (*known).max(start);
        }
    }
    for (i, worker) in workers.iter().enumerate() {
        let (Some(cwd), Some(start)) = (worker.cwd.as_deref(), worker.started_at) else { continue };
        if why[i] == "quiet" && newest.get(&(worker.name.as_deref(), cwd)).is_some_and(|newest| *newest > start) {
            why[i] = "later";
        }
    }
    why
}

/// The change time and the length of a file.
type FileStamp = (SystemTime, u64);

/// The change time and the length of each `.md` and `.facts` file of a folder, from the folder list: on Windows
/// the list gives both with no call per file (ticket remove-the-cause-of-the-bursts-that-the,
/// keys-check.txt: the list and the file agree for each closed file). Empty without the folder.
fn listed_files(dir: &Path) -> HashMap<String, FileStamp> {
    let mut files = HashMap::new();
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(name) = entry.file_name().into_string() else { continue };
        if !name.ends_with(".md") && !name.ends_with(".facts") {
            continue;
        }
        let Some(meta) = entry.metadata().ok().filter(|meta| meta.is_file()) else { continue };
        let Ok(time) = meta.modified() else { continue };
        files.insert(name, (time, meta.len()));
    }
    files
}

/// The change time and the length of `<home>/.claude/jobs/<id>/timeline.jsonl`, from the file.
fn timeline_stamp(claude: &Path, id: &str) -> Option<FileStamp> {
    // The id becomes a part of a path.
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return None;
    }
    let meta = fs::metadata(claude.join("jobs").join(id).join("timeline.jsonl")).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

/// A file that the record of a worker watches, with its stamp at the last read. None without the file.
type Watched = (PathBuf, Option<FileStamp>);

/// What `worker_list` keeps of a worker that does not run (tickets
/// remove-the-cause-of-the-bursts-that-the and the-worker-list-does-no-work-for-ended): the text of
/// its entry of `claude agents`, the stamp of its timeline, its end, its agent count and every fact
/// that the call gave it. A quiet worker (see `quiet_rule`) takes all of them and asks no file: the
/// question for the timeline of each of about 1,750 ended workers at each call was 7,096 of the 9,989
/// operations of a call. Claude Code gives no change time in the entry; a follow-up changes the
/// entry or the start of the next job of its name, and the slow round finds the rest.
#[derive(Default, Clone)]
struct EndedFacts {
    entry: String,
    timeline: Option<FileStamp>,
    end: Option<(String, Option<String>)>,
    agents: u32,
    /// The late crash rule made the `failed` worker done.
    late_done: bool,
    result: Option<bool>,
    finished: Option<bool>,
    reason: Option<String>,
    error: Option<String>,
    error_kind: Option<String>,
    reaped_at: Option<String>,
    report_state: Option<String>,
    /// The start of the next job with the same name in the same folder.
    next_start: Option<u64>,
    /// The timeline, the plan or the report of the run, and the report of a late crash check.
    watched: Vec<Watched>,
    /// The time of the last read or slow round check.
    checked: Option<SystemTime>,
    /// The time of the last change that this process saw.
    changed: Option<SystemTime>,
}

impl EndedFacts {
    /// A change a short time ago: the worker is read again.
    fn fresh(&self, now: SystemTime) -> bool {
        self.changed.is_some_and(|changed| within(now, changed, ENDED_FRESH)) || self.timeline.is_some_and(|(time, _)| within(now, time, ENDED_FRESH))
    }

    /// A done run without its result whose job still has work in flight, with a young timeline.
    fn pending(&self, now: SystemTime) -> bool {
        self.result == Some(false) && self.finished == Some(false) && self.timeline.is_some_and(|(time, _)| within(now, time, ENDED_PENDING))
    }

    /// Gives a quiet worker (after `settle`) the facts of its last read.
    fn apply(&self, worker: &mut Worker) {
        if self.late_done {
            worker.state = Some("done".to_string());
            worker.waiting_for = None;
        }
        worker.ended_at = self.end.as_ref().map(|(at, _)| at.clone());
        (worker.agents, worker.agents_active) = (self.agents, 0);
        worker.result = self.result;
        worker.finished = self.finished;
        worker.reason = self.reason.clone();
        worker.error = self.error.clone();
        worker.error_kind = self.error_kind.clone();
        worker.reaped_at = self.reaped_at.clone();
        worker.report_state = self.report_state.clone();
    }
}

/// The time of the last call and the ids of the workers that ran at a call and have no record since.
#[derive(Default)]
struct EndedCalls {
    last_call: Option<SystemTime>,
    was_live: std::collections::HashSet<String>,
}

/// The kept facts of the workers that do not run, by job id.
#[derive(Default)]
pub(super) struct EndedWorkers(HashMap<String, EndedFacts>, EndedCalls);

impl EndedWorkers {
    /// The end of a worker that does not run and its agent count: the kept ones when the entry text
    /// and the timeline stamp are the same as at the last read, else read again and kept.
    fn facts(&mut self, claude: Option<&Path>, folders: &HashMap<String, Vec<PathBuf>>, worker: &Worker, entry: &str) -> (Option<(String, Option<String>)>, u32) {
        worker_part!("timeline stamp");
        let timeline = claude.and_then(|claude| timeline_stamp(claude, &worker.id));
        worker_part!("rest");
        if let Some(known) = self.0.get(&worker.id).filter(|known| known.entry == entry && known.timeline == timeline) {
            return (known.end.clone(), known.agents);
        }
        worker_part!("timeline read");
        let end = claude.and_then(|claude| worker_end(claude, &worker.id));
        worker_part!("agents of an ended worker");
        let agents = worker.session_id.as_deref().map_or(0, |session| count_agents(folders, session).0);
        worker_part!("rest");
        let known = self.0.entry(worker.id.clone()).or_default();
        (known.entry, known.timeline, known.end, known.agents) = (entry.to_string(), timeline, end.clone(), agents);
        (end, agents)
    }

    /// Drops the facts of the ids that left the list.
    fn keep_only(&mut self, ids: std::collections::HashSet<&str>) {
        self.0.retain(|id, _| ids.contains(id.as_str()));
        self.1.was_live.retain(|id| ids.contains(id.as_str()));
    }
}

static ENDED_WORKERS: std::sync::OnceLock<Mutex<EndedWorkers>> = std::sync::OnceLock::new();

/// The stamps of a report and of its facts file (none without one).
type ReportStamps = (FileStamp, Option<FileStamp>);

/// The state of each report that `worker_list` read, by path, with the stamps of the report and of
/// its facts file at that read.
#[derive(Default)]
pub(super) struct ReportStates(HashMap<PathBuf, (ReportStamps, Option<String>)>);

impl ReportStates {
    /// The state of the report at `path`: the kept one while `stamp` and `facts`, the stamp of its
    /// facts file, are the same, else read again. None without the report.
    fn state(&mut self, path: &Path, stamp: Option<FileStamp>, facts: Option<FileStamp>) -> Option<String> {
        let Some(stamp) = stamp else {
            self.0.remove(path);
            return None;
        };
        let stamps = (stamp, facts);
        if let Some((_, state)) = self.0.get(path).filter(|(known, _)| *known == stamps) {
            return state.clone();
        }
        let beside = facts.and_then(|_| crate::core::pipeline::facts_beside(path));
        let state = fs::read_to_string(path).ok().and_then(|text| crate::core::pipeline::report_state(&text, beside.as_deref()));
        self.0.insert(path.to_path_buf(), (stamps, state.clone()));
        state
    }
}

static REPORT_STATES: std::sync::OnceLock<Mutex<ReportStates>> = std::sync::OnceLock::new();

/// The size of the kept facts of the ended workers (ticket measure-the-memory-of-the-host-and-name).
fn ended_workers_size(ended: &EndedWorkers) -> crate::core::KeptSize {
    use crate::core::size::{map, maybe_text, text};
    let bytes = map(&ended.0)
        + ended
            .0
            .iter()
            .map(|(id, facts)| {
                text(id)
                    + text(&facts.entry)
                    + facts.end.as_ref().map_or(0, |(end, cause)| text(end) + maybe_text(cause))
                    + [&facts.reason, &facts.error, &facts.error_kind, &facts.reaped_at, &facts.report_state].into_iter().map(maybe_text).sum::<usize>()
                    + facts.watched.capacity() * std::mem::size_of::<Watched>()
                    + facts.watched.iter().map(|(file, _)| crate::core::size::path(file)).sum::<usize>()
            })
            .sum::<usize>();
    crate::core::KeptSize { name: "ended_workers", entries: ended.0.len(), bytes, note: "drops the ids that left the list".to_string() }
}

/// The size of the kept `state` lines of the reports.
fn report_states_size(reports: &ReportStates) -> crate::core::KeptSize {
    use crate::core::size::{map, maybe_text, path};
    let bytes = map(&reports.0) + reports.0.iter().map(|(file, (_, state))| path(file) + maybe_text(state)).sum::<usize>();
    crate::core::KeptSize { name: "report_states", entries: reports.0.len(), bytes, note: String::new() }
}

/// The sizes of the kept lists of this module, one lock at a time.
pub(crate) fn kept_sizes() -> Vec<crate::core::KeptSize> {
    let ended = ended_workers_size(&ENDED_WORKERS.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner()));
    let reports = report_states_size(&REPORT_STATES.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner()));
    vec![ended, reports]
}

/// The id of a background session: letters, digits and `-`, as `claude agents` gives it.
pub(crate) fn check_session_id(id: &str) -> Result<(), String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(format!("invalid session id: {id}"));
    }
    Ok(())
}

/// Ends one background session with `claude stop <id>` (ticket stale-workers-list): the End button
/// of the list of old sessions. Only a background session with a name in the current list is
/// ended; the window decides that it belongs to a finished task. No file of the task changes.
pub fn end_session(id: String) -> Result<String, String> {
    check_session_id(&id)?;
    let output = cli::agents().map_err(err)?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    let sessions: Vec<Value> = serde_json::from_slice(&output.stdout).map_err(err)?;
    let known = sessions.iter().any(|session| {
        session.get("id").and_then(Value::as_str) == Some(id.as_str())
            && session.get("kind").and_then(Value::as_str) == Some("background")
            && session.get("name").and_then(Value::as_str).is_some_and(|name| !name.is_empty())
    });
    if !known {
        return Err(format!("no worker with the id {id}"));
    }
    let output = cli::stop(&id).map_err(err)?;
    crate::core::watch::mark_workers();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if output.status.success() {
        return Ok(stdout);
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Err(if stderr.is_empty() { format!("claude stop ended with {}", output.status) } else { stderr })
}

/// The process of a background command among the processes below the session process `session`:
/// the processes that started within 10 s of the start of the task (`started`, milliseconds), and of
/// them the top one (its parent is not one of them), the nearest in time when there are more (ticket
/// 1-2). The shell of the command starts up to about 5 s before Claude Code notes the task (job
/// b5119916: bash at 23:09:47.17Z, `startedAt` 23:09:51.66Z).
fn command_process(parents: &HashMap<u32, u32>, started_ms: impl Fn(u32) -> Option<u64>, session: u32, started: u64) -> Option<u32> {
    const WINDOW_MS: u64 = 10_000;
    let near: Vec<(u32, u64)> = parents
        .keys()
        .copied()
        .filter(|&pid| pid != session && is_descendant(parents, pid, session))
        .filter_map(|pid| started_ms(pid).filter(|at| at.abs_diff(started) <= WINDOW_MS).map(|at| (pid, at)))
        .collect();
    near.iter()
        .filter(|(pid, _)| !near.iter().any(|(other, _)| parents.get(pid) == Some(other)))
        .min_by_key(|(pid, at)| (at.abs_diff(started), *pid))
        .map(|(pid, _)| *pid)
}

/// Whether this list entry is the background session `job` whose command `stop_command` can end: it is
/// `working`, or `blocked` or `done` but not at a prompt.
fn takes_stop(session: &Value, job: &str) -> bool {
    let text = |key: &str| session.get(key).and_then(Value::as_str);
    text("id") == Some(job)
        && text("kind") == Some("background")
        && match text("state") {
            Some("working") => true,
            // The run waits for its command (`Worker::keep_in_flight`).
            Some("blocked" | "done") => text("status") != Some("waiting"),
            _ => false,
        }
}

/// Ends one background command of a run with its child processes (ticket 1-2): the button "Stop the
/// command" of a stuck run. Claude Code then sees the command end and sends the run its usual
/// notice, so the run goes on. Only a background session of `takes_stop` with a process and a task of
/// its job state is touched; a process counts only below that session process and near the start of
/// the task.
pub fn stop_command(core: &Core, job: String, task: String) -> Result<String, String> {
    check_session_id(&job)?;
    if task.is_empty() || !task.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(format!("invalid task id: {task}"));
    }
    let output = cli::agents().map_err(err)?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    let sessions: Vec<Value> = serde_json::from_slice(&output.stdout).map_err(err)?;
    let entry = sessions.iter().find(|session| takes_stop(session, &job));
    let session = entry
        .and_then(|session| session.get("pid")?.as_u64())
        .and_then(|pid| u32::try_from(pid).ok())
        .ok_or("The run has no process now.")?;
    let claude = core.home_dir()?.join(".claude");
    let fan = job_state(&claude, &job).as_deref().map(job_fan).unwrap_or_default();
    let open = fan.iter().find(|open| open.id == task).ok_or("The command already ended.")?;
    let parents = parent_pids();
    let pid = command_process(&parents, crate::core::info::process_started_ms, session, open.started_at)
        .ok_or("Dispatch found no process of this command. Use Stop the task.")?;
    // Before the end of the command: the worker list, here or in a host, then adds no time for it. A
    // note that cannot be written must not hold the stop.
    if let Some(path) = entry.and_then(|session| session.get("cwd")?.as_str()).and_then(times_file) {
        let end = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_millis() as u64);
        let _ = record_time(&path, CommandTime { task: task.clone(), end, stopped: true, ..Default::default() });
    }
    crate::core::rules_check::end_tree(pid);
    crate::core::watch::mark_workers();
    Ok(format!("ended the process {pid} of the command {task}"))
}

#[cfg(test)]
mod stuck_tests {
    use super::{
        background_output, command_process, command_processes, is_work, job_ended, job_fan, quiet_wait, stuck_of, takes_stop, waits_on, BackgroundCommand, CommandWork, EndedTask, FanTask, ProcessSample, WorkSign,
        COMMAND_CHARS, STUCK_LIMIT_MS,
    };
    use std::collections::HashMap;

    const MIN: u64 = 60_000;

    fn task(id: &str, started_at: u64) -> FanTask {
        FanTask { id: id.to_string(), label: format!("sleep {id}"), started_at }
    }

    /// Ticket a-run-that-claude-code-marks-done-keeps: the card offers "Stop the command" for each run
    /// that waits for its command.
    #[test]
    fn stop_the_command_takes_a_run_that_waits() {
        let takes = |state: &str, status: &str| takes_stop(&serde_json::json!({ "id": "c1", "kind": "background", "state": state, "status": status }), "c1");
        for (state, status) in [("working", "busy"), ("working", "idle"), ("blocked", "idle"), ("done", "busy"), ("done", "idle")] {
            assert!(takes(state, status), "{state} {status}");
        }
        for (state, status) in [("blocked", "waiting"), ("done", "waiting"), ("stopped", "idle"), ("failed", "idle")] {
            assert!(!takes(state, status), "{state} {status}");
        }
        let other = serde_json::json!({ "id": "c1", "kind": "interactive", "state": "working", "status": "busy" });
        assert!(!takes_stop(&other, "c1"));
        assert!(!takes_stop(&serde_json::json!({ "id": "c2", "kind": "background", "state": "working" }), "c1"));
    }

    /// The form of `fan` in `~/.claude/jobs/<id>/state.json` (Claude Code 2.1.337, job b5119916).
    #[test]
    fn job_fan_reads_the_open_commands() {
        let text = r#"{"state":"working","inFlight":{"tasks":2,"queued":0},"fan":[
            {"id":"boxv4ly39","kind":"shell","label":"cd \"D:/x\" && sleep 1…","startedAt":1797548991660},
            {"id":"a1","kind":"agent","label":"Check the docs","startedAt":1797548991000},
            {"id":"bcljdymtz","kind":"shell","label":"sleep 2400","startedAt":1797586172040,"doneAt":1797587995338,"failed":true},
            {"id":"nostart","kind":"shell","label":"sleep 2"}]}"#;
        assert_eq!(job_fan(text), vec![FanTask { id: "boxv4ly39".into(), label: "cd \"D:/x\" && sleep 1…".into(), started_at: 1797548991660 }]);
        assert_eq!(job_fan(r#"{"state":"working"}"#), vec![]);
        assert_eq!(job_fan(r#"{"fan":null}"#), vec![]);
        assert_eq!(job_fan("{\"fan\":"), vec![]);
        let ended = EndedTask { task: FanTask { id: "bcljdymtz".into(), label: "sleep 2400".into(), started_at: 1797586172040 }, done_at: 1797587995338, failed: true };
        assert_eq!(job_ended(text), vec![ended.clone()]);
        assert_eq!(job_ended(&text.replace(",\"failed\":true", "")), vec![EndedTask { failed: false, ..ended }]);
        assert_eq!(job_ended("{\"fan\":"), vec![]);
    }

    /// Ticket the-task-card-shows-when-a-long-test-can: only a run whose turn ended waits.
    #[test]
    fn a_run_waits_on_its_oldest_command_after_a_minute() {
        let now = 100 * MIN;
        let fan = [task("new", now - 10), task("old", now - MIN)];
        let wait = |fan: &[FanTask], status: Option<&str>| waits_on(fan, now, || status.map(str::to_string)).map(|task| task.id.clone());
        assert_eq!(wait(&fan, Some("shell")).as_deref(), Some("old"));
        assert_eq!(wait(&fan, Some("busy")), None, "the turn goes on");
        assert_eq!(wait(&fan, None), None, "no session file");
        assert_eq!(wait(&[], Some("shell")), None);
        assert_eq!(waits_on(&fan[..1], now, || panic!("a young command reads no session file")), None);
    }

    /// Ticket the-task-card-shows-when-a-long-test-can, with the commands and times of the Starminer jobs
    /// 07aae8f9 and dd7359ac: the end of a command writes its time into the project, and the next run of
    /// the same command, here with a log note before it, shows that time.
    #[test]
    fn a_waiting_run_shows_the_last_time_of_its_command() {
        use super::{workers_of, UNIX_EPOCH};
        use serde_json::json;
        let base = std::env::temp_dir().join(format!("dispatch-command-wait-{}", std::process::id()));
        let (claude, project) = (base.join(".claude"), base.join("project"));
        let put = |path: std::path::PathBuf, text: String| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        std::fs::create_dir_all(project.join(".dispatch")).unwrap();
        let gate = "powershell -File scripts/nettest.ps1 -Gate > .claude/state/nettest-run.out 2>&1; node scripts/nettest-summary.mjs --out .claude/state/nettest-run.out";
        let first = format!("cd \"D:/gamedev/git-repos/Starminer/.dispatch/work/2\" && {gate}");
        let second = format!("cat >> logs/a.md <<'EOF'\nnote\nEOF\ncd \"D:/gamedev/git-repos/Starminer/.dispatch/work/1\" && {gate}");
        let now = std::time::SystemTime::now();
        let now_ms = now.duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
        let session = "11111111-2222-3333-4444-555555555555";
        // The lines of both commands in the transcript of the one run.
        let lines = |task: &str, command: &str| {
            let call = json!({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": format!("toolu_{task}"), "name": "Bash", "input": {"command": command, "description": "Full gate network test"}}]}});
            let result = json!({"type": "user", "message": {"content": [{"tool_use_id": format!("toolu_{task}"), "type": "tool_result", "content": "ok"}]}, "toolUseResult": {"backgroundTaskId": task}});
            format!("{call}\n{result}\n")
        };
        put(claude.join("projects").join("p").join(format!("{session}.jsonl")), lines("b71h1nh7s", &first) + &lines("be107wxdl", &second));
        let status = |status: &str| put(claude.join("sessions").join("4242.json"), json!({"pid": 4242, "sessionId": session, "status": status}).to_string());
        let label = |command: &str| format!("{}…", command.chars().take(100).collect::<String>());
        let fan = |list: serde_json::Value| put(claude.join("jobs").join("07aae8f9").join("state.json"), json!({"state": "working", "inFlight": {"tasks": 1, "queued": 0}, "fan": list}).to_string());
        let read = || {
            let entry = json!({"id": "07aae8f9", "kind": "background", "name": "t-1 [work]", "cwd": project, "sessionId": session, "startedAt": now_ms - 100 * MIN, "state": "working", "status": "busy", "pid": 4242});
            let workers = workers_of(vec![entry], Some(&claude), &mut Default::default(), &mut Default::default(), now);
            serde_json::to_value(&workers[0]).unwrap()
        };
        let started = now_ms - 95 * MIN;
        let open = |task: &str, command: &str, started: u64| json!({"id": task, "kind": "shell", "label": label(command), "startedAt": started});

        // The first run: no earlier time. While the turn goes on, the run does not wait.
        status("shell");
        fan(json!([open("b71h1nh7s", &first, now_ms - 35 * MIN)]));
        let worker = read();
        assert_eq!((&worker["quiet"], &worker["stuck"]), (&json!(null), &json!(null)));
        assert_eq!(worker["waits"]["started"], now_ms - 35 * MIN);
        assert_eq!((&worker["waits"]["last"], &worker["waits"]["description"]), (&json!(null), &json!("Full gate network test")));
        assert!(worker["waits"].get("key").is_none());
        status("busy");
        assert_eq!(read()["waits"], json!(null));

        // It ends with an error after 3,504 s; the next run finds that time.
        let mut ended = open("b71h1nh7s", &first, started);
        (ended["doneAt"], ended["failed"]) = (json!(started + 3_504_105), json!(true));
        fan(json!([ended]));
        assert_eq!(read()["waits"], json!(null));
        let times = project.join(".dispatch").join("work").join("command-times.json");
        let written = std::fs::read_to_string(&times).unwrap();
        fan(json!([ended, open("be107wxdl", &second, now_ms - 2 * MIN)]));
        status("shell");
        let worker = read();
        assert_eq!((&worker["waits"]["task"], &worker["waits"]["last"]), (&json!("be107wxdl"), &json!(3_504_105)));
        assert_eq!(std::fs::read_to_string(&times).unwrap(), written, "one record per run");
        // A damaged file counts as empty. Without the ended command: a worker list of another test can
        // forget that its time was written.
        fan(json!([open("be107wxdl", &second, now_ms - 2 * MIN)]));
        std::fs::write(&times, "[{").unwrap();
        assert_eq!(read()["waits"]["last"], json!(null));
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// The Bash call and its result line as Claude Code 2.1.337 writes them (job b5119916).
    #[test]
    fn background_output_finds_the_command_and_its_file() {
        let call = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_9","name":"Bash","input":{"command":"cd x && sleep 2400\necho done","run_in_background":true}}]}}"#;
        let result = r#"{"type":"user","message":{"content":[{"tool_use_id":"toolu_9","type":"tool_result","content":"Command running in background with ID: b9x. Output is being written to: C:\\T\\b9x.output.","is_error":false}]},"toolUseResult":{"stdout":"","backgroundTaskId":"b9x","backgroundOutputPath":"C:\\T\\b9x.output"}}"#;
        let other = r#"{"type":"user","message":{"content":[{"tool_use_id":"toolu_8","type":"tool_result","content":"ok"}]},"toolUseResult":{"stdout":"b9x"}}"#;
        let transcript = format!("{other}\n{call}\n{result}\n");
        let found = |output: Option<&str>| Some(BackgroundCommand { description: None, command: "cd x && sleep 2400\necho done".to_string(), output: output.map(str::to_string), key: "cd x && sleep 2400 echo done".to_string() });
        assert_eq!(background_output(&transcript, "b9x"), found(Some("C:\\T\\b9x.output")));
        assert_eq!(background_output(&transcript, "b0"), None, "a task that the transcript does not name");
        assert_eq!(background_output(&format!("{other}\n{result}\n"), "b9x"), None, "a result without its call");
        let no_file = result.replace(r#","backgroundOutputPath":"C:\\T\\b9x.output""#, "");
        assert_eq!(background_output(&format!("{call}\n{no_file}\n"), "b9x"), found(None));
    }

    /// The Starminer run of 2026-12-21: the first line of the command was a log note, the test stood later.
    #[test]
    fn the_description_names_the_command() {
        let call = |input: serde_json::Value| serde_json::json!({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "toolu_9", "name": "Bash", "input": input}]}}).to_string();
        let result = r#"{"type":"user","message":{"content":[{"tool_use_id":"toolu_9","type":"tool_result","content":"ok"}]},"toolUseResult":{"backgroundTaskId":"b9x"}}"#;
        let read = |input: serde_json::Value| background_output(&format!("{}\n{result}\n", call(input)), "b9x").unwrap();
        let command = "cat >> logs/a.md <<'EOF'\nnote\nEOF\npowershell -File scripts/nettest.ps1 -Gate";
        let named = read(serde_json::json!({"command": command, "description": " Run the full gate network test with summary "}));
        assert_eq!(named.description.as_deref(), Some("Run the full gate network test with summary"));
        assert_eq!(named.command, command, "all lines of the command");
        assert_eq!(named.key, "powershell -File scripts/nettest.ps1 -Gate", "the note does not matter");
        let long = format!("cat >> a.md <<'EOF'\n{}\nEOF\nnpm test", "é".repeat(COMMAND_CHARS));
        assert_eq!(read(serde_json::json!({"command": long})).key, "npm test", "the key comes from the whole command");
        assert_eq!(read(serde_json::json!({"command": "sleep 1", "description": " "})).description, None, "an empty description names nothing");
        assert_eq!(read(serde_json::json!({"command": "é".repeat(COMMAND_CHARS + 5)})).command.chars().count(), COMMAND_CHARS);
    }

    fn process(pid: u32, started: u64, used: u64) -> ProcessSample {
        ProcessSample { pid, started, used }
    }

    /// Samples a command each 5 seconds for `time`, from `from` on; `processes` gives the processes at
    /// each time after `from`. Returns the time of the last sample.
    fn run(work: &mut CommandWork, from: u64, time: u64, processes: impl Fn(u64) -> Vec<ProcessSample>) -> u64 {
        for after in (0..=time).step_by(5_000) {
            work.add(from + after, &processes(after));
        }
        from + time
    }

    #[test]
    fn a_quiet_command_with_working_children_is_not_stuck() {
        let start = 1_000 * MIN;
        // A shell that waits, and children that each run 20 seconds with a tenth of a core.
        let mut work = CommandWork::default();
        let now = run(&mut work, start, 33 * MIN, |after| {
            let child = after / 20_000;
            vec![process(1, start, 30), process(100 + child as u32, start + child * 20_000, (after % 20_000) / 10)]
        });
        assert_eq!(work.sign(now), WorkSign::Works);
        let fan = [task("test", start)];
        let oldest = stuck_of(&fan, Some(start), |_| None, now, STUCK_LIMIT_MS).expect("quiet for 33 minutes");
        assert_eq!(quiet_wait(&fan, &[work.sign(now)], oldest), Some((0, true)), "it shows as quiet, not as stuck");
        // One working command is enough, and the card names that one.
        let two = [task("sleep", start), task("test", start + MIN)];
        assert_eq!(quiet_wait(&two, &[WorkSign::Idle, WorkSign::Works], 0), Some((1, true)));
        assert_eq!(quiet_wait(&two, &[WorkSign::Unknown, WorkSign::Idle], 0), None, "not known yet");
        // A gap of 40 minutes in the reads: the growth counts as a share of the gap.
        let later = now + 40 * MIN;
        work.add(later, &[process(1, start, 30), process(900, now + MIN, 39 * MIN / 10)]);
        assert_eq!(work.sign(later), WorkSign::Works);
    }

    #[test]
    fn a_command_that_sleeps_or_polls_for_a_file_is_stuck() {
        let start = 1_000 * MIN;
        let fan = [task("wait", start)];
        let stuck = |work: &CommandWork, now: u64| quiet_wait(&fan, &[work.sign(now)], stuck_of(&fan, Some(start), |_| None, now, STUCK_LIMIT_MS).unwrap());
        let mut sleep = CommandWork::default();
        let now = run(&mut sleep, start, 30 * MIN, |_| vec![process(1, start, 46), process(2, start + 10, 15)]);
        assert_eq!(stuck(&sleep, now), Some((0, false)), "sleep 2400");
        // `until grep ...; do sleep 5; done`: a new short process at each sample.
        let mut poll = CommandWork::default();
        let now = run(&mut poll, start, 30 * MIN, |after| vec![process(1, start, 46 + after / 200), process(100 + (after / 5_000) as u32, start + after, 31)]);
        assert_eq!(stuck(&poll, now), Some((0, false)), "a wait loop");
        // No process found: the rule of ticket 1-2 alone.
        let mut none = CommandWork::default();
        let now = run(&mut none, start, 30 * MIN, |_| Vec::new());
        assert_eq!(stuck(&none, now), Some((0, false)), "no process of the command");
    }

    #[test]
    fn a_command_that_stops_its_work_is_stuck_after_30_minutes() {
        let start = 1_000 * MIN;
        let mut work = CommandWork::default();
        let end = run(&mut work, start, 10 * MIN, |after| vec![process(1, start, after)]);
        let now = run(&mut work, end + 5_000, 29 * MIN, |_| vec![process(1, start, 10 * MIN)]);
        assert_eq!(work.sign(now), WorkSign::Works, "29 minutes after the work");
        let now = run(&mut work, now + 5_000, 2 * MIN, |_| vec![process(1, start, 10 * MIN)]);
        assert_eq!(work.sign(now), WorkSign::Idle, "31 minutes after the work");
    }

    #[test]
    fn a_command_seen_late_needs_5_minutes_of_measurement() {
        let start = 1_000 * MIN;
        // First seen 40 minutes after its start: its processor time until then has no known age.
        let seen = start + 40 * MIN;
        let mut work = CommandWork::default();
        let now = run(&mut work, seen, 4 * MIN, |_| vec![process(1, start, 20 * MIN)]);
        assert_eq!(work.sign(now), WorkSign::Unknown, "after 4 minutes");
        let now = run(&mut work, now + 5_000, MIN, |_| vec![process(1, start, 20 * MIN)]);
        assert_eq!(work.sign(now), WorkSign::Idle, "after 5 minutes");
        let mut busy = CommandWork::default();
        let now = run(&mut busy, seen, MIN, |after| vec![process(1, start, 20 * MIN + after)]);
        assert_eq!(busy.sign(now), WorkSign::Works, "work shows after one window");
        assert!(!busy.due(now + 3_000) && busy.due(now + 4_000), "several windows ask at once");
    }

    /// The tree of an inner `bash` script, measured on 2026-12-22: the parent 8412 of the script
    /// lived some milliseconds, and the script shares the console host 69944 of the command.
    #[test]
    fn command_processes_follows_dead_parents_and_the_console_host() {
        let parents: HashMap<u32, u32> = [(50908, 4), (4, 0), (59436, 50908), (47744, 59436), (69944, 47744), (39988, 8412), (83672, 39988), (70, 8413), (80, 59436)].into_iter().collect();
        let starts: HashMap<u32, u64> = [(50908, 10), (59436, 100), (47744, 101), (69944, 101), (39988, 106), (83672, 107), (70, 105), (80, 50)].into_iter().collect();
        let times = |pid: u32| starts.get(&pid).map(|&at| (at, 1));
        let host = |pid: u32| match pid {
            39988 => Some(69944),
            70 => Some(10756),
            _ => None,
        };
        let pids = |seen: &[(u32, u64)]| {
            let mut pids: Vec<u32> = command_processes(&parents, times, host, seen).iter().map(|process| process.pid).collect();
            pids.sort_unstable();
            pids
        };
        assert_eq!(pids(&[(59436, 100)]), [39988, 47744, 59436, 69944, 83672], "not a process of another console, not one older than its parent");
        assert_eq!(pids(&[(8412, 105)]), [39988, 83672], "a seen process that ended leads to its child");
        assert_eq!(pids(&[(59436, 99)]), [] as [u32; 0], "the id belongs to another process now");
    }

    /// A busy child and a wait loop, each below a shell, as the worker list reads them.
    #[cfg(windows)]
    #[test]
    fn real_processes_give_the_right_sign_of_work() {
        use crate::core::info::{console_host, parent_pids, process_started_ms, process_times, NoWindow};
        use std::time::{Duration, Instant};
        let shell = |script: &str| std::process::Command::new("cmd").args(["/c", "powershell", "-NoProfile", "-Command", script]).no_window().spawn().unwrap();
        let mut children = [shell("while ($true) { }"), shell("while (-not (Test-Path 'C:\\no-such-file-of-dispatch')) { cmd /c ver | Out-Null; Start-Sleep 3 }")];
        // The start of PowerShell itself uses processor time.
        std::thread::sleep(Duration::from_secs(5));
        let began = Instant::now();
        let mut works = [CommandWork::default(), CommandWork::default()];
        let mut found = [0, 0];
        for turn in 0..5 {
            if turn > 0 {
                std::thread::sleep(Duration::from_secs(2));
            }
            let parents = parent_pids();
            for (i, work) in works.iter_mut().enumerate() {
                let top = children[i].id();
                let processes = command_processes(&parents, process_times, console_host, &[(top, process_started_ms(top).unwrap())]);
                found[i] = processes.len();
                work.add(began.elapsed().as_millis() as u64, &processes);
            }
        }
        let time = began.elapsed().as_millis() as u64;
        for child in &mut children {
            crate::core::rules_check::end_tree(child.id());
            let _ = child.wait();
        }
        assert!(found.iter().all(|&count| count >= 2), "the child of each shell: {found:?}");
        assert!(is_work(works[0].window_used, time), "the busy child used {} ms in {time} ms", works[0].window_used);
        assert!(!is_work(works[1].window_used, time), "the wait loop used {} ms in {time} ms", works[1].window_used);
    }

    #[test]
    fn stuck_needs_30_quiet_minutes() {
        let now = 1_000 * MIN;
        let fan = [task("old", now - 40 * MIN)];
        let none = |_: &FanTask| None;
        assert_eq!(STUCK_LIMIT_MS, 30 * MIN);
        assert_eq!(stuck_of(&fan, Some(now - 29 * MIN), none, now, STUCK_LIMIT_MS), None, "29 quiet minutes");
        assert_eq!(stuck_of(&fan, Some(now - 30 * MIN), none, now, STUCK_LIMIT_MS), Some(0), "30 quiet minutes");
        assert_eq!(stuck_of(&fan, None, none, now, STUCK_LIMIT_MS), None, "no transcript time");
        assert_eq!(stuck_of(&[], Some(now - 60 * MIN), none, now, STUCK_LIMIT_MS), None, "no open command");
        // A command that started less than 30 minutes ago: the run may wait on it for good reason.
        let young = [task("old", now - 40 * MIN), task("new", now - 10 * MIN)];
        assert_eq!(stuck_of(&young, Some(now - 31 * MIN), none, now, STUCK_LIMIT_MS), None);
        // With more commands: the one that started first.
        let two = [task("b", now - 40 * MIN), task("a", now - 50 * MIN)];
        assert_eq!(stuck_of(&two, Some(now - 31 * MIN), none, now, STUCK_LIMIT_MS), Some(1));
    }

    #[test]
    fn stuck_skips_a_growing_output_file() {
        let now = 1_000 * MIN;
        let fan = [task("a", now - 60 * MIN), task("b", now - 50 * MIN)];
        let quiet = Some(now - 40 * MIN);
        assert_eq!(stuck_of(&fan, quiet, |task: &FanTask| (task.id == "b").then_some(now - 5 * MIN), now, STUCK_LIMIT_MS), None, "an output file that grew 5 minutes ago");
        assert_eq!(stuck_of(&fan, quiet, |_: &FanTask| Some(now - 31 * MIN), now, STUCK_LIMIT_MS), Some(0), "output files quiet for 31 minutes");
        assert_eq!(stuck_of(&fan, quiet, |_: &FanTask| Some(now + MIN), now, STUCK_LIMIT_MS), None, "a time after now counts as new");
    }

    /// The tree below the session process of job b5119916 (measured on 2026-12-18): the shell of the
    /// command started 4.5 s before `startedAt`, its children later.
    #[test]
    fn command_process_takes_the_top_process_of_the_start_time() {
        let started = 1_797_548_991_660;
        let parents: HashMap<u32, u32> = [(54408, 55760), (82920, 54408), (82260, 82920), (38512, 82260), (83276, 82260), (83720, 83276), (70000, 54408), (90000, 1)].into_iter().collect();
        let starts: HashMap<u32, u64> = [
            (54408, started - 17 * MIN),
            (82920, started - 4_490),
            (82260, started - 4_480),
            (38512, started - 4_470),
            (83276, started + 15),
            (83720, started + 105),
            // An older call of the same session, and a process of another tree at the same time.
            (70000, started - MIN),
            (90000, started),
        ]
        .into_iter()
        .collect();
        let at = |pid: u32| starts.get(&pid).copied();
        assert_eq!(command_process(&parents, at, 54408, started), Some(82920));
        assert_eq!(command_process(&parents, at, 54408, started + 10 * MIN), None, "no process near the start");
        assert_eq!(command_process(&parents, |_| None, 54408, started), None, "no start times");
        // Two shells below the session near the start: the nearer one.
        let mut parents = parents;
        parents.insert(71000, 54408);
        let starts_two = |pid: u32| if pid == 71000 { Some(started - 1_000) } else { at(pid) };
        assert_eq!(command_process(&parents, starts_two, 54408, started), Some(71000));
    }
}

#[cfg(test)]
mod worker_tests {
    use super::{check_session_id, count_agents, end_session, from_later_run, job_finished, job_needs, job_reaped, listed_files, permission_prompt, run_result, timeline_end, transcript_error, transcript_error_kind, transcript_facts, worker_finished, EndedWorkers, FileStamp, ReportStates, Worker, WorkerPrompt};
    use std::time::Duration;

    /// The form of `~/.claude/jobs/<id>/state.json` (Claude Code 2.1.319, job 6a54e3cc: a plan run
    /// that ended without its plan; job 68b71856: a done run with queued work).
    #[test]
    fn a_job_is_finished_when_nothing_is_in_flight() {
        let of_kinds = |tasks: &str, queued: &str, kinds: &str| {
            format!("{{\"state\":\"done\",\"inFlight\":{{\"tasks\":{tasks},\"queued\":{queued},\"kinds\":{kinds},\"drainableMonitors\":0}}}}")
        };
        let state = |tasks: &str, queued: &str| of_kinds(tasks, queued, "[]");
        let age = |seconds: u64| Some(Duration::from_secs(seconds));
        assert_eq!(job_finished(&state("0", "0"), age(0)), Some(true));
        assert_eq!(job_finished(&state("1", "0"), age(0)), Some(false));
        assert_eq!(job_finished(&state("0", "2"), age(0)), Some(false));
        // A queued message counts for 10 minutes after the last change of the file (jobs 7726c12c and
        // 0892a627 kept it for weeks), and with an unknown age. A task counts at each age.
        let seen = [age(599), age(600), None].map(|age| job_finished(&state("0", "1"), age));
        assert_eq!(seen, [Some(false), Some(true), Some(false)]);
        assert_eq!(job_finished(&state("1", "1"), age(600)), Some(false));
        // The watch of a published page is no running work (job 0b87da06), but a command beside it is.
        // No list of kinds, or an empty one, says nothing about the tasks.
        let seen = ["[\"artifact_watch\"]", "[\"artifact_watch\",\"local_bash\"]", "[\"local_bash\"]", "[]", "null", "[1]"].map(|kinds| job_finished(&of_kinds("1", "0", kinds), age(0)));
        assert_eq!(seen, [Some(true), Some(false), Some(false), Some(false), Some(false), Some(false)]);
        assert_eq!(job_finished(&of_kinds("1", "1", "[\"artifact_watch\"]"), age(0)), Some(false));
        // Missing fields, a field that is no number, or no JSON: unknown.
        assert_eq!(job_finished("{\"state\":\"done\"}", age(0)), None);
        assert_eq!(job_finished("{\"inFlight\":{\"tasks\":0}}", age(0)), None);
        assert_eq!(job_finished(&state("0", "\"x\""), age(0)), None);
        assert_eq!(job_finished("{\"inFlight\":", age(0)), None);
        // The file: missing gives None; an id that is no id reads no file.
        let claude = std::env::temp_dir().join(format!("dispatch-test-finished-{}", std::process::id()));
        let now = std::time::SystemTime::now();
        assert_eq!(worker_finished(&claude, "abc123", now), None);
        std::fs::create_dir_all(claude.join("jobs").join("abc123")).unwrap();
        std::fs::write(claude.join("jobs").join("abc123").join("state.json"), state("0", "1")).unwrap();
        assert_eq!(worker_finished(&claude, "abc123", now), Some(false));
        assert_eq!(worker_finished(&claude, "abc123", now + Duration::from_secs(3600)), Some(true));
        assert_eq!(worker_finished(&claude, "../jobs/abc123", now), None);
        std::fs::remove_dir_all(&claude).unwrap();
    }

    /// The `state.json` of job ea33c60b (Claude Code 2.1.321, 2026-11-22): a work run that stopped
    /// 6 s after its start because the login of Claude Code ran out (ticket
    /// a-work-run-that-ended-without-a-report). The prompt, the options and the account fields are cut.
    #[test]
    fn the_reason_of_a_stopped_job_is_its_needs_text() {
        let login = r#"{
  "state": "blocked",
  "detail": "Login reached its time limit",
  "tempo": "blocked",
  "output": null,
  "children": null,
  "template": "bg",
  "name": "i-need-an-autogrouping-function-in-the [work]",
  "nameSource": "user",
  "daemonShort": "ea33c60b",
  "createdAt": "2026-11-22T21:10:17.976Z",
  "updatedAt": "2026-11-22T21:10:24.115Z",
  "firstTerminalAt": null,
  "backend": "daemon",
  "inFlight": {
    "tasks": 0,
    "queued": 0,
    "kinds": [],
    "drainableMonitors": 0
  },
  "needs": "login required — run /login · Login reached its time limit"
}"#;
        assert_eq!(job_needs(login).as_deref(), Some("login required — run /login · Login reached its time limit"));
        assert_eq!(job_finished(login, None), Some(true));
        // Without the field, an empty or no text field, or no JSON: no reason.
        assert_eq!(job_needs("{\"state\":\"done\",\"inFlight\":{\"tasks\":0,\"queued\":0}}"), None);
        assert_eq!(job_needs("{\"needs\":\"  \"}"), None);
        assert_eq!(job_needs("{\"needs\":5}"), None);
        assert_eq!(job_needs("{\"needs\":"), None);
        // Trimmed, and at most 200 characters.
        assert_eq!(job_needs("{\"needs\":\" read the plan \"}").as_deref(), Some("read the plan"));
        let long = format!("{{\"needs\":\"{}\"}}", "é".repeat(300));
        assert_eq!(job_needs(&long).map(|text| text.chars().count()), Some(200));
    }

    /// The form of a job that the daemon found dead while it worked (Claude Code 2.1.319, job
    /// 027a57c3, without the account fields): `failed`, `reapedMidWorkAt`, no `needs`, no `inFlight`.
    #[test]
    fn job_reaped_is_the_time_at_which_the_daemon_found_the_run_dead() {
        let reaped = r#"{
  "state": "failed",
  "detail": "waiting on a check",
  "tempo": "idle",
  "tokens": 147543,
  "output": null,
  "children": null,
  "template": "bg",
  "name": "t [work]",
  "backend": "daemon",
  "reapedMidWorkAt": "2026-11-23T07:49:15.671Z"
}"#;
        assert_eq!(job_reaped(reaped).as_deref(), Some("2026-11-23T07:49:15.671Z"));
        assert_eq!(job_needs(reaped), None);
        assert_eq!(job_finished(reaped, None), None);
        // Without the field, an empty or no text field, or no JSON: no time.
        assert_eq!(job_reaped("{\"state\":\"failed\"}"), None);
        assert_eq!(job_reaped("{\"reapedMidWorkAt\":\"  \"}"), None);
        assert_eq!(job_reaped("{\"reapedMidWorkAt\":5}"), None);
        assert_eq!(job_reaped("{\"reapedMidWorkAt\":"), None);
    }

    // The end of the transcript of job ea33c60b (work run, 2026-11-22 21:10) and line 565 of
    // b96e8aa7, without the account fields, the usage and the prompt.
    const LOGIN_ERROR: &str = r#"{"parentUuid":"33ef2864","isSidechain":false,"type":"assistant","uuid":"4cf41cab","timestamp":"2026-11-22T21:10:24.105Z","message":{"id":"c8c9642d","model":"<synthetic>","role":"assistant","stop_reason":"stop_sequence","type":"message","content":[{"type":"text","text":"Login reached its time limit · Please run /login"}]},"error":"authentication_failed","isApiErrorMessage":true,"failedResponseHadNoToolCall":true,"sessionKind":"bg","sessionId":"ea33c60b"}"#;
    const LIMIT_ERROR: &str = r#"{"parentUuid":"0e2b4d66","isSidechain":false,"type":"assistant","uuid":"4cab2e1d","timestamp":"2026-11-12T11:58:17.396Z","message":{"id":"65dd368e","model":"<synthetic>","role":"assistant","type":"message","content":[{"type":"text","text":"You've hit your weekly limit · resets 7pm (Europe/Ljubljana)"}]},"apiError":"usage_limit_reached","error":"rate_limit","isApiErrorMessage":true,"apiErrorStatus":429,"sessionId":"b96e8aa7"}"#;
    const TAIL: &str = r#"{"parentUuid":"4cf41cab","type":"system","subtype":"turn_duration","durationMs":1983,"sessionId":"ea33c60b"}
{"type":"last-prompt","lastPrompt":"Plan approved: …","sessionId":"ea33c60b"}
{"type":"cost-state","sessionId":"ea33c60b","totalCostUSD":0}"#;

    #[test]
    fn transcript_error_is_the_last_message_when_claude_code_wrote_it_as_an_error() {
        let user = r#"{"type":"user","message":{"role":"user","content":"Plan approved: …"},"sessionId":"ea33c60b"}"#;
        // A half line at the start of the read part, then the error and the lines after it.
        let login = format!("e\":\"x\"}}\n{user}\n{LOGIN_ERROR}\n{TAIL}\n");
        assert_eq!(transcript_error(&login).as_deref(), Some("Login reached its time limit · Please run /login"));
        let limit = format!("{user}\n{LIMIT_ERROR}\n{TAIL}");
        assert_eq!(transcript_error(&limit).as_deref(), Some("You've hit your weekly limit · resets 7pm (Europe/Ljubljana)"));
    }

    #[test]
    fn transcript_error_kind_tells_a_usage_limit_from_a_login_stop() {
        let user = r#"{"type":"user","message":{"role":"user","content":"Plan approved: …"},"sessionId":"ea33c60b"}"#;
        assert_eq!(transcript_error_kind(&format!("{user}
{LIMIT_ERROR}
{TAIL}")).as_deref(), Some("rate_limit"));
        assert_eq!(transcript_error_kind(&format!("{user}
{LOGIN_ERROR}
{TAIL}
")).as_deref(), Some("authentication_failed"));
        // No error at the end, or a line that is no error, gives no kind.
        assert_eq!(transcript_error_kind(&format!("{user}
{TAIL}")), None);
        assert_eq!(transcript_error_kind(&LIMIT_ERROR.replace("\"isApiErrorMessage\":true", "\"isApiErrorMessage\":false")), None);
        assert_eq!(transcript_error_kind(&format!("{LIMIT_ERROR}
{user}
")), None);
    }

    #[test]
    fn transcript_error_is_none_for_a_resumed_copy_or_a_normal_end() {
        // A resumed copy (bb8edfa3): the old error, then its own prompt and answer.
        let resumed_user = r#"{"type":"user","message":{"role":"user","content":"Continue"},"sessionId":"bb8edfa3"}"#;
        let answer = r#"{"type":"assistant","message":{"model":"claude-opus-5-5","role":"assistant","content":[{"type":"text","text":"Step 1: read the plan"}]},"sessionId":"bb8edfa3"}"#;
        assert_eq!(transcript_error(&format!("{LOGIN_ERROR}\n{TAIL}\n{resumed_user}\n{answer}\n{TAIL}")), None);
        // The copy got the prompt, and no answer came yet.
        assert_eq!(transcript_error(&format!("{LOGIN_ERROR}\n{resumed_user}\n")), None);
        // A turn that ended normally.
        assert_eq!(transcript_error(&format!("{answer}\n{TAIL}")), None);
        // An error flag that is not true, an empty text, no conversation line, no JSON.
        assert_eq!(transcript_error(&LOGIN_ERROR.replace("\"isApiErrorMessage\":true", "\"isApiErrorMessage\":false")), None);
        assert_eq!(transcript_error(&LOGIN_ERROR.replace("Login reached its time limit · Please run /login", "  ")), None);
        assert_eq!(transcript_error(TAIL), None);
        assert_eq!(transcript_error("no json"), None);
        // Trimmed, and at most 200 characters.
        let long = LOGIN_ERROR.replace("Login reached its time limit · Please run /login", &format!(" {} ", "é".repeat(300)));
        assert_eq!(transcript_error(&long).map(|text| text.chars().count()), Some(200));
    }

    #[test]
    fn the_end_of_a_worker_is_the_last_line_of_its_timeline() {
        // The form of `~/.claude/jobs/<id>/timeline.jsonl` (Claude Code 2.1.321, worker 53f08899).
        let done = concat!(
            "{\"at\":\"2026-11-09T22:21:29.313Z\",\"state\":\"working\",\"detail\":\"Showing recent commits\",\"text\":\"\"}\n",
            "{\"at\":\"2026-11-09T22:23:22.274Z\",\"state\":\"working\",\"detail\":\"plan written\",\"text\":\"\"}\n",
            "{\"at\":\"2026-11-09T22:23:35.088Z\",\"state\":\"done\",\"detail\":\"no project files changed\",\"text\":\"The plan is written.\\n\"}\n",
        );
        let end = |at: &str, state: &str| Some((at.to_string(), Some(state.to_string())));
        assert_eq!(timeline_end(done), end("2026-11-09T22:23:35.088Z", "done"));
        // A turn that ended with a question (worker e9cb6512), and one that was stopped while it worked.
        let blocked = "{\"at\":\"2026-11-09T10:44:19.027Z\",\"state\":\"working\"}\n{\"at\":\"2026-11-09T10:44:31.947Z\",\"state\":\"blocked\"}\n";
        assert_eq!(timeline_end(blocked), end("2026-11-09T10:44:31.947Z", "blocked"));
        assert_eq!(timeline_end("{\"at\":\"2026-11-09T19:20:30.665Z\",\"state\":\"working\"}"), end("2026-11-09T19:20:30.665Z", "working"));
        // A half written last line and empty lines: the line before counts.
        let cut = "{\"at\":\"2026-11-09T19:20:26.975Z\",\"state\":\"working\"}\n\n{\"at\":\"2026-11-09T19:2\n";
        assert_eq!(timeline_end(cut), end("2026-11-09T19:20:26.975Z", "working"));
        // A line without a state still gives the end.
        assert_eq!(timeline_end("{\"at\":\"2026-11-09T19:20:26.975Z\"}"), Some(("2026-11-09T19:20:26.975Z".to_string(), None)));
        // Nothing to read: no end.
        assert_eq!(timeline_end(""), None);
        assert_eq!(timeline_end("{\"state\":\"done\"}\n{\"at\":5}\n"), None);
    }

    #[test]
    fn a_done_run_has_its_result_only_when_the_file_is_from_that_run() {
        // Ticket early-done-line: t-netflakes [work] ended its turn without its report while its
        // background test runs went on. The run starts at 1000; the next job of the name at 5000.
        let result = |state: &str, name: &str, file: Option<u64>, next: Option<u64>| {
            run_result(Some(state), Some(name), Some(1000), next, |ticket, plan| {
                assert_eq!(ticket, "t-netflakes");
                assert_eq!(plan, name.ends_with("[plan]"));
                file
            })
        };
        let work = "t-netflakes [work]";
        assert_eq!(result("done", work, Some(999), None), Some(false), "report of an earlier run");
        assert_eq!(result("done", work, Some(1000), None), Some(true));
        assert_eq!(result("done", work, Some(4999), Some(5000)), Some(true));
        assert_eq!(result("done", work, Some(5000), Some(5000)), Some(false), "report of the next job");
        assert_eq!(result("done", work, None, None), Some(false), "no report");
        assert_eq!(result("done", "t-netflakes [plan]", Some(2000), None), Some(true));
        // A bare ticket id of the older script, a state that is not done, a name that is no ticket.
        assert_eq!(result("done", "t-netflakes", Some(2000), None), None);
        for state in ["working", "blocked", "failed", "stopped"] {
            assert_eq!(result(state, work, Some(2000), None), None, "{state}");
        }
        assert_eq!(run_result(Some("done"), Some("a/b [work]"), Some(1000), None, |_, _| Some(2000)), None);
        assert_eq!(run_result(Some("done"), None, Some(1000), None, |_, _| Some(2000)), None);
        assert_eq!(run_result(Some("done"), Some(work), None, None, |_, _| Some(2000)), None);
    }

    /// A worker as `claude agents --json --all` gives it, after the late-crash step.
    fn settled(state: &str, last_state: Option<&str>, has_report: bool) -> Worker {
        let mut worker: Worker = serde_json::from_value(serde_json::json!({ "id": "w-1", "state": state })).unwrap();
        worker.settle();
        worker.settle_late_crash(last_state, has_report);
        worker
    }

    #[test]
    fn a_late_crash_after_a_question_is_done() {
        // Job 653e9fa1: the turn ended with a question (last step blocked), the report exists, and
        // the daemon settled it as crashed hours later. Done, and it waits for nothing.
        let late = settled("failed", Some("blocked"), true);
        assert_eq!((late.state.as_deref(), late.waiting_for.as_deref()), (Some("done"), None));
        // A crash while the worker worked stays failed, also with a report of an earlier turn.
        assert_eq!(settled("failed", Some("working"), true).state.as_deref(), Some("failed"));
        // A blocked last step without a report: no turn ended with a report, it stays failed.
        assert_eq!(settled("failed", Some("blocked"), false).state.as_deref(), Some("failed"));
        assert_eq!(settled("failed", None, true).state.as_deref(), Some("failed"));
        // The other end states stay as they are.
        assert_eq!(settled("stopped", Some("blocked"), true).state.as_deref(), Some("stopped"));
        assert_eq!(settled("done", Some("blocked"), true).state.as_deref(), Some("done"));
    }

    fn worker(state: &str, status: Option<&str>, waiting_for: Option<&str>) -> Worker {
        let mut worker: Worker = serde_json::from_value(serde_json::json!({ "id": "w-1", "state": state })).unwrap();
        worker.status = status.map(str::to_string);
        worker.waiting_for = waiting_for.map(str::to_string);
        worker.settle();
        worker
    }

    #[test]
    fn a_blocked_worker_waits_only_at_a_prompt() {
        // At a permission prompt the session waits: blocked, with its reason.
        let prompt = worker("blocked", Some("waiting"), Some("permission prompt"));
        assert_eq!((prompt.state.as_deref(), prompt.waiting_for.as_deref()), (Some("blocked"), Some("permission prompt")));
        // A session that ended its turn with a question is idle: done, the question is in the report.
        let question = worker("blocked", Some("idle"), None);
        assert_eq!((question.state.as_deref(), question.waiting_for.as_deref()), (Some("done"), None));
        assert_eq!(worker("blocked", None, None).state.as_deref(), Some("done"));
        // The other states stay.
        assert_eq!(worker("working", Some("idle"), None).state.as_deref(), Some("working"));
        assert_eq!(worker("stopped", None, None).state.as_deref(), Some("stopped"));
    }

    #[test]
    fn an_idle_working_run_with_its_result_is_done() {
        let ended = |state: &str, status: Option<&str>, written: bool| {
            let mut worker = worker(state, status, None);
            worker.settle_turn_end(written, false);
            (worker.state, worker.held)
        };
        // Job 73d83b4a: the turn ended, the list kept working, the report of this run exists. Done,
        // and Claude Code still holds the session.
        assert_eq!(ended("working", Some("idle"), true), (Some("done".to_string()), true));
        // Idle without a result of this run: it stays working.
        assert_eq!(ended("working", Some("idle"), false).0.as_deref(), Some("working"));
        // A session that still runs, or runs a background command, stays working with a result too.
        for status in [Some("busy"), Some("shell"), None] {
            assert_eq!(ended("working", status, true).0.as_deref(), Some("working"), "{status:?}");
        }
        // A permission prompt stays blocked.
        assert_eq!(ended("blocked", Some("waiting"), true).0.as_deref(), Some("blocked"));
    }

    #[test]
    fn an_idle_working_run_without_its_result_has_no_turn() {
        let idle = |state: &str, status: Option<&str>, in_flight_done: Option<bool>| {
            let mut worker = worker(state, status, None);
            worker.settle_turn_end(false, false);
            worker.settle_idle(in_flight_done);
            (worker.state, worker.idle)
        };
        let working = Some("working".to_string());
        // Jobs 00f0f6fe and fbaaa9b2: working, idle, nothing in flight, no plan. Idle, and the state
        // stays working.
        assert_eq!(idle("working", Some("idle"), None), (working.clone(), true));
        assert_eq!(idle("working", Some("idle"), Some(true)), (working.clone(), true));
        // Background work in flight can go on by itself: still working.
        assert_eq!(idle("working", Some("idle"), Some(false)), (working.clone(), false));
        // A session that still runs, or runs a background command, is not idle.
        for status in [Some("busy"), Some("shell"), None] {
            assert_eq!(idle("working", status, None), (working.clone(), false), "{status:?}");
        }
        // A prompt or an ended run is not idle.
        assert!(!idle("blocked", Some("waiting"), None).1);
        assert!(!idle("done", Some("idle"), None).1);
        // A run whose result exists is done, not idle.
        let mut done = worker("working", Some("idle"), None);
        done.settle_turn_end(true, false);
        done.settle_idle(None);
        assert_eq!((done.state.as_deref(), done.idle), (Some("done"), false));
    }

    #[test]
    fn an_idle_working_run_with_a_later_result_is_done() {
        let ended = |state: &str, status: Option<&str>, later: bool| {
            let mut worker = worker(state, status, None);
            worker.settle_turn_end(false, later);
            (worker.state, worker.held)
        };
        assert_eq!(ended("working", Some("idle"), true), (Some("done".to_string()), true));
        assert_eq!(ended("working", Some("idle"), false).0.as_deref(), Some("working"));
        for status in [Some("busy"), Some("shell"), None] {
            assert_eq!(ended("working", status, true).0.as_deref(), Some("working"), "{status:?}");
        }
        assert_eq!(ended("blocked", Some("waiting"), true).0.as_deref(), Some("blocked"));
        assert!(from_later_run(Some(5002), Some(5000)));
        assert!(!from_later_run(Some(4999), Some(5000)));
        assert!(!from_later_run(Some(5002), None));
        assert!(!from_later_run(None, Some(5000)));
    }

    /// A worker as the list gives it, with a process when `pid` is set, after `settle`.
    fn listed(state: &str, status: Option<&str>, pid: Option<u32>) -> Worker {
        let mut json = serde_json::json!({ "id": "w-1", "kind": "background", "state": state });
        if let Some(status) = status {
            json["status"] = status.into();
        }
        if let Some(pid) = pid {
            json["pid"] = pid.into();
        }
        let mut worker: Worker = serde_json::from_value(json).unwrap();
        worker.settle();
        worker
    }

    #[test]
    fn a_held_session_is_known_after_settle() {
        // The four old sessions of this machine (2026-11-12): raw blocked, no status, no process.
        // Settled they are done, but Claude Code still holds them.
        let old = listed("blocked", None, None);
        assert_eq!((old.state.as_deref(), old.held), (Some("done"), true));
        let question = listed("blocked", Some("idle"), None);
        assert_eq!((question.state.as_deref(), question.held), (Some("done"), true));
        // A permission prompt: held and still blocked.
        let prompt = listed("blocked", Some("waiting"), None);
        assert_eq!((prompt.state.as_deref(), prompt.held), (Some("blocked"), true));
        // A turn that ended while the process runs on (overview-drag-cards [work]): done and held.
        let process = listed("done", Some("idle"), Some(42820));
        assert_eq!((process.state.as_deref(), process.held, process.pid), (Some("done"), true, Some(42820)));
        assert!(listed("working", None, None).held);
        // Gone: nothing to end.
        for state in ["done", "failed", "stopped"] {
            assert!(!listed(state, None, None).held, "{state}");
        }
    }

    #[test]
    fn end_session_refuses_a_bad_id_before_any_command() {
        for id in ["", "a b", "x&calc", "../x", "id;rm"] {
            assert!(check_session_id(id).is_err(), "{id}");
            let error = end_session(id.to_string()).unwrap_err();
            assert!(error.starts_with("invalid session id"), "{id}: {error}");
        }
        assert!(check_session_id("973fe72b").is_ok());
        assert!(check_session_id("973fe72b-902a-4267").is_ok());
    }

    /// The last screen of `claude logs 76547e4f` (Claude Code 2.1.319, 2026-11-23): a background
    /// session in the default permission mode at the prompt of a Bash command, 200 columns wide.
    /// This mode shows no countdown; the full capture is in the proof folder of the ticket.
    const SCREEN: &str = "\
        \x1b[H\x1b[K\x1b[38;2;215;119;87m\r\n\
        \x20▐\x1b[48;2;0;0;0m▛███▛█\x1b[m   \x1b[1mClaude Code\x1b[22m \x1b[38;2;153;153;153mv2.1.319\x1b[K\x1b[38;2;215;119;87m\r\n\
        ▝▜\x1b[48;2;0;0;0m█████\x1b[49m█▀  \x1b[38;2;153;153;153mHaiku 5.5 · Claude Ultra\x1b[K\x1b[38;2;215;119;87m\r\n\
        \x20▝▝   ▝▝   \x1b[38;2;153;153;153mD:\\dev_projects\\dispatch\\src-tauri\\target\\perm-proof\\proj · \x1b[38;2;78;186;101m/rc\x1b[m\x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\x1b[38;2;153;153;153m\x1b[48;2;55;55;55m\r\n\
        ❯ \x1b[38;2;255;255;255mRun exactly this one Bash command and nothing else: echo hello > note.txt . Then end your turn.                                                                                                       \x1b[m\r\n\
        \x1b[K\x1b[38;2;153;153;153m\r\n\
        ● \x1b[mRunning \x1b[1m1\x1b[22m shell command…                                                                                                                                                                              \x1b[38;2;153;153;153m  ⎿  $ echo hello > note.txt\x1b[K\x1b[m\r\n\
        \x1b[K\x1b[38;2;177;185;249m\r\n\
        ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────\x1b[m \x1b[38;2;177;185;249m\x1b[1mBash command\x1b[m                                                                                                                                                                                            \x1b[1mTip: auto mode handles these prompts for you — choose \"switch to auto mode\" below\x1b[22m\x1b[K\r\n\
        \x20\x1b[38;2;153;153;153mWrite hello into note.txt                                                                                                                                                                              \x1b[38;2;80;80;80m╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌\x1b[m echo hello > note.txt\x1b[K\x1b[38;2;80;80;80m\r\n\
        ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌\x1b[m Do you want to proceed?\x1b[K\r\n\
        \x20\x1b[38;2;177;185;249m❯ \x1b[38;2;153;153;153m1. \x1b[38;2;177;185;249mYes\x1b[K\x1b[m\r\n\
        \x20  \x1b[38;2;153;153;153m2. \x1b[mYes, and always allow access to \x1b[1mD:\\dev_projects\\dispatch\\src-tauri\\target\\perm-proof\\proj\x1b[22m from this project\x1b[K\r\n\
        \x20  \x1b[38;2;153;153;153m3. \x1b[mYes, and switch to auto mode \x1b[38;2;153;153;153m· auto mode handles these prompts for you\x1b[K\x1b[m\r\n\
        \x20  \x1b[38;2;153;153;153m4. \x1b[mNo\x1b[K\r\n\
        \x1b[K\r\n\
        \x20\x1b[38;2;153;153;153mEsc to cancel · Tab to amend\x1b[K\x1b[m\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x1b[K\r\n\
        \x20                                                                                                                                                                                                       \r\n\
        \x1b[K\r\n\
        \x20                                                                                                                                                                                                       \x1b[38;2;136;136;136m───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────── perm-proof-1 ─\x1b[m";

    /// The words of the countdown as the ticket quotes them from `claude logs` of a work run in auto mode.
    const COUNTDOWN: &str = " Claude Code will automatically block this request in 0:41";

    fn prompt(tool: &str, command: &str, reason: Option<&str>, seconds_left: Option<u32>) -> Option<WorkerPrompt> {
        Some(WorkerPrompt { tool: tool.to_string(), command: command.to_string(), reason: reason.map(str::to_string), seconds_left })
    }

    #[test]
    fn permission_prompt_reads_the_captured_screen() {
        assert_eq!(permission_prompt(SCREEN), prompt("Bash command", "echo hello > note.txt", Some("Write hello into note.txt"), None));
    }

    #[test]
    fn permission_prompt_reads_the_countdown_in_the_box_and_under_the_options() {
        let in_box = SCREEN.replace(" Do you want to proceed?", &format!("{COUNTDOWN}\r\n Do you want to proceed?"));
        assert_eq!(permission_prompt(&in_box), prompt("Bash command", "echo hello > note.txt", Some("Write hello into note.txt"), Some(41)));
        let below = SCREEN.replace(" \x1b[38;2;153;153;153mEsc to cancel", " Claude Code will automatically block this request in 1:05\r\n Esc to cancel");
        assert_eq!(permission_prompt(&below).and_then(|found| found.seconds_left), Some(65));
    }

    #[test]
    fn permission_prompt_is_none_without_a_prompt_box() {
        assert_eq!(permission_prompt(""), None);
        let before_box = &SCREEN[..SCREEN.find("Bash command\x1b[m").unwrap()];
        assert_eq!(permission_prompt(before_box), None);
        assert_eq!(permission_prompt("Do you want to proceed?"), None);
    }

    #[test]
    fn permission_prompt_reads_the_last_box_of_the_output() {
        let later = SCREEN.replace("echo hello > note.txt", "echo bye > other.txt");
        assert_eq!(permission_prompt(&format!("{SCREEN}{later}")).map(|found| found.command), Some("echo bye > other.txt".to_string()));
    }

    #[test]
    fn permission_prompt_without_dashed_rules_takes_every_line_as_the_command() {
        let screen = format!("{}\r\n Edit file\r\n  note.txt\r\n  + hello\r\n Do you want to make this edit to note.txt?\r\n", "─".repeat(40));
        assert_eq!(permission_prompt(&screen), prompt("Edit file", "note.txt\n+ hello", None, None));
    }

    /// A scratch folder of a test, empty at the start.
    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("dispatch-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The worker list asks only the chat folders that hold a folder of the session (ticket
    /// remove-the-cause-of-the-bursts-that-the).
    #[test]
    fn count_agents_asks_only_the_folders_of_the_session() {
        let projects = scratch("agents");
        let session = "5e55-a1";
        std::fs::create_dir_all(projects.join("a--first").join("other-session")).unwrap();
        let agents = projects.join("b--second").join(session).join("subagents");
        std::fs::create_dir_all(&agents).unwrap();
        std::fs::write(agents.join("agent-1.jsonl"), "{}\n").unwrap();
        std::fs::write(agents.join("agent-2.jsonl"), "{}\n").unwrap();
        std::fs::write(agents.join("notes.txt"), "not an agent").unwrap();
        let folders = crate::core::flow::session_folders(&projects);
        assert_eq!(folders.get(session), Some(&vec![projects.join("b--second")]));
        // Both agents wrote just now: both are active.
        assert_eq!(count_agents(&folders, session), (2, 2));
        // No folder of the session: nothing, and no folder is asked.
        assert_eq!(count_agents(&folders, "no-such-session"), (0, 0));
        assert_eq!(count_agents(&folders, "../b--second"), (0, 0));
        std::fs::remove_dir_all(&projects).unwrap();
    }

    #[test]
    fn a_kept_end_is_reused_until_the_entry_or_the_timeline_changes() {
        let claude = scratch("ended");
        let job = claude.join("jobs").join("e1");
        std::fs::create_dir_all(&job).unwrap();
        std::fs::write(job.join("timeline.jsonl"), "{\"at\":\"2026-12-11T10:00:00Z\",\"state\":\"done\"}\n").unwrap();
        let worker: Worker = serde_json::from_value(serde_json::json!({ "id": "e1", "state": "done" })).unwrap();
        let folders = std::collections::HashMap::new();
        let mut ended = EndedWorkers::default();
        let first = ended.facts(Some(&claude), &folders, &worker, "entry-1");
        assert_eq!(first.0.as_ref().map(|(at, _)| at.as_str()), Some("2026-12-11T10:00:00Z"));
        // The same entry and timeline: the kept end, even when the kept text differs from the file.
        ended.0.get_mut("e1").unwrap().end = Some(("kept".to_string(), None));
        assert_eq!(ended.facts(Some(&claude), &folders, &worker, "entry-1").0.map(|(at, _)| at), Some("kept".to_string()));
        // A changed entry reads the timeline again.
        assert_eq!(ended.facts(Some(&claude), &folders, &worker, "entry-2").0.map(|(at, _)| at), Some("2026-12-11T10:00:00Z".to_string()));
        // A changed timeline (a follow-up that started and ended between two calls) reads it again.
        std::fs::write(job.join("timeline.jsonl"), "{\"at\":\"2026-12-11T10:00:00Z\",\"state\":\"done\"}\n{\"at\":\"2026-12-11T11:00:00Z\",\"state\":\"done\"}\n").unwrap();
        assert_eq!(ended.facts(Some(&claude), &folders, &worker, "entry-2").0.map(|(at, _)| at), Some("2026-12-11T11:00:00Z".to_string()));
        // An id that left the list goes.
        ended.keep_only(["other"].into_iter().collect());
        assert!(ended.0.is_empty());
        std::fs::remove_dir_all(&claude).unwrap();
    }

    /// The memory record of the host (ticket measure-the-memory-of-the-host-and-name): a filled
    /// list gives its entries and bytes.
    #[test]
    fn kept_size_of_the_ended_workers_and_the_report_states() {
        let empty = super::ended_workers_size(&EndedWorkers::default());
        assert_eq!((empty.entries, empty.bytes), (0, 0));
        let mut ended = EndedWorkers::default();
        ended.0.insert("e1".to_string(), super::EndedFacts { entry: "entry".to_string(), end: Some(("2026-12-11T10:00:00Z".to_string(), None)), ..Default::default() });
        let size = super::ended_workers_size(&ended);
        assert_eq!((size.name, size.entries), ("ended_workers", 1));
        assert!(size.bytes > 0);
        let mut reports = ReportStates::default();
        reports.0.insert(std::path::PathBuf::from("r.md"), (((std::time::SystemTime::UNIX_EPOCH, 1), None), Some("done".to_string())));
        let size = super::report_states_size(&reports);
        assert_eq!((size.name, size.entries), ("report_states", 1));
        assert!(size.bytes > 0);
    }

    #[test]
    fn the_folder_list_gives_the_time_and_length_of_the_file() {
        let dir = scratch("listed");
        std::fs::write(dir.join("t-1.md"), "state: done\n").unwrap();
        std::fs::write(dir.join("t-1.txt"), "not a plan").unwrap();
        let files = listed_files(&dir);
        let meta = std::fs::metadata(dir.join("t-1.md")).unwrap();
        assert_eq!(files.get("t-1.md"), Some(&(meta.modified().unwrap(), meta.len())));
        assert_eq!(files.len(), 1);
        assert!(listed_files(&dir.join("missing")).is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_report_state_is_read_again_after_the_report_changed() {
        let dir = scratch("report-state");
        let path = dir.join("t-1.md");
        std::fs::write(&path, "state: needs-decision\nneeds: decision\nfiles: none\nplan: p.md\n").unwrap();
        let stamp = |files: &std::collections::HashMap<String, FileStamp>| files.get("t-1.md").copied();
        let mut reports = ReportStates::default();
        assert_eq!(reports.state(&path, stamp(&listed_files(&dir)), None).as_deref(), Some("needs-decision"));
        // The same stamp gives the kept state.
        reports.0.get_mut(&path).unwrap().1 = Some("kept".to_string());
        assert_eq!(reports.state(&path, stamp(&listed_files(&dir)), None).as_deref(), Some("kept"));
        // A changed report (another length) is read again.
        std::fs::write(&path, "state: done\nneeds: nothing\nfiles: none\nplan: p.md\n").unwrap();
        assert_eq!(reports.state(&path, stamp(&listed_files(&dir)), None).as_deref(), Some("done"));
        // A facts file of this report (ticket dispatch-reads-the-facts-of-a-task-from) came: its state
        // counts, also when the report did not change.
        crate::core::pipeline::tests::write_facts(&path, "waiting", "merge");
        let files = listed_files(&dir);
        assert!(files.contains_key("t-1.facts"));
        assert_eq!(reports.state(&path, stamp(&files), files.get("t-1.facts").copied()).as_deref(), Some("waiting"));
        // No file: no state, and nothing kept.
        assert_eq!(reports.state(&path, None, None), None);
        assert!(reports.0.is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_facts_of_a_closed_transcript_from_the_folder_list_equal_the_file() {
        let dir = scratch("transcript-facts");
        std::fs::write(dir.join("s-1.jsonl"), "{\"type\":\"user\"}\n").unwrap();
        let entry = std::fs::read_dir(&dir).unwrap().flatten().next().unwrap();
        let listed = transcript_facts(&entry, false).unwrap();
        assert_eq!(listed.1, 16);
        assert_eq!(listed, transcript_facts(&entry, true).unwrap());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    thread_local! {
        /// The marks of the parts of the worker list while `load_of_the_worker_list` records: the
        /// name of each part and the operations of this process at its start.
        static PART_MARKS: std::cell::RefCell<Option<Vec<(&'static str, u64)>>> = const { std::cell::RefCell::new(None) };
        /// The id and the reason of `quiet_rule` of each worker at the last call on this thread.
        static REASONS: std::cell::RefCell<Vec<(String, &'static str)>> = const { std::cell::RefCell::new(Vec::new()) };
    }

    /// Keeps the reasons of `quiet_rule` of the last call on this thread.
    pub(super) fn note_reasons(reasons: Vec<(String, &'static str)>) {
        REASONS.with(|known| *known.borrow_mut() = reasons);
    }

    /// The reason of `quiet_rule` for the worker `id` at the last call on this thread.
    fn reason_of(id: &str) -> Option<&'static str> {
        REASONS.with(|known| known.borrow().iter().find(|(known, _)| known == id).map(|(_, why)| *why))
    }

    /// The reasons of `quiet_rule` of the last call on this thread.
    #[cfg(windows)]
    fn reasons() -> Vec<(String, &'static str)> {
        REASONS.with(|known| known.borrow().clone())
    }

    /// A scratch `.claude` folder and a scratch project for the worker list, with its own kept maps
    /// and its own time. The time starts 3 minutes after the clock: a timeline written now is not young.
    struct Bench {
        root: std::path::PathBuf,
        claude: std::path::PathBuf,
        project: std::path::PathBuf,
        ended: EndedWorkers,
        reports: ReportStates,
        now: std::time::SystemTime,
    }

    impl Bench {
        fn new(name: &str) -> Bench {
            let root = scratch(name);
            let (claude, project) = (root.join(".claude"), root.join("project"));
            std::fs::create_dir_all(claude.join("projects")).unwrap();
            std::fs::create_dir_all(project.join(".dispatch").join("plans")).unwrap();
            let now = std::time::SystemTime::now() + std::time::Duration::from_secs(180);
            Bench { root, claude, project, ended: EndedWorkers::default(), reports: ReportStates::default(), now }
        }

        /// An entry of `claude agents` in the scratch project.
        fn entry(&self, id: &str, name: &str, state: &str, started_at: u64) -> serde_json::Value {
            serde_json::json!({ "id": id, "kind": "background", "name": name, "cwd": self.project.to_string_lossy(), "sessionId": format!("{id}-s"), "startedAt": started_at, "state": state })
        }

        /// Six ended workers without files whose ids sort before the others: the slow round takes
        /// them first while their checks are as old as the others.
        fn fillers() -> Vec<serde_json::Value> {
            (1..=6).map(|n| serde_json::json!({ "id": format!("a{n}"), "kind": "background", "state": "done" })).collect()
        }

        fn job(&self, id: &str) -> std::path::PathBuf {
            let job = self.claude.join("jobs").join(id);
            std::fs::create_dir_all(&job).unwrap();
            job
        }

        /// Adds a line to the timeline of the job `id`.
        fn step(&self, id: &str, at: &str, state: &str) {
            use std::io::Write;
            let mut file = std::fs::OpenOptions::new().create(true).append(true).open(self.job(id).join("timeline.jsonl")).unwrap();
            writeln!(file, "{{\"at\":\"{at}\",\"state\":\"{state}\"}}").unwrap();
        }

        /// Adds an agent file to the session of the job `id`.
        fn agent(&self, id: &str, n: u32) {
            let dir = self.claude.join("projects").join("p--one").join(format!("{id}-s")).join("subagents");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join(format!("agent-{n}.jsonl")), "{}\n").unwrap();
        }

        /// Writes the state file of the job `id` with these numbers and kinds in flight. With `tasks`
        /// above 0 it names the open command `npm run visual`.
        fn flight(&self, id: &str, tasks: u64, queued: u64, kinds: &[&str]) {
            let started = self.now.duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64 - 5 * 60_000;
            let fan = if tasks > 0 { serde_json::json!([{ "id": "bpoosqvm5", "kind": "shell", "label": "npm run visual", "startedAt": started }]) } else { serde_json::json!([]) };
            let state = serde_json::json!({ "state": "blocked", "inFlight": { "tasks": tasks, "queued": queued, "kinds": kinds }, "fan": fan });
            std::fs::write(self.job(id).join("state.json"), state.to_string()).unwrap();
        }

        /// The empty transcript of the job `id`.
        fn transcript(&self, id: &str) {
            let file = self.claude.join("projects").join("p--one").join(format!("{id}-s.jsonl"));
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "{}\n").unwrap();
        }

        fn report(&self, ticket: &str, state: &str) {
            std::fs::write(self.project.join(".dispatch").join(format!("{ticket}.md")), format!("state: {state}\nneeds: nothing\nfiles: none\nplan: p.md\n")).unwrap();
        }

        /// One call `seconds` after the last one.
        fn call(&mut self, seconds: u64, sessions: &[serde_json::Value]) -> Vec<Worker> {
            self.now += std::time::Duration::from_secs(seconds);
            super::workers_of(sessions.to_vec(), Some(&self.claude), &mut self.ended, &mut self.reports, self.now)
        }

        /// Calls each 50 s until the fresh time of 2 minutes is over.
        fn wait_fresh(&mut self, sessions: &[serde_json::Value]) -> Vec<Worker> {
            self.call(50, sessions);
            self.call(50, sessions);
            self.call(50, sessions)
        }
    }

    impl Drop for Bench {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn find<'a>(workers: &'a [Worker], id: &str) -> &'a Worker {
        workers.iter().find(|worker| worker.id == id).unwrap()
    }

    fn end_of(workers: &[Worker], id: &str) -> Option<String> {
        find(workers, id).ended_at.clone()
    }

    /// A worker that ends is read at each call in its fresh time (ticket
    /// the-worker-list-does-no-work-for-ended).
    #[test]
    fn a_worker_that_ends_is_read_until_its_fresh_time_is_over() {
        let mut bench = Bench::new("quiet-ends");
        let working = vec![bench.entry("w1", "t-1 [work]", "working", 1000)];
        bench.call(0, &working);
        assert_eq!(reason_of("w1"), Some("live"));
        bench.step("w1", "2026-12-11T10:00:00Z", "done");
        let done = vec![bench.entry("w1", "t-1 [work]", "done", 1000)];
        assert_eq!(end_of(&bench.call(5, &done), "w1").as_deref(), Some("2026-12-11T10:00:00Z"));
        assert_eq!(reason_of("w1"), Some("new"));
        // A line added in the fresh time gives the new end at the next call.
        bench.step("w1", "2026-12-11T10:05:00Z", "done");
        assert_eq!(end_of(&bench.call(5, &done), "w1").as_deref(), Some("2026-12-11T10:05:00Z"));
        assert_eq!(reason_of("w1"), Some("fresh"));
        assert_eq!(end_of(&bench.wait_fresh(&done), "w1").as_deref(), Some("2026-12-11T10:05:00Z"));
        assert_eq!(reason_of("w1"), Some("quiet"));
    }

    /// Ticket a-run-keeps-its-work-folder-while-its: a run that Claude Code marks blocked while its
    /// background command runs works on, with the state that the worker script gives it.
    #[test]
    fn a_blocked_run_with_a_command_in_flight_works() {
        let mut bench = Bench::new("blocked-in-flight");
        bench.transcript("c1");
        let entry = |bench: &Bench, state: &str, status: Option<&str>| {
            let mut entry = bench.entry("c1", "t-1 [work]", state, 1000);
            if let Some(status) = status {
                entry["status"] = serde_json::json!(status);
            }
            entry
        };
        let report = bench.project.join(".dispatch").join("t-1.md");
        let mut wrong = Vec::new();
        for case in crate::core::claude::WAITING_RUNS {
            bench.flight("c1", case.tasks, case.queued, case.kinds);
            if case.old {
                let file = std::fs::File::options().write(true).open(bench.job("c1").join("state.json")).unwrap();
                file.set_modified(std::time::SystemTime::now() - Duration::from_secs(3600)).unwrap();
            }
            if case.report {
                bench.report("t-1", "done");
            }
            let sessions = [entry(&bench, case.state, case.status)];
            let workers = bench.call(5, &sessions);
            let _ = std::fs::remove_file(&report);
            let state = find(&workers, "c1").state.clone().unwrap_or_default();
            if state != case.expected {
                wrong.push(format!("{} {:?} report {} tasks {} queued {} {:?} old {}: {state}, not {}", case.state, case.status, case.report, case.tasks, case.queued, case.kinds, case.old, case.expected));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));

        // The card names the command, and a report of this run ends nothing.
        let sessions = [entry(&bench, "blocked", Some("idle"))];
        bench.flight("c1", 1, 0, &["local_bash"]);
        for report in [false, true] {
            if report {
                bench.report("t-1", "needs-decision");
            }
            let workers = bench.call(5, &sessions);
            let worker = find(&workers, "c1");
            assert_eq!((worker.state.as_deref(), worker.idle, worker.held, worker.result), (Some("working"), false, true, None), "report: {report}");
            assert_eq!(worker.waits.as_ref().map(|wait| wait.command.as_str()), Some("npm run visual"), "report: {report}");
        }

        // The command has ended: the run is done, and the question of its report shows.
        bench.flight("c1", 0, 0, &[]);
        let workers = bench.call(5, &sessions);
        let worker = find(&workers, "c1");
        assert_eq!((worker.state.as_deref(), worker.result, worker.report_state.as_deref()), (Some("done"), Some(true), Some("needs-decision")));

        // The result of a newer job of the same task ends the older run also while its numbers stay.
        bench.flight("c1", 1, 0, &["local_bash"]);
        let newer = bench.entry("c2", "t-1 [work]", "done", 2000);
        let workers = bench.call(5, &[sessions[0].clone(), newer]);
        assert_eq!((find(&workers, "c1").state.as_deref(), find(&workers, "c1").superseded), (Some("done"), true));
    }

    /// Ticket a-run-that-claude-code-marks-done-keeps: Claude Code marked a work run `done` from the
    /// words of its last message while its background command still runs. The run is not done.
    #[test]
    fn a_done_run_with_a_command_in_flight_works() {
        let mut bench = Bench::new("done-in-flight");
        bench.transcript("c1");
        let mut session = bench.entry("c1", "t-1 [work]", "done", 1000);
        session["status"] = serde_json::json!("busy");
        let sessions = [session];
        bench.flight("c1", 1, 0, &["local_bash"]);
        for report in [false, true] {
            if report {
                bench.report("t-1", "done");
            }
            let workers = bench.call(5, &sessions);
            let worker = find(&workers, "c1");
            assert_eq!((worker.state.as_deref(), worker.idle, worker.held, worker.result), (Some("working"), false, true, None), "report: {report}");
            assert_eq!(worker.waits.as_ref().map(|wait| wait.command.as_str()), Some("npm run visual"), "report: {report}");
        }

        // The command has ended: the run is done, and the state of its report shows.
        bench.flight("c1", 0, 0, &[]);
        let workers = bench.call(5, &sessions);
        let worker = find(&workers, "c1");
        assert_eq!((worker.state.as_deref(), worker.result, worker.report_state.as_deref()), (Some("done"), Some(true), Some("done")));

        // The result of a newer job of the same task ends the older run also while its command runs.
        bench.flight("c1", 1, 0, &["local_bash"]);
        let newer = bench.entry("c2", "t-1 [work]", "done", 2000);
        let workers = bench.call(5, &[sessions[0].clone(), newer]);
        assert_eq!((find(&workers, "c1").state.as_deref(), find(&workers, "c1").superseded), (Some("done"), true));

        // A plan run stays done: it uses no work folder.
        std::fs::write(bench.project.join(".dispatch").join("plans").join("t-2.md"), "# Plan\n").unwrap();
        bench.flight("c3", 1, 0, &["local_bash"]);
        let mut plan = bench.entry("c3", "t-2 [plan]", "done", 1000);
        plan["status"] = serde_json::json!("busy");
        let workers = bench.call(5, &[plan]);
        assert_eq!((find(&workers, "c3").state.as_deref(), find(&workers, "c3").result), (Some("done"), Some(true)));
    }

    /// Ticket the-window-shows-a-run-as-done-only-when: Claude Code left a run at `working` after its
    /// turn, its report is written and its background command still runs. The run is not done.
    #[test]
    fn a_run_with_a_report_and_a_command_in_flight_works() {
        let mut bench = Bench::new("report-in-flight");
        bench.transcript("c1");
        bench.report("t-1", "done");
        bench.flight("c1", 1, 0, &["local_bash"]);
        let mut session = bench.entry("c1", "t-1 [work]", "working", 1000);
        session["status"] = serde_json::json!("idle");
        let sessions = [session];
        let workers = bench.call(5, &sessions);
        let worker = find(&workers, "c1");
        assert_eq!((worker.state.as_deref(), worker.idle, worker.held, worker.result), (Some("working"), false, true, None));
        assert_eq!(worker.waits.as_ref().map(|wait| wait.command.as_str()), Some("npm run visual"));

        // The command has ended: the run is done, and the state of its report shows.
        bench.flight("c1", 0, 0, &[]);
        let workers = bench.call(5, &sessions);
        let worker = find(&workers, "c1");
        assert_eq!((worker.state.as_deref(), worker.result, worker.report_state.as_deref()), (Some("done"), Some(true), Some("done")));

        // The result of a newer job of the same task ends the older run also while its command runs.
        bench.flight("c1", 1, 0, &["local_bash"]);
        let newer = bench.entry("c2", "t-1 [work]", "done", 2000);
        let workers = bench.call(5, &[sessions[0].clone(), newer]);
        assert_eq!((find(&workers, "c1").state.as_deref(), find(&workers, "c1").superseded), (Some("done"), true));

        // A plan run with its plan is done at once: it uses no work folder.
        std::fs::write(bench.project.join(".dispatch").join("plans").join("t-2.md"), "# Plan\n").unwrap();
        bench.flight("c3", 1, 0, &["local_bash"]);
        let mut plan = bench.entry("c3", "t-2 [plan]", "working", 1000);
        plan["status"] = serde_json::json!("idle");
        let workers = bench.call(5, &[plan]);
        assert_eq!((find(&workers, "c3").state.as_deref(), find(&workers, "c3").result), (Some("done"), Some(true)));
    }

    #[test]
    fn a_quiet_worker_asks_no_file() {
        let mut bench = Bench::new("quiet-no-file");
        bench.step("zz", "2026-12-11T10:00:00Z", "done");
        bench.agent("zz", 1);
        bench.report("t-1", "done");
        let mut sessions = Bench::fillers();
        sessions.push(bench.entry("zz", "t-1 [work]", "done", 1000));
        let first = bench.call(0, &sessions);
        let worker = find(&first, "zz");
        assert_eq!((worker.ended_at.as_deref(), worker.agents, worker.result, worker.report_state.as_deref()), (Some("2026-12-11T10:00:00Z"), 1, Some(true), Some("done")));
        std::fs::remove_dir_all(bench.claude.join("jobs").join("zz")).unwrap();
        std::fs::remove_dir_all(bench.claude.join("projects").join("p--one")).unwrap();
        std::fs::remove_file(bench.project.join(".dispatch").join("t-1.md")).unwrap();
        // The slow round takes the six fillers: the worker asks no file and keeps every fact.
        let second = bench.call(5, &sessions);
        assert_eq!(reason_of("zz"), Some("quiet"));
        let worker = find(&second, "zz");
        assert_eq!((worker.ended_at.as_deref(), worker.agents, worker.agents_active, worker.result, worker.report_state.as_deref()), (Some("2026-12-11T10:00:00Z"), 1, 0, Some(true), Some("done")));
    }

    #[test]
    fn a_worker_that_continues_gives_its_new_end_and_agent_count() {
        let mut bench = Bench::new("quiet-continues");
        bench.step("zz", "2026-12-11T10:00:00Z", "done");
        bench.agent("zz", 1);
        let mut done = Bench::fillers();
        done.push(bench.entry("zz", "t-1 [work]", "done", 1000));
        bench.call(0, &done);
        bench.call(5, &done);
        assert_eq!(reason_of("zz"), Some("quiet"));
        let mut working = Bench::fillers();
        working.push(bench.entry("zz", "t-1 [work]", "working", 1000));
        bench.call(5, &working);
        assert_eq!(reason_of("zz"), Some("live"));
        bench.step("zz", "2026-12-11T11:00:00Z", "done");
        bench.agent("zz", 2);
        // The same entry text as before the follow-up.
        let workers = bench.call(5, &done);
        assert_eq!(reason_of("zz"), Some("new"));
        assert_eq!((end_of(&workers, "zz").as_deref(), find(&workers, "zz").agents), (Some("2026-12-11T11:00:00Z"), 2));
        // The end of the live state keeps it fresh.
        bench.call(5, &done);
        assert_eq!(reason_of("zz"), Some("fresh"));
    }

    #[test]
    fn a_late_crash_keeps_its_state_when_quiet() {
        let mut bench = Bench::new("quiet-late-crash");
        bench.step("c1", "2026-12-11T10:00:00Z", "blocked");
        bench.step("c2", "2026-12-11T10:00:00Z", "blocked");
        bench.report("t-1", "needs-decision");
        let blocked = vec![bench.entry("c1", "t-1 [work]", "blocked", 1000), bench.entry("c2", "t-2 [work]", "blocked", 1000)];
        let workers = bench.call(0, &blocked);
        assert_eq!(find(&workers, "c1").state.as_deref(), Some("done"));
        let failed = vec![bench.entry("c1", "t-1 [work]", "failed", 1000), bench.entry("c2", "t-2 [work]", "failed", 1000)];
        let workers = bench.call(5, &failed);
        assert_eq!(reason_of("c1"), Some("changed"));
        assert_eq!((find(&workers, "c1").state.as_deref(), find(&workers, "c2").state.as_deref()), (Some("done"), Some("failed")));
        let workers = bench.wait_fresh(&failed);
        assert_eq!((reason_of("c1"), reason_of("c2")), (Some("quiet"), Some("quiet")));
        assert_eq!((find(&workers, "c1").state.as_deref(), find(&workers, "c2").state.as_deref()), (Some("done"), Some("failed")));
        assert_eq!(find(&workers, "c1").report_state.as_deref(), Some("needs-decision"));
    }

    #[test]
    fn a_pending_worker_reads_its_state_file_at_each_call() {
        let mut bench = Bench::new("quiet-pending");
        bench.step("p1", "2026-12-11T10:00:00Z", "done");
        std::fs::write(bench.job("p1").join("state.json"), "{\"inFlight\":{\"tasks\":1,\"queued\":0}}").unwrap();
        let sessions = vec![bench.entry("p1", "t-3 [plan]", "done", 1000)];
        let workers = bench.wait_fresh(&sessions);
        assert_eq!(reason_of("p1"), Some("pending"));
        assert_eq!((find(&workers, "p1").result, find(&workers, "p1").finished), (Some(false), Some(false)));
        std::fs::write(bench.job("p1").join("state.json"), "{\"inFlight\":{\"tasks\":0,\"queued\":0},\"needs\":\"login required\"}").unwrap();
        let workers = bench.call(5, &sessions);
        assert_eq!(reason_of("p1"), Some("pending"));
        assert_eq!((find(&workers, "p1").finished, find(&workers, "p1").reason.as_deref()), (Some(true), Some("login required")));
    }

    #[test]
    fn a_new_job_of_the_same_name_makes_the_older_job_fresh() {
        let mut bench = Bench::new("quiet-later-job");
        bench.step("o1", "2026-12-11T10:00:00Z", "done");
        let older = bench.entry("o1", "t-4 [work]", "done", 1000);
        bench.call(0, std::slice::from_ref(&older));
        bench.call(5, std::slice::from_ref(&older));
        assert_eq!(reason_of("o1"), Some("quiet"));
        let both = vec![older.clone(), bench.entry("n1", "t-4 [work]", "working", 2000)];
        bench.call(5, &both);
        assert_eq!(reason_of("o1"), Some("changed"));
        // The new job is still live after the fresh time of the older one.
        bench.wait_fresh(&both);
        assert_eq!(reason_of("o1"), Some("later"));
        bench.step("n1", "2026-12-11T11:00:00Z", "done");
        let ended = vec![older, bench.entry("n1", "t-4 [work]", "done", 2000)];
        bench.call(5, &ended);
        assert_eq!((reason_of("n1"), reason_of("o1")), (Some("new"), Some("later")));
        bench.wait_fresh(&ended);
        assert_eq!((reason_of("n1"), reason_of("o1")), (Some("quiet"), Some("quiet")));
    }

    #[test]
    fn the_slow_round_takes_the_oldest_checks_six_per_call() {
        let mut bench = Bench::new("quiet-round");
        let mut sessions = Vec::new();
        for n in 1..=9 {
            let id = format!("w{n:02}");
            bench.step(&id, "2026-12-11T10:00:00Z", "done");
            sessions.push(bench.entry(&id, &id, "done", 1000 + n));
        }
        bench.step("w10", "2026-12-11T10:00:00Z", "done");
        sessions.push(bench.entry("w10", "t-5 [work]", "done", 1000));
        let first = bench.call(0, &sessions);
        assert_eq!(find(&first, "w10").result, Some(false));
        let checked = |bench: &Bench, id: &str| bench.ended.0[id].checked;
        let start = checked(&bench, "w01");
        bench.call(5, &sessions);
        // The six oldest checks by id: w01 to w06.
        let second = checked(&bench, "w01");
        assert!(second > start);
        assert_eq!((checked(&bench, "w06"), checked(&bench, "w07")), (second, start));
        bench.step("w05", "2026-12-11T11:00:00Z", "done");
        bench.step("w07", "2026-12-11T11:00:00Z", "done");
        bench.report("t-5", "done");
        let third = bench.call(5, &sessions);
        // w07 to w10, w01 and w02 are taken; w05 waits for the next call.
        assert_eq!((reason_of("w07"), reason_of("w10"), reason_of("w05"), reason_of("w03")), (Some("round"), Some("round"), Some("quiet"), Some("quiet")));
        assert_eq!((end_of(&third, "w07").as_deref(), end_of(&third, "w05").as_deref()), (Some("2026-12-11T11:00:00Z"), Some("2026-12-11T10:00:00Z")));
        assert_eq!((find(&third, "w10").result, find(&third, "w10").report_state.as_deref()), (Some(true), Some("done")));
        assert_eq!(checked(&bench, "w02"), checked(&bench, "w08"));
        let fourth = bench.call(5, &sessions);
        assert_eq!(reason_of("w05"), Some("round"));
        assert_eq!(end_of(&fourth, "w05").as_deref(), Some("2026-12-11T11:00:00Z"));
    }

    #[test]
    fn after_a_pause_every_record_is_read_again() {
        let mut bench = Bench::new("quiet-pause");
        bench.step("zz", "2026-12-11T10:00:00Z", "done");
        let mut sessions = Bench::fillers();
        sessions.push(bench.entry("zz", "t-1 [work]", "done", 1000));
        bench.call(0, &sessions);
        std::fs::remove_dir_all(bench.claude.join("jobs").join("zz")).unwrap();
        assert_eq!(end_of(&bench.call(5, &sessions), "zz").as_deref(), Some("2026-12-11T10:00:00Z"));
        assert_eq!(reason_of("zz"), Some("quiet"));
        // More than 60 s without a call.
        assert_eq!(end_of(&bench.call(61, &sessions), "zz"), None);
        assert_eq!(reason_of("zz"), Some("new"));
    }

    #[test]
    fn a_changed_entry_reads_again_and_a_gone_id_loses_its_record() {
        let mut bench = Bench::new("quiet-entry");
        bench.step("zz", "2026-12-11T10:00:00Z", "done");
        let mut sessions = Bench::fillers();
        sessions.push(bench.entry("zz", "t-1 [work]", "done", 1000));
        bench.call(0, &sessions);
        std::fs::remove_dir_all(bench.claude.join("jobs").join("zz")).unwrap();
        bench.call(5, &sessions);
        assert_eq!(reason_of("zz"), Some("quiet"));
        let mut changed = sessions.clone();
        changed.last_mut().unwrap()["status"] = serde_json::json!("idle");
        assert_eq!(end_of(&bench.call(5, &changed), "zz"), None);
        assert_eq!(reason_of("zz"), Some("changed"));
        bench.call(5, &Bench::fillers());
        assert!(!bench.ended.0.contains_key("zz"));
    }

    /// Records the start of a part of the worker list for `load_of_the_worker_list`: nothing while
    /// that test does not record, and nothing outside Windows.
    pub(super) fn part_mark(name: &'static str) {
        #[cfg(windows)]
        PART_MARKS.with(|marks| {
            if let Some(marks) = marks.borrow_mut().as_mut() {
                marks.push((name, io_operations()));
            }
        });
        #[cfg(not(windows))]
        let _ = name;
    }

    /// The other I/O operations of this process so far (opens, queries, folder lists).
    #[cfg(windows)]
    fn io_operations() -> u64 {
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessIoCounters, IO_COUNTERS};
        let mut counters = IO_COUNTERS { ReadOperationCount: 0, WriteOperationCount: 0, OtherOperationCount: 0, ReadTransferCount: 0, WriteTransferCount: 0, OtherTransferCount: 0 };
        // SAFETY: the handle of the own process needs no close, and the struct lives for the call.
        unsafe { GetProcessIoCounters(GetCurrentProcess(), &mut counters) };
        counters.OtherOperationCount
    }

    /// One call of the worker list on `sessions` with the kept maps: the workers, the operations of
    /// the call and the operations of each part.
    #[cfg(windows)]
    fn measured_call(sessions: &[serde_json::Value], claude: &std::path::Path, ended: &mut EndedWorkers, reports: &mut ReportStates) -> (Vec<Worker>, u64, Vec<(&'static str, u64)>) {
        let sessions = sessions.to_vec();
        PART_MARKS.with(|marks| *marks.borrow_mut() = Some(Vec::new()));
        let first = io_operations();
        let workers = super::workers_of(sessions, Some(claude), ended, reports, std::time::SystemTime::now());
        part_mark("end");
        let end = io_operations();
        let marks = PART_MARKS.with(|marks| marks.borrow_mut().take()).unwrap_or_default();
        let mut parts: Vec<(&'static str, u64)> = Vec::new();
        for pair in marks.windows(2) {
            let ops = pair[1].1 - pair[0].1;
            match parts.iter_mut().find(|(name, _)| *name == pair[0].0) {
                Some(part) => part.1 += ops,
                None => parts.push((pair[0].0, ops)),
            }
        }
        (workers, end - first, parts)
    }

    /// The mean operations of a call of the worker list on `sessions` with new kept maps: one first
    /// pass, then 3 passes. Each pass waits 2.1 s, so it has one refresh of the transcript index, as a
    /// call of the window has. Gives the mean, the mean of each part, whether the parts add up to the
    /// operations, and the kept maps after the passes.
    #[cfg(windows)]
    fn measure_list(sessions: &[serde_json::Value], claude: &std::path::Path) -> (u64, Vec<(&'static str, u64)>, bool, EndedWorkers, ReportStates) {
        let (mut ended, mut reports) = (EndedWorkers::default(), ReportStates::default());
        let wait = std::time::Duration::from_millis(2100);
        std::thread::sleep(wait);
        measured_call(sessions, claude, &mut ended, &mut reports);
        let (mut total, mut sum) = (0, Vec::<(&'static str, u64)>::new());
        for _ in 0..3 {
            std::thread::sleep(wait);
            let (_, ops, parts) = measured_call(sessions, claude, &mut ended, &mut reports);
            total += ops;
            for (name, ops) in parts {
                match sum.iter_mut().find(|(known, _)| *known == name) {
                    Some(part) => part.1 += ops,
                    None => sum.push((name, ops)),
                }
            }
        }
        let matches = sum.iter().map(|(_, ops)| ops).sum::<u64>() == total;
        (total / 3, sum.into_iter().map(|(name, ops)| (name, ops / 3)).collect(), matches, ended, reports)
    }

    /// Whether an entry of `claude agents` is a worker that runs after `settle`.
    #[cfg(windows)]
    fn live_entry(session: &serde_json::Value) -> bool {
        let field = |name: &str| session.get(name).and_then(serde_json::Value::as_str);
        field("state") == Some("working") || (field("state") == Some("blocked") && field("status") == Some("waiting"))
    }

    /// The measuring test of measure-worker-list.ps1 (ticket the-worker-list-does-no-work-for-ended):
    /// the operations of a call of the worker list on the saved list `DISPATCH_LOAD_AGENTS`, with
    /// the real `%USERPROFILE%\.claude` and the real project folders, against the same list with
    /// only the live entries. It writes nothing there.
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn load_of_the_worker_list() {
        let Some(path) = std::env::var_os("DISPATCH_LOAD_AGENTS") else {
            println!("DISPATCH_LOAD_AGENTS names no list: nothing measured");
            return;
        };
        let sessions: Vec<serde_json::Value> = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let claude = std::path::PathBuf::from(std::env::var_os("USERPROFILE").unwrap()).join(".claude");
        // The app refreshes the transcript index at most every 2 s; the other tests take zero.
        crate::core::flow::INDEX_REFRESH_MS.store(2000, std::sync::atomic::Ordering::Relaxed);
        let workers = sessions.iter().filter(|session| session.get("kind").is_some_and(|kind| kind != "interactive")).count();
        let live: Vec<serde_json::Value> = sessions.iter().filter(|session| session.get("kind").is_some_and(|kind| kind != "interactive") && live_entry(session)).cloned().collect();
        println!("ended_entries: {}", workers - live.len());
        println!("live_entries: {}", live.len());
        let all = measure_list(&sessions, &claude);
        let only_live = measure_list(&live, &claude);
        println!("ops_per_call_all: {}", all.0);
        println!("ops_per_call_live_only: {}", only_live.0);
        println!("difference: {}", all.0 as i64 - only_live.0 as i64);
        for (name, ops) in &all.1 {
            println!("part_ops: {name}: {ops}");
        }
        for (name, ops) in &only_live.1 {
            println!("part_ops_live_only: {name}: {ops}");
        }
        println!("parts_sum_match: {}", if all.2 && only_live.2 { "True" } else { "False" });
        // One more call with the kept maps of the whole list gives the reasons of each worker; a call
        // with new maps right after it is the full read of the same time.
        let (mut ended, mut reports) = (all.3, all.4);
        std::thread::sleep(std::time::Duration::from_millis(2100));
        let (kept, _, _) = measured_call(&sessions, &claude, &mut ended, &mut reports);
        let why = reasons();
        let (full, _, _) = measured_call(&sessions, &claude, &mut EndedWorkers::default(), &mut ReportStates::default());
        let differ: Vec<String> = kept
            .iter()
            .zip(&full)
            .filter(|(kept, full)| serde_json::to_value(kept).unwrap() != serde_json::to_value(full).unwrap())
            .map(|(kept, _)| kept.id.clone())
            .collect();
        println!("facts_differ: {}", differ.len());
        for id in &differ {
            println!("facts_differ_id: {id}");
        }
        let quiet: std::collections::HashSet<&str> = why.iter().filter(|(_, why)| *why == "quiet").map(|(id, _)| id.as_str()).collect();
        let pending: Vec<&str> = why.iter().filter(|(_, why)| *why == "pending").map(|(id, _)| id.as_str()).collect();
        let fresh: Vec<String> = why.iter().filter(|(_, why)| !matches!(*why, "quiet" | "pending" | "live")).map(|(id, why)| format!("{id} ({why})")).collect();
        println!("quiet_ended: {}", quiet.len());
        println!("fresh_ended: {}", fresh.len());
        for id in &fresh {
            println!("fresh_ended_id: {id}");
        }
        println!("pending_ended: {}", pending.len());
        for id in &pending {
            println!("pending_ended_id: {id}");
        }
        // The list without the quiet workers.
        let loud: Vec<serde_json::Value> = sessions.iter().filter(|session| !session.get("id").and_then(serde_json::Value::as_str).is_some_and(|id| quiet.contains(id))).cloned().collect();
        let without_quiet = measure_list(&loud, &claude);
        println!("ops_per_call_without_quiet: {}", without_quiet.0);
        println!("quiet_cost: {}", all.0 as i64 - without_quiet.0 as i64);
        crate::core::flow::INDEX_REFRESH_MS.store(0, std::sync::atomic::Ordering::Relaxed);
    }
}

/// The change time, the size and the start time of a transcript (milliseconds since the Unix epoch
/// and bytes). A closed transcript takes them from the folder list: on Windows that needs no call per
/// file (ticket remove-the-cause-of-the-bursts-that-the). NTFS can keep an old size and time in the
/// list while a writer holds the file open, so the transcript of a running session asks the file.
fn transcript_facts(file: &fs::DirEntry, running: bool) -> Option<(u64, u64, u64)> {
    let meta = if running { fs::metadata(file.path()) } else { file.metadata() }.ok()?;
    Some(facts_of(&meta))
}

/// The change time, the size and the start time of a file from its facts.
fn facts_of(meta: &fs::Metadata) -> (u64, u64, u64) {
    let millis = |time: std::io::Result<SystemTime>| time.ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok()).map_or(0, |time| time.as_millis() as u64);
    (millis(meta.modified()), meta.len(), millis(meta.created()))
}

/// The start time and the summary of a transcript with these facts: the kept ones while the change
/// time and the size are the same, else read again and kept.
fn kept_summary(files: &mut HashMap<PathBuf, (u64, u64, u64, Summary)>, path: &Path, (modified, len, created): (u64, u64, u64)) -> (u64, Summary) {
    let known = files.get(path).filter(|(time, size, _, _)| (*time, *size) == (modified, len));
    match known {
        Some((_, _, created, summary)) => (*created, summary.clone()),
        None => {
            let summary = read_summary(path, len);
            files.insert(path.to_path_buf(), (modified, len, created, summary.clone()));
            (created, summary)
        }
    }
}

/// The transcript of the session `id` in the kept entries.
fn kept_path_of(files: &HashMap<PathBuf, (u64, u64, u64, Summary)>, id: &str) -> Vec<PathBuf> {
    files.keys().filter(|path| path.file_stem().is_some_and(|stem| stem == id)).cloned().collect()
}

/// The Claude Code chats of this computer. Since ticket the-worker-list-and-the-chat-list-learn the
/// watch holds the Claude folders: the first call, a lost signal, the safety look and a `projects`
/// that is not watched list each chat folder (`full_chat_list`, the look of before). Each other
/// call asks only the chat files that had a signal, lists only the chat folders that got or lost a
/// file, reads the session files only after a signal in `sessions`, asks the transcript of each
/// running session, and builds the rows from the kept entries.
pub fn chat_list(core: &Core) -> Vec<Chat> {
    let Ok(home) = core.home_dir() else {
        return Vec::new();
    };
    // The chats that run, and the terminal of this app that holds each one.
    let shells: Vec<(String, u32)> = core
        .sessions
        .0
        .lock()
        .unwrap()
        .iter()
        .filter_map(|(id, session)| Some((id.clone(), session.pid?)))
        .collect();
    chat_list_of(&home.join(".claude"), &shells, &core.chat_cache)
}

/// The chat list of the `.claude` folder `claude`, with the terminals of this app and their shell
/// processes and the kept list. The lib tests call it with no `Core`.
fn chat_list_of(claude: &Path, shells: &[(String, u32)], chat_cache: &ChatCache) -> Vec<Chat> {
    let started = std::time::Instant::now();
    let claude = claude.to_path_buf();
    crate::core::watch::claude_start(&claude);
    let take = crate::core::watch::take_chats(&claude);
    let parents = parent_pids();
    let mut cache = chat_cache.0.lock().unwrap();
    let full = take.all || !cache.full;
    let read_sessions = full || take.sessions;
    if read_sessions {
        cache.sessions = running_sessions(&claude).into_iter().map(|(session, _)| (session.session_id, session.pid)).collect();
    }
    let running: HashMap<String, Option<String>> = cache
        .sessions
        .iter()
        .map(|(session_id, pid)| {
            let pane = shells
                .iter()
                .find(|(_, shell_pid)| is_descendant(&parents, *pid, *shell_pid))
                .map(|(id, _)| id.clone());
            (session_id.clone(), pane)
        })
        .collect();

    if full {
        let (chats, lists) = full_chat_list(&claude, &running, &mut cache);
        drop(cache);
        let reason = if take.all { "all" } else { "first" };
        crate::core::watch::note_claude(&claude, |counts| {
            counts.chat_full += 1;
            counts.chat_lists += lists;
        });
        crate::core::watch::log_claude(&claude, "chat_list", "read", reason, started.elapsed());
        return chats;
    }

    // Only what a mark names, and the transcript of each running session.
    let projects = claude.join("projects");
    let (mut lists, mut questions) = (0, 0);
    let mut listed: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
    for name in &take.folders {
        let dir = projects.join(name);
        if !listed.insert(dir.clone()) {
            continue;
        }
        lists += 1;
        let mut seen: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
        for file in fs::read_dir(&dir).into_iter().flatten().flatten() {
            let path = file.path();
            if path.extension().is_none_or(|ext| ext != "jsonl") {
                continue;
            }
            let Some(id) = path.file_stem().and_then(|stem| stem.to_str()) else { continue };
            let Some(facts) = transcript_facts(&file, running.contains_key(id)) else { continue };
            kept_summary(&mut cache.files, &path, facts);
            seen.insert(path);
        }
        cache.files.retain(|path, _| path.parent() != Some(dir.as_path()) || seen.contains(path));
    }
    let mut asked: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
    let marked = take.files.iter().map(|rest| projects.join(rest));
    let live: Vec<PathBuf> = running.keys().flat_map(|id| kept_path_of(&cache.files, id)).collect();
    for path in marked.chain(live) {
        if path.parent().is_some_and(|dir| listed.contains(dir)) || !asked.insert(path.clone()) {
            continue;
        }
        questions += 1;
        match fs::metadata(&path).ok().filter(|meta| meta.is_file()) {
            Some(meta) => {
                kept_summary(&mut cache.files, &path, facts_of(&meta));
            }
            None => {
                cache.files.remove(&path);
            }
        }
    }
    let chats = chats_of(&cache.files, &running);
    drop(cache);
    let memory = lists == 0 && take.files.is_empty() && !read_sessions;
    crate::core::watch::note_claude(&claude, |counts| {
        if memory {
            counts.chat_memory += 1;
        } else {
            counts.chat_small += 1;
        }
        counts.chat_lists += lists;
        counts.chat_files += questions;
    });
    crate::core::watch::log_claude(&claude, "chat_list", if memory { "memory" } else { "small" }, if memory { "none" } else { "signal" }, started.elapsed());
    chats
}

/// The rows of the kept entries, in the order of a full listing: the paths in order, then the
/// newest first.
fn chats_of(files: &HashMap<PathBuf, (u64, u64, u64, Summary)>, running: &HashMap<String, Option<String>>) -> Vec<Chat> {
    let mut paths: Vec<&PathBuf> = files.keys().collect();
    paths.sort();
    let mut chats = Vec::new();
    for path in paths {
        let (modified, _, created, summary) = &files[path];
        let Some((title, cwd)) = summary.clone() else { continue };
        let Some(id) = path.file_stem().and_then(|stem| stem.to_str()) else { continue };
        let pane = running.get(id);
        chats.push(Chat { id: id.to_string(), title, cwd, modified: *modified, created: *created, running: pane.is_some(), pane: pane.cloned().flatten() });
    }
    chats.sort_by(|a, b| b.modified.cmp(&a.modified));
    chats
}

/// The look of before the watch: lists each chat folder, with the kept summary of each file. The
/// entries of the files that left leave the kept list. Gives the rows and the folder lists.
fn full_chat_list(claude: &Path, running: &HashMap<String, Option<String>>, cache: &mut ChatMemory) -> (Vec<Chat>, u64) {
    let mut chats = Vec::new();
    let mut lists = 1;
    let mut seen: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
    let projects = fs::read_dir(claude.join("projects")).into_iter().flatten().flatten();
    for file in projects.flat_map(|dir| {
        lists += 1;
        fs::read_dir(dir.path()).into_iter().flatten().flatten()
    }) {
        let path = file.path();
        if path.extension().is_none_or(|ext| ext != "jsonl") {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|stem| stem.to_str()) else { continue };
        let Some(facts) = transcript_facts(&file, running.contains_key(id)) else { continue };
        let (created, summary) = kept_summary(&mut cache.files, &path, facts);
        seen.insert(path.clone());
        let Some((title, cwd)) = summary else { continue };
        let pane = running.get(id);
        chats.push(Chat {
            id: id.to_string(),
            title,
            cwd,
            modified: facts.0,
            created,
            running: pane.is_some(),
            pane: pane.cloned().flatten(),
        });
    }
    cache.files.retain(|path, _| seen.contains(path));
    (cache.full, cache.listed) = (true, Some(std::time::Instant::now()));
    chats.sort_by(|a, b| b.modified.cmp(&a.modified));
    (chats, lists)
}

/// The chat view reads only this many bytes from the end of a transcript at its first read.
const FIRST_READ_BYTES: u64 = 16 * 1024 * 1024;
/// The chat view shows a tool call as one short line.
const TOOL_TEXT_CHARS: usize = 160;

/// The tool with which Claude Code asks the user a question with options.
const QUESTION_TOOL: &str = "AskUserQuestion";

/// One message of a chat, for the Meeting room.
#[derive(Serialize)]
pub struct ChatItem {
    /// `user`, `assistant`, `tool`, `note`, `question` or `answer`.
    kind: &'static str,
    text: String,
    /// The id of the tool call, for a question and for its answer.
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    /// The questions of a `question` item, as Claude Code gives them to the tool.
    #[serde(skip_serializing_if = "Option::is_none")]
    questions: Option<Value>,
}

impl ChatItem {
    fn new(kind: &'static str, text: impl Into<String>) -> Self {
        ChatItem { kind, text: text.into(), id: None, questions: None }
    }
}

/// The reply of the `chat_view` command.
#[derive(Serialize)]
pub struct ChatView {
    /// The id of the chat that the items are from.
    chat: Option<String>,
    /// Claude Code has the chat open in the terminal of the pane.
    running: bool,
    /// The status of the session, for example `idle` or `busy`.
    status: Option<String>,
    items: Vec<ChatItem>,
    /// The position in the transcript at which the next read starts. `None` means no transcript.
    next: Option<u64>,
    /// The items are the chat from its start, not an addition to the items of the last reply.
    restart: bool,
}

/// One line of a transcript. Only the fields that the chat view needs.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatLine {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    is_sidechain: bool,
    #[serde(default)]
    is_meta: bool,
    #[serde(default)]
    is_compact_summary: bool,
    message: Option<ChatMessage>,
    /// The result of a tool call, as Claude Code keeps it. A question has `answers` here.
    tool_use_result: Option<Value>,
}

#[derive(Deserialize)]
struct ChatMessage {
    /// A text, or a list of parts.
    content: Value,
}

/// The text between `<tag>` and `</tag>`, and the text before and after that block.
fn split_block<'a>(text: &'a str, tag: &str) -> Option<(&'a str, &'a str, &'a str)> {
    let (open, close) = (format!("<{tag}>"), format!("</{tag}>"));
    let start = text.find(&open)?;
    let end = start + text[start..].find(&close)?;
    Some((&text[..start], &text[start + open.len()..end], &text[end + close.len()..]))
}

/// Makes the item for a message of the user. Claude Code also writes its own data as such messages.
fn user_item(text: &str) -> Option<ChatItem> {
    let note = |text: &str| Some(ChatItem::new("note", text.trim()));
    // A system reminder is for Claude, not for the user.
    let mut text = text.to_string();
    while let Some((before, _, after)) = split_block(&text, "system-reminder") {
        text = format!("{before}{after}");
    }
    let text = text.trim();
    if let Some((_, notification, _)) = split_block(text, "task-notification") {
        return match split_block(notification, "summary") {
            Some((_, summary, _)) => note(summary),
            None => note("A background task ended."),
        };
    }
    if let Some((_, name, _)) = split_block(text, "command-name") {
        let args = split_block(text, "command-args").map_or("", |(_, args, _)| args);
        return Some(ChatItem::new("user", format!("{} {}", name.trim(), args.trim()).trim()));
    }
    if text.starts_with("[Request interrupted") {
        return note(text);
    }
    if text.is_empty() || text.starts_with("<local-command-") {
        return None;
    }
    Some(ChatItem::new("user", text))
}

/// Makes the item for the answer to a question. The answers come from the line of the result.
/// A cancelled tool call gives an empty answer. The chat view uses it only for an open question.
fn answer_item(part: &Value, result: Option<&Value>) -> Option<ChatItem> {
    let id = part.get("tool_use_id")?.as_str()?.to_string();
    let text = match result.and_then(|result| result.get("answers")).and_then(Value::as_object) {
        Some(answers) => answers
            .values()
            .map(|answer| match answer {
                Value::Array(labels) => labels.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "),
                Value::String(label) => label.clone(),
                other => other.to_string(),
            })
            .collect::<Vec<_>>()
            .join("; "),
        None if part.get("is_error") == Some(&Value::Bool(true)) => String::new(),
        None => return None,
    };
    Some(ChatItem { kind: "answer", text, id: Some(id), questions: None })
}

/// Makes the item for a tool call: the name of the tool and its most important input.
fn tool_item(name: &str, input: &Value) -> ChatItem {
    let detail = ["command", "file_path", "pattern", "description", "skill", "url", "query"]
        .iter()
        .find_map(|key| input.get(key)?.as_str());
    let line = match detail {
        Some(detail) => format!("{name}: {detail}"),
        None => name.to_string(),
    };
    // One line, also for a command with many lines.
    let line = line.split_whitespace().collect::<Vec<_>>().join(" ");
    let text = match line.char_indices().nth(TOOL_TEXT_CHARS) {
        Some((end, _)) => format!("{}…", &line[..end]),
        None => line,
    };
    ChatItem::new("tool", text)
}

/// Adds the items of one transcript line to `items`.
fn read_chat_line(line: &str, items: &mut Vec<ChatItem>) {
    // A fast test before the JSON parse. Most lines are not messages.
    if !line.contains("\"type\":\"user\"") && !line.contains("\"type\":\"assistant\"") {
        return;
    }
    let Ok(entry) = serde_json::from_str::<ChatLine>(line) else { return };
    // A subagent has its own chat. A meta line is data from Claude Code for Claude.
    if entry.is_sidechain || entry.is_meta {
        return;
    }
    let Some(content) = entry.message.map(|message| message.content) else { return };
    let parts = content.as_array().map(Vec::as_slice).unwrap_or_default();
    let kind_of = |part: &Value| part.get("type").and_then(Value::as_str).unwrap_or_default().to_string();
    match entry.kind.as_str() {
        "user" if entry.is_compact_summary => {
            items.push(ChatItem::new("note", "Claude Code made a summary of the earlier messages."))
        }
        "user" => {
            // The answer to a question. A different tool result shows nothing.
            for part in parts.iter().filter(|part| kind_of(part) == "tool_result") {
                items.extend(answer_item(part, entry.tool_use_result.as_ref()));
            }
            let mut text = match &content {
                Value::String(text) => text.clone(),
                _ => parts
                    .iter()
                    .filter(|part| kind_of(part) == "text")
                    .filter_map(|part| part.get("text")?.as_str())
                    .collect::<Vec<_>>()
                    .join("\n"),
            };
            if text.trim().is_empty() && parts.iter().any(|part| kind_of(part) == "image") {
                text = "[image]".into();
            }
            items.extend(user_item(&text));
        }
        "assistant" => {
            for part in parts {
                match kind_of(part).as_str() {
                    "text" => {
                        let text = part.get("text").and_then(Value::as_str).unwrap_or_default().trim();
                        if !text.is_empty() {
                            items.push(ChatItem::new("assistant", text));
                        }
                    }
                    "tool_use" => {
                        let name = part.get("name").and_then(Value::as_str).unwrap_or("tool");
                        let input = part.get("input").unwrap_or(&Value::Null);
                        let questions = input.get("questions").filter(|questions| questions.is_array());
                        items.push(match questions {
                            Some(questions) if name == QUESTION_TOOL => ChatItem {
                                kind: "question",
                                text: String::new(),
                                id: part.get("id").and_then(Value::as_str).map(str::to_string),
                                questions: Some(questions.clone()),
                            },
                            _ => tool_item(name, input),
                        });
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

/// Reads the complete lines of a transcript from the position `from`. `None` reads the end part
/// of the transcript. The reply is the items, the next position, and "the read started again".
pub(super) fn read_chat(path: &Path, from: Option<u64>) -> Option<(Vec<ChatItem>, u64, bool)> {
    let mut file = fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    // A file that is shorter than before is a different file. Read it again.
    let from = from.filter(|&from| from <= len);
    let start = from.unwrap_or(len.saturating_sub(FIRST_READ_BYTES));
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    // Claude Code can be in the middle of a line. Use complete lines only.
    let Some(end) = bytes.iter().rposition(|&byte| byte == b'\n') else {
        return Some((Vec::new(), start, from.is_none()));
    };
    let mut items = Vec::new();
    let mut lines = bytes[..end].split(|&byte| byte == b'\n');
    if from.is_none() && start > 0 {
        // The read started in the middle of a line.
        lines.next();
        items.push(ChatItem::new("note", "The chat view does not show the older messages."));
    }
    for line in lines {
        if let Ok(line) = std::str::from_utf8(line) {
            read_chat_line(line, &mut items);
        }
    }
    Some((items, start + end as u64 + 1, from.is_none()))
}

/// The messages of the chat of a pane, for the Meeting room. `shown` and `from` are the chat
/// and the position of the last reply. `fallback` is the chat to show when no session runs.
pub fn chat_view(
    core: &Core,
    pane: String,
    shown: Option<String>,
    from: Option<u64>,
    fallback: Option<String>,
) -> Result<ChatView, String> {
    let claude = core.home_dir()?.join(".claude");
    let shell_pid = core.sessions.0.lock().unwrap().get(&pane).and_then(|session| session.pid);
    let session = shell_pid.and_then(|pid| find_claude_session(&claude, pid));
    let running = session.is_some();
    let (chat, status) = match session {
        Some(session) => (Some(session.session_id), session.status),
        None => (fallback, None),
    };
    let mut view = ChatView { chat, running, status, items: Vec::new(), next: None, restart: false };
    // The id becomes a part of a file name.
    let Some(id) = view.chat.clone().filter(|id| id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')) else {
        view.chat = None;
        view.restart = shown.is_some();
        return Ok(view);
    };
    let same = shown.as_deref() == Some(id.as_str());
    // The folder name comes from the start folder of the session. Look in all of them.
    let path = fs::read_dir(claude.join("projects")).ok().and_then(|dirs| {
        dirs.flatten().map(|dir| dir.path().join(format!("{id}.jsonl"))).find(|path| path.is_file())
    });
    // A session has no transcript before its first prompt.
    let Some((items, next, again)) = path.and_then(|path| read_chat(&path, from.filter(|_| same))) else {
        view.restart = !same;
        return Ok(view);
    };
    view.items = items;
    view.next = Some(next);
    view.restart = !same || (again && from.is_some());
    Ok(view)
}

/// Ticket the-worker-list-and-the-chat-list-learn: the chat list from memory.
#[cfg(test)]
mod chat_tests {
    use super::{chat_list_of, full_chat_list, ChatCache, ChatMemory};
    use crate::core::watch::{claude_counts, test_claude_record, test_claude_signal, test_forget_claude};
    use notify::event::{CreateKind, ModifyKind, RemoveKind};
    use notify::EventKind;
    use std::collections::HashMap;
    use std::fs;
    use std::path::{Path, PathBuf};

    /// A scratch `.claude` folder with `projects` and `sessions`, a watch record of it that watches
    /// nothing, and a kept chat list. A `Core` would set the folder of the pasted images of the
    /// whole test process.
    fn home(name: &str) -> (PathBuf, PathBuf, ChatCache) {
        let base = std::env::temp_dir().join(format!("dispatch-test-claude-watch-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let claude = base.join("home").join(".claude");
        fs::create_dir_all(claude.join("projects")).unwrap();
        fs::create_dir_all(claude.join("sessions")).unwrap();
        test_claude_record(&claude);
        (base, claude, ChatCache::default())
    }

    /// A chat file with a cwd and a title line.
    fn chat(path: &Path, title: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, format!("{{\"type\":\"user\",\"cwd\":\"D:\\a\"}}\n{{\"type\":\"ai-title\",\"aiTitle\":\"{title}\"}}\n")).unwrap();
    }

    /// The chat list as JSON.
    fn list((claude, cache): (&Path, &ChatCache)) -> serde_json::Value {
        serde_json::to_value(chat_list_of(claude, &[], cache)).unwrap()
    }

    /// A new full listing with no kept entry, as JSON.
    fn full(claude: &Path, running: &HashMap<String, Option<String>>) -> serde_json::Value {
        serde_json::to_value(full_chat_list(claude, running, &mut ChatMemory::default()).0).unwrap()
    }

    fn titles(list: &serde_json::Value) -> Vec<String> {
        let mut titles: Vec<String> = list.as_array().unwrap().iter().map(|chat| chat["title"].as_str().unwrap().to_string()).collect();
        titles.sort();
        titles
    }

    #[test]
    fn claude_watch_the_chat_list_from_memory_equals_a_full_listing() {
        let (base, claude, cache) = home("chats");
        let projects = claude.join("projects");
        let none = HashMap::new();
        let (a, b) = (projects.join("D--a"), projects.join("D--b"));
        chat(&a.join("s-1.jsonl"), "first");
        chat(&b.join("s-2.jsonl"), "second");
        // The first call is a full listing; a call with no mark answers from memory.
        let first = list((&claude, &cache));
        assert_eq!(titles(&first), ["first", "second"]);
        assert_eq!(first, full(&claude, &none));
        let before = claude_counts(&claude).unwrap();
        assert_eq!(list((&claude, &cache)), first);
        let after = claude_counts(&claude).unwrap();
        assert_eq!((after.chat_memory, after.chat_lists, after.chat_files), (before.chat_memory + 1, before.chat_lists, before.chat_files));

        // A new file.
        chat(&a.join("s-3.jsonl"), "third");
        test_claude_signal(EventKind::Create(CreateKind::File), &a.join("s-3.jsonl"));
        let reply = list((&claude, &cache));
        assert_eq!(titles(&reply), ["first", "second", "third"]);
        assert_eq!(reply, full(&claude, &none));
        // A longer file: a new title line at its end.
        let mut text = fs::read_to_string(a.join("s-1.jsonl")).unwrap();
        text.push_str("{\"type\":\"custom-title\",\"customTitle\":\"renamed\"}\n");
        fs::write(a.join("s-1.jsonl"), text).unwrap();
        test_claude_signal(EventKind::Modify(ModifyKind::Any), &a.join("s-1.jsonl"));
        let reply = list((&claude, &cache));
        assert_eq!(titles(&reply), ["renamed", "second", "third"]);
        assert_eq!(reply, full(&claude, &none));
        // A removed file: its entry leaves the kept list.
        fs::remove_file(a.join("s-3.jsonl")).unwrap();
        test_claude_signal(EventKind::Remove(RemoveKind::File), &a.join("s-3.jsonl"));
        let reply = list((&claude, &cache));
        assert_eq!(titles(&reply), ["renamed", "second"]);
        assert_eq!(reply, full(&claude, &none));
        assert!(!cache.0.lock().unwrap().files.contains_key(&a.join("s-3.jsonl")));
        // A removed folder.
        fs::remove_dir_all(&b).unwrap();
        test_claude_signal(EventKind::Remove(RemoveKind::Folder), &b);
        let reply = list((&claude, &cache));
        assert_eq!(titles(&reply), ["renamed"]);
        assert_eq!(reply, full(&claude, &none));
        assert!(!cache.0.lock().unwrap().files.contains_key(&b.join("s-2.jsonl")));
        let small = claude_counts(&claude).unwrap().chat_small;
        assert_eq!(small, before.chat_small + 4);
        test_forget_claude(&claude);
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn claude_watch_the_chat_file_of_a_running_session_is_asked_at_each_call() {
        let (base, claude, cache) = home("running");
        let file = claude.join("projects").join("D--a").join("s-run.jsonl");
        chat(&file, "running");
        fs::write(claude.join("sessions").join("4242.json"), "{\"pid\":4242,\"sessionId\":\"s-run\"}").unwrap();
        let first = list((&claude, &cache));
        assert_eq!(first[0]["running"], true);
        // With no signal the running chat still shows its new title, and each call asks its file.
        let before = claude_counts(&claude).unwrap();
        let mut text = fs::read_to_string(&file).unwrap();
        text.push_str("{\"type\":\"custom-title\",\"customTitle\":\"renamed\"}\n");
        fs::write(&file, text).unwrap();
        assert_eq!(list((&claude, &cache))[0]["title"], "renamed");
        assert_eq!(list((&claude, &cache))[0]["title"], "renamed");
        let after = claude_counts(&claude).unwrap();
        assert_eq!((after.chat_files, after.chat_lists), (before.chat_files + 2, before.chat_lists));
        // A session file that left: after the signal the chat no longer runs.
        fs::remove_file(claude.join("sessions").join("4242.json")).unwrap();
        test_claude_signal(EventKind::Remove(RemoveKind::File), &claude.join("sessions").join("4242.json"));
        assert_eq!(list((&claude, &cache))[0]["running"], false);
        test_forget_claude(&claude);
        fs::remove_dir_all(&base).unwrap();
    }
}
