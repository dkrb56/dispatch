//! What one session does, for the worker view of the Map: its tool calls and their results, its
//! messages and its tokens, and the same for each agent that it started. Claude Code writes a
//! line to the transcript when a message or a tool result is complete (2.1.319), so the view is
//! as new as the last read. Each read starts where the one before ended.

use std::borrow::Cow;
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::core::Core;

/// The key of the transcript of the session itself. An agent has its id as its key.
const MAIN_KEY: &str = "main";
/// The most characters of a message that the view gets. It shows the last one of each agent.
const TEXT_CHARS: usize = 400;
/// The most characters of the detail of a tool call: a path, a command, a pattern.
const DETAIL_CHARS: usize = 160;
/// The last lines of the output of a command that its evidence keeps (ticket task-evidence).
const TAIL_LINES: usize = 20;
/// The most characters of one line of the output tail (decision 1 of task-evidence).
const TAIL_CHARS: usize = 200;

/// One thing that happened in a transcript.
#[derive(Serialize, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FlowEvent {
    /// `tool` (a call starts), `result` (a call ended), `text` (a message), `tokens` (a reply).
    kind: &'static str,
    /// The time from the transcript, RFC 3339.
    time: Option<String>,
    /// The id of the tool call, or of the reply for `tokens`.
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    /// The most important input of the tool call, on one line.
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    error: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    /// The tokens of the context at this reply: input, cache reads and cache writes.
    #[serde(skip_serializing_if = "Option::is_none")]
    context: Option<u64>,
    /// The tokens that this reply wrote.
    #[serde(skip_serializing_if = "Option::is_none")]
    output: Option<u64>,
    /// The file that an Edit or a Write changes, with the lines it adds and removes.
    #[serde(skip_serializing_if = "Option::is_none")]
    file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    added: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    removed: Option<usize>,
    /// The model of the reply, for `tokens`.
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
}

/// The new events of one transcript.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FlowFile {
    /// `main` for the session, the agent id for an agent.
    key: String,
    /// What the session asked the agent to do, from the agent's `meta.json`.
    description: Option<String>,
    /// The tool call of the session that started the agent.
    tool_use_id: Option<String>,
    /// Claude Code marked the agent as finished.
    finished: bool,
    /// The position where the next read starts.
    next: u64,
    /// The read started at the beginning of the file: what the caller has of it is replaced.
    restart: bool,
    events: Vec<FlowEvent>,
}

/// The tokens of a task for one model (ticket task-tokens): each reply of the plan run, the work
/// run and their agents counts once.
#[derive(Serialize, Default, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsage {
    pub model: String,
    pub input: u64,
    pub cache_write: u64,
    pub cache_read: u64,
    pub output: u64,
}

/// The tokens of one run of a task (ticket run-tokens): the run (`plan` or `work`), its session id
/// (the key that joins a worker row of the task card to its run) and its tokens per model.
#[derive(Serialize, Default, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RunUsage {
    pub run: String,
    pub session: String,
    pub models: Vec<ModelUsage>,
    /// The steps of the run (ticket cost-of-a-run-on-the-task-card): the replies of its main
    /// transcript, each message id once.
    pub steps: u64,
    /// The steps with a Bash command whose text an earlier step of the same session ran.
    pub repeats: u64,
    /// The context now: input, cache write and cache read tokens of the last main reply.
    pub context: u64,
    /// The largest context of a main reply of the run (ticket cost-of-a-task-in-its-report-and-per):
    /// input, cache write and cache read tokens, over all main transcripts of its session.
    pub peak: u64,
    /// The time of the newest main reply of the run, RFC 3339 as Claude Code wrote it.
    pub ended: Option<String>,
    /// The time of the first main line of the run, RFC 3339 (ticket each-line-of-the-queue-shows-about-when).
    /// A resumed session copies its old lines, so it keeps the first start.
    pub started: Option<String>,
    /// The milliseconds of all waits of the run for a prompt of the user.
    pub waited: u64,
}

/// One Bash command of a task with its result, from the transcripts (ticket task-evidence).
#[derive(Serialize, Default, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    /// The id of the tool call; the task card keeps its open state by it.
    pub id: String,
    /// The time of the tool call, RFC 3339.
    pub time: Option<String>,
    /// `PLAN` or `WORK`: the run of the session the call came from.
    pub stage: String,
    /// The command, uncut.
    pub command: String,
    /// `0` without the error flag, the number of `Exit code N` on the first line of an error,
    /// else `unknown`; also `unknown` for a call without a result.
    pub exit: String,
    /// The last lines of the result text, each cut to `TAIL_CHARS`.
    pub output_tail: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FlowLine {
    #[serde(rename = "type")]
    kind: String,
    timestamp: Option<String>,
    #[serde(default)]
    is_sidechain: bool,
    #[serde(default)]
    is_meta: bool,
    message: Option<FlowMessage>,
}

#[derive(Deserialize)]
struct FlowMessage {
    id: Option<String>,
    model: Option<String>,
    content: Value,
    usage: Option<Usage>,
}

#[derive(Deserialize)]
struct Usage {
    input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
    output_tokens: Option<u64>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AgentMeta {
    description: Option<String>,
    tool_use_id: Option<String>,
    #[serde(default)]
    finished: bool,
}

/// A text on one line, cut to `max` characters.
fn one_line(text: &str, max: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match line.char_indices().nth(max) {
        Some((end, _)) => format!("{}…", &line[..end]),
        None => line,
    }
}

/// The number of lines of a text; an empty text has none.
fn lines(text: Option<&str>) -> usize {
    text.map_or(0, |text| text.lines().count())
}

/// The event of a tool call: its name, its most important input, and for a file change the lines.
fn tool_event(part: &Value, time: &Option<String>) -> FlowEvent {
    let name = part.get("name").and_then(Value::as_str).unwrap_or("tool").to_string();
    let input = part.get("input").unwrap_or(&Value::Null);
    let text = |key: &str| input.get(key).and_then(Value::as_str);
    let detail = ["file_path", "command", "pattern", "description", "skill", "url", "query", "notebook_path"]
        .iter()
        .find_map(|key| text(key))
        .map(|detail| one_line(detail, DETAIL_CHARS));
    let mut event = FlowEvent {
        kind: "tool",
        time: time.clone(),
        id: part.get("id").and_then(Value::as_str).map(str::to_string),
        detail,
        ..FlowEvent::default()
    };
    match name.as_str() {
        "Edit" => {
            event.file = text("file_path").map(str::to_string);
            event.added = Some(lines(text("new_string")));
            event.removed = Some(lines(text("old_string")));
        }
        "MultiEdit" => {
            let edits = input.get("edits").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
            event.file = text("file_path").map(str::to_string);
            event.added = Some(edits.iter().map(|edit| lines(edit.get("new_string").and_then(Value::as_str))).sum());
            event.removed = Some(edits.iter().map(|edit| lines(edit.get("old_string").and_then(Value::as_str))).sum());
        }
        "Write" => {
            event.file = text("file_path").map(str::to_string);
            event.added = Some(lines(text("content")));
        }
        _ => {}
    }
    event.name = Some(name);
    event
}

/// Adds the events of one transcript line. The transcript of a session also has the lines of
/// its agents in older versions of Claude Code (`isSidechain`); `main` leaves them out.
fn read_flow_line(line: &str, main: bool, events: &mut Vec<FlowEvent>) {
    // A fast test before the JSON parse. Most lines are no messages.
    if !line.contains("\"type\":\"user\"") && !line.contains("\"type\":\"assistant\"") {
        return;
    }
    let Ok(entry) = serde_json::from_str::<FlowLine>(line) else { return };
    if entry.is_meta || (main && entry.is_sidechain) {
        return;
    }
    let Some(message) = entry.message else { return };
    let parts = message.content.as_array().map(Vec::as_slice).unwrap_or_default();
    let kind_of = |part: &Value| part.get("type").and_then(Value::as_str).unwrap_or_default().to_string();
    let time = entry.timestamp;
    match entry.kind.as_str() {
        "assistant" => {
            for part in parts {
                match kind_of(part).as_str() {
                    "text" => {
                        let text = part.get("text").and_then(Value::as_str).unwrap_or_default().trim();
                        if !text.is_empty() {
                            events.push(FlowEvent { kind: "text", time: time.clone(), text: Some(one_line(text, TEXT_CHARS)), ..FlowEvent::default() });
                        }
                    }
                    "tool_use" => events.push(tool_event(part, &time)),
                    _ => {}
                }
            }
            if let Some(usage) = message.usage {
                let context = [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens]
                    .iter()
                    .map(|tokens| tokens.unwrap_or(0))
                    .sum();
                // Claude Code can write one reply on several lines, each with its usage. The id lets
                // the caller count a reply once.
                events.push(FlowEvent { kind: "tokens", time, id: message.id, context: Some(context), output: usage.output_tokens, model: message.model, ..FlowEvent::default() });
            }
        }
        "user" => {
            for part in parts.iter().filter(|part| kind_of(part) == "tool_result") {
                events.push(FlowEvent {
                    kind: "result",
                    time: time.clone(),
                    id: part.get("tool_use_id").and_then(Value::as_str).map(str::to_string),
                    error: part.get("is_error").and_then(Value::as_bool).unwrap_or(false),
                    ..FlowEvent::default()
                });
            }
        }
        _ => {}
    }
}

/// Reads the complete lines of a transcript from `from`; without it, or when the file is now
/// shorter (a different file), from the start. Gives the events, the next position and "from the start".
fn read_flow(path: &Path, from: Option<u64>, main: bool) -> Option<(Vec<FlowEvent>, u64, bool)> {
    let mut file = fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let from = from.filter(|&from| from <= len);
    let start = from.unwrap_or(0);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    let mut events = Vec::new();
    // Claude Code can be in the middle of a line. Use complete lines only.
    let Some(end) = bytes.iter().rposition(|&byte| byte == b'\n') else {
        return Some((events, start, from.is_none()));
    };
    for line in bytes[..end].split(|&byte| byte == b'\n') {
        if let Ok(line) = std::str::from_utf8(line) {
            read_flow_line(line, main, &mut events);
        }
    }
    Some((events, start + end as u64 + 1, from.is_none()))
}

/// The transcripts of a session: `<projects>/<folder>/<id>.jsonl`. The folder comes from the start
/// folder of the session; look in all of them. One id can be in two folders (2026-11-09: a project
/// that moved from D: to E: has `d--…` and `E--…`); the one changed last comes first.
fn find_transcripts(projects: &Path, session: &str) -> Vec<PathBuf> {
    indexed_transcripts(projects, session).into_iter().map(|(path, _)| path).collect()
}

/// The transcripts of a session as `find_transcripts` gives them, from the transcript index, each
/// with whether the folder `<id>` of the session is beside it: only then can it have agents. Only an
/// id in two folders costs a file call: the modification time gives the order.
fn indexed_transcripts(projects: &Path, session: &str) -> Vec<(PathBuf, bool)> {
    let mut indexes = TRANSCRIPT_INDEX.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let index = indexes.entry(projects.to_path_buf()).or_default();
    index.refresh(projects);
    let found: Vec<(PathBuf, bool)> = index
        .folders
        .iter()
        .filter(|(_, folder)| folder.sessions.contains(session))
        .map(|(path, folder)| (path.join(format!("{session}.jsonl")), folder.folders.contains(session)))
        .collect();
    drop(indexes);
    if found.len() < 2 {
        return found;
    }
    let mut timed: Vec<(std::time::SystemTime, PathBuf, bool)> = found
        .into_iter()
        .filter_map(|(path, folder)| Some((fs::metadata(&path).ok().filter(|meta| meta.is_file())?.modified().ok()?, path, folder)))
        .collect();
    timed.sort_by(|a, b| b.0.cmp(&a.0));
    timed.into_iter().map(|(_, path, folder)| (path, folder)).collect()
}

/// The three folders of Claude Code that the watch holds (ticket
/// the-worker-list-and-the-chat-list-learn): the chats with their subfolders, the jobs with their
/// subfolders and the session files.
pub(crate) fn watched_claude_folders(claude: &Path) -> [PathBuf; 3] {
    [claude.join("projects"), claude.join("jobs"), claude.join("sessions")]
}

/// The name of a transcript file of a chat folder.
pub(crate) fn is_transcript_name(name: &str) -> bool {
    name.ends_with(".jsonl")
}

/// The chat folders of `projects`, from one refresh of the transcript index (ticket
/// the-worker-list-and-the-chat-list-learn): the worker list asks these, with no list of its own.
pub(crate) fn chat_folders(projects: &Path) -> Vec<PathBuf> {
    let mut indexes = TRANSCRIPT_INDEX.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let index = indexes.entry(projects.to_path_buf()).or_default();
    index.refresh(projects);
    index.folders.keys().cloned().collect()
}

/// For each folder name in the folders of `projects`, the folders that hold a folder of that name,
/// from one refresh of the transcript index. A session has agents only in a folder `<id>` beside its
/// transcript; the worker list asks only these folders, not each folder for each session (ticket
/// remove-the-cause-of-the-bursts-that-the).
pub(crate) fn session_folders(projects: &Path) -> HashMap<String, Vec<PathBuf>> {
    let mut indexes = TRANSCRIPT_INDEX.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let index = indexes.entry(projects.to_path_buf()).or_default();
    index.refresh(projects);
    let mut found: HashMap<String, Vec<PathBuf>> = HashMap::new();
    for (path, folder) in &index.folders {
        for name in &folder.folders {
            found.entry(name.clone()).or_default().push(path.clone());
        }
    }
    found
}

/// The new events of a session and of its agents. `from` holds the position of the last read of
/// each transcript by its key; a transcript without one is read from the start.
pub(super) fn flow_of(projects: &Path, session: &str, from: &HashMap<String, u64>) -> Result<Vec<FlowFile>, String> {
    // The id becomes a part of a path.
    if session.is_empty() || !session.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(format!("invalid session id: {session}"));
    }
    // A session has no transcript before its first prompt.
    let paths = indexed_transcripts(projects, session);
    let Some((path, _)) = paths.first() else { return Ok(Vec::new()) };
    let mut files = Vec::new();
    if let Some((events, next, restart)) = read_flow(path, from.get(MAIN_KEY).copied(), true) {
        files.push(FlowFile { key: MAIN_KEY.into(), description: None, tool_use_id: None, finished: false, next, restart, events });
    }
    // Claude Code writes `<folder>/<id>/subagents/agent-<agent>.jsonl` and a `.meta.json` beside it,
    // in the folder of the session or of an earlier copy of it. Without the folder `<id>` there is none.
    let mut entries: Vec<PathBuf> = paths
        .iter()
        .filter(|(_, folder)| *folder)
        .flat_map(|(path, _)| fs::read_dir(path.with_extension("").join("subagents")).map(|dir| dir.flatten().map(|entry| entry.path()).collect::<Vec<_>>()).unwrap_or_default())
        .collect();
    entries.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
    entries.dedup_by(|a, b| a.file_name() == b.file_name());
    for transcript in entries {
        let name = transcript.file_name().and_then(|name| name.to_str()).unwrap_or_default();
        let Some(agent) = name.strip_prefix("agent-").and_then(|rest| rest.strip_suffix(".jsonl")) else { continue };
        let meta: AgentMeta = fs::read(transcript.with_extension("meta.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let Some((events, next, restart)) = read_flow(&transcript, from.get(agent).copied(), false) else { continue };
        files.push(FlowFile {
            key: agent.to_string(),
            description: meta.description,
            tool_use_id: meta.tool_use_id,
            finished: meta.finished,
            next,
            restart,
            events,
        });
    }
    Ok(files)
}

/// The key of a text (ticket the-parsed-chat-file-is-small-and-nobody): a hash with fixed keys, so
/// the same text gives the same number in each file. The kept file holds it in place of a message id
/// or a command that a reader only compares. It never goes to disk or into a reply.
pub(crate) fn key_of(text: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

/// The time of a reply row whose line has no time, or one that `tokens::parse_time` does not read.
const NO_TIME: u64 = u64::MAX;
/// The model of a reply row whose line has no model.
const NO_MODEL: u32 = u32::MAX;

/// One reply of a transcript, for the token sum of a task and the token window (ticket token-usage):
/// a row of numbers with no text (ticket the-parsed-chat-file-is-small-and-nobody).
#[derive(Clone, Copy)]
pub(crate) struct Reply {
    /// The key of the message id (`key_of`).
    pub(crate) id: u64,
    /// The time of the line in milliseconds since the Unix epoch, or `NO_TIME`; see `time`.
    time: u64,
    pub(crate) input: u64,
    pub(crate) cache_write: u64,
    pub(crate) cache_read: u64,
    pub(crate) output: u64,
    /// The place of the model in the model names of the file, or `NO_MODEL`.
    model: u32,
    /// The line is an agent line in the transcript of its session (`isSidechain`).
    pub(crate) sidechain: bool,
}

impl Reply {
    /// The time of the line in milliseconds since the Unix epoch (ticket token-usage); a line
    /// without a time, or with a time that does not parse, has none.
    pub(crate) fn time(&self) -> Option<u64> {
        (self.time != NO_TIME).then_some(self.time)
    }
}

/// A Bash call of a transcript, for the evidence of a task (ticket task-evidence).
#[derive(Clone)]
struct BashUse {
    id: String,
    command: String,
    time: Option<String>,
    /// The key of the message id of the line (ticket cost-of-a-run-on-the-task-card): a repeat
    /// counts per step.
    message: Option<u64>,
    /// The key of the trimmed command: a repeat is a command whose key an earlier step has.
    command_key: u64,
    /// The line is an agent line in the transcript of its session (`isSidechain`).
    sidechain: bool,
}

/// The result of a Bash call: its exit code and the last lines of its text.
#[derive(Clone)]
struct BashResult {
    /// The place of a Bash call of the file with the tool call id of the result.
    used: u32,
    /// The exit code; none shows as `unknown`.
    exit: Option<i64>,
    /// The last lines of the text as one text, with a line end after each line (`tail_of`).
    tail: String,
}

/// What the task list takes from one transcript: the replies for the token sum, the Bash calls and
/// their results for the evidence. A file with `all` unset holds replies only: the token window
/// asked for it, and no task read yet.
#[derive(Clone, Default)]
struct Transcript {
    replies: Vec<Reply>,
    /// The model names of the file; a reply row holds the place of its model here.
    models: Vec<String>,
    /// The newest main reply (no agent line) with a time that parses: its time in milliseconds and
    /// as Claude Code wrote it, RFC 3339. Of two replies with the same time the first one stays.
    newest: Option<(u64, String)>,
    /// The file holds more than replies: the Bash calls, the results, the steps and the waits.
    all: bool,
    uses: Vec<BashUse>,
    results: Vec<BashResult>,
    /// The step lines of the worker in the order of the file; no agent line gives one.
    steps: Vec<StepMark>,
    /// The time of the first main line (no agent line) with a time, RFC 3339.
    first_time: Option<String>,
    /// The time of the last main line (no agent line) with a time, RFC 3339.
    last_time: Option<String>,
    /// The waits for a prompt (ticket title-step-timer-counts-the-wait-for-the): from the last main
    /// line before a prompt of the user to the time of that prompt, RFC 3339.
    waits: Vec<(String, String)>,
}

impl Transcript {
    /// The model name of a reply row of this file; a reply without a model counts under `unknown`.
    fn model_of(&self, reply: &Reply) -> &str {
        self.models.get(reply.model as usize).map_or("unknown", String::as_str)
    }
}

/// A step of a work run that the worker started (ticket under-work-run-i-want-to-see-bullets-of):
/// its number in the plan, the words of the worker and the time of the line, RFC 3339.
#[derive(Clone, Debug, PartialEq)]
pub struct StepMark {
    pub number: u32,
    pub text: String,
    pub time: String,
}

/// How many characters of the words of a step line, and of a step of the plan, the card gets.
pub(crate) const STEP_TEXT_CHARS: usize = 100;

/// The number and the words of a step line: `Step <number>: <words>`, or `Step <number> of <all>:
/// <words>`, on its own line. Spaces and `*` around the line and around the words do not count, so
/// a line in bold is a step line too. One note in brackets may stand before the colon, as in
/// `Step 11 (end): <words>` (ticket the-step-list-of-a-work-run-shows-the); the colon follows the
/// `)` directly, and the note is no part of the words. Any other line gives none.
fn step_line(line: &str) -> Option<(u32, String)> {
    let around = |c: char| c.is_whitespace() || c == '*';
    let rest = line.trim_matches(around).strip_prefix("Step ")?;
    let digits = rest.chars().take_while(char::is_ascii_digit).count();
    let number = rest[..digits].parse().ok()?;
    let mut rest = &rest[digits..];
    if let Some(after) = rest.strip_prefix(" of ") {
        let all = after.chars().take_while(char::is_ascii_digit).count();
        if all == 0 {
            return None;
        }
        rest = &after[all..];
    }
    if let Some(note) = rest.strip_prefix(" (") {
        rest = &note[note.find(')')? + 1..];
    }
    Some((number, cut_line(rest.strip_prefix(':')?.trim_matches(around), STEP_TEXT_CHARS)))
}

/// A line of a text cut to `max` characters; unlike `one_line` it keeps the spaces.
pub(crate) fn cut_line(line: &str, max: usize) -> String {
    match line.char_indices().nth(max) {
        Some((end, _)) => format!("{}…", &line[..end]),
        None => line.to_string(),
    }
}

/// A JSON value of any kind in the content of a transcript line (ticket
/// the-parsed-chat-file-is-small-and-nobody): what a text, a flag, a list or an object gives a
/// type; each other kind gives its default, so a field of the wrong kind gives nothing and the line
/// stays. The parse reads each value in full, as the JSON tree of before did, so it drops the same
/// lines; it keeps only what a type takes, and no tree.
trait Loose<'de>: Sized + Default {
    /// A text that the parse had to copy: it has an escape.
    fn text(_text: &str) -> Self {
        Self::default()
    }
    /// A text that stands in the line as it is.
    fn borrowed(text: &'de str) -> Self {
        Self::text(text)
    }
    fn flag(_flag: bool) -> Self {
        Self::default()
    }
    fn list<A: serde::de::SeqAccess<'de>>(mut list: A) -> Result<Self, A::Error> {
        while list.next_element::<Skip>()?.is_some() {}
        Ok(Self::default())
    }
    fn object<A: serde::de::MapAccess<'de>>(mut object: A) -> Result<Self, A::Error> {
        while object.next_entry::<Skip, Skip>()?.is_some() {}
        Ok(Self::default())
    }
}

/// Gives a JSON value of any kind to a `Loose` type.
struct LooseVisitor<T>(std::marker::PhantomData<T>);

impl<'de, T: Loose<'de>> serde::de::Visitor<'de> for LooseVisitor<T> {
    type Value = T;

    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str("a JSON value")
    }
    fn visit_bool<E: serde::de::Error>(self, flag: bool) -> Result<T, E> {
        Ok(T::flag(flag))
    }
    fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<T, E> {
        Ok(T::default())
    }
    fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<T, E> {
        Ok(T::default())
    }
    fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<T, E> {
        Ok(T::default())
    }
    fn visit_unit<E: serde::de::Error>(self) -> Result<T, E> {
        Ok(T::default())
    }
    fn visit_str<E: serde::de::Error>(self, text: &str) -> Result<T, E> {
        Ok(T::text(text))
    }
    fn visit_borrowed_str<E: serde::de::Error>(self, text: &'de str) -> Result<T, E> {
        Ok(T::borrowed(text))
    }
    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, list: A) -> Result<T, A::Error> {
        T::list(list)
    }
    fn visit_map<A: serde::de::MapAccess<'de>>(self, object: A) -> Result<T, A::Error> {
        T::object(object)
    }
}

/// Each `Loose` type reads a JSON value of any kind.
macro_rules! loose {
    ($($name:ident$(<$life:lifetime>)?),*) => {$(
        impl<'de $(: $life, $life)?> Deserialize<'de> for $name$(<$life>)? {
            fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                deserializer.deserialize_any(LooseVisitor(std::marker::PhantomData))
            }
        }
    )*};
}
loose!(Skip, Field, Flag, MaybeText<'a>, Command<'a>, Content<'a>, Part<'a>);

/// A value that the parse reads and nobody keeps.
#[derive(Default)]
struct Skip;

impl Loose<'_> for Skip {}

/// The key of a field of a part that `read_transcript_line` uses; `Command` is the one of its `input`.
#[derive(Default)]
enum Field {
    Kind,
    Text,
    Name,
    Id,
    Input,
    Command,
    ToolUseId,
    IsError,
    Content,
    #[default]
    Other,
}

impl Loose<'_> for Field {
    fn text(text: &str) -> Self {
        match text {
            "type" => Field::Kind,
            "text" => Field::Text,
            "name" => Field::Name,
            "id" => Field::Id,
            "input" => Field::Input,
            "command" => Field::Command,
            "tool_use_id" => Field::ToolUseId,
            "is_error" => Field::IsError,
            "content" => Field::Content,
            _ => Field::Other,
        }
    }
}

/// A flag; a value of another kind gives none.
#[derive(Default)]
struct Flag(Option<bool>);

impl Loose<'_> for Flag {
    fn flag(flag: bool) -> Self {
        Flag(Some(flag))
    }
}

/// A text that borrows from the line, or owns its copy when the text has an escape; a value of
/// another kind gives none.
#[derive(Default)]
struct MaybeText<'a>(Option<Cow<'a, str>>);

impl<'de: 'a, 'a> Loose<'de> for MaybeText<'a> {
    fn text(text: &str) -> Self {
        MaybeText(Some(Cow::Owned(text.to_owned())))
    }
    fn borrowed(text: &'de str) -> Self {
        MaybeText(Some(Cow::Borrowed(text)))
    }
}

/// The `command` text of the `input` of a tool call; the last one of a key that stands twice counts,
/// as in the JSON tree of before.
#[derive(Default)]
struct Command<'a>(Option<Cow<'a, str>>);

impl<'de: 'a, 'a> Loose<'de> for Command<'a> {
    fn object<A: serde::de::MapAccess<'de>>(mut object: A) -> Result<Self, A::Error> {
        let mut command = None;
        while let Some(field) = object.next_key::<Field>()? {
            match field {
                Field::Command => command = object.next_value::<MaybeText>()?.0,
                _ => {
                    object.next_value::<Skip>()?;
                }
            }
        }
        Ok(Command(command))
    }
}

/// The `content` of a message or of a tool result: a text, or a list of parts.
#[derive(Default)]
enum Content<'a> {
    Text(Cow<'a, str>),
    Parts(Vec<Part<'a>>),
    #[default]
    Other,
}

impl<'de: 'a, 'a> Loose<'de> for Content<'a> {
    fn text(text: &str) -> Self {
        Content::Text(Cow::Owned(text.to_owned()))
    }
    fn borrowed(text: &'de str) -> Self {
        Content::Text(Cow::Borrowed(text))
    }
    fn list<A: serde::de::SeqAccess<'de>>(mut list: A) -> Result<Self, A::Error> {
        let mut parts = Vec::new();
        while let Some(part) = list.next_element::<Part>()? {
            parts.push(part);
        }
        Ok(Content::Parts(parts))
    }
}

/// One part of a `content` list: only the fields that `read_transcript_line` uses. A part that is
/// no object has none of them.
#[derive(Default)]
struct Part<'a> {
    kind: Option<Cow<'a, str>>,
    text: Option<Cow<'a, str>>,
    name: Option<Cow<'a, str>>,
    id: Option<Cow<'a, str>>,
    /// The `command` of the `input` of a tool call.
    command: Option<Cow<'a, str>>,
    tool_use_id: Option<Cow<'a, str>>,
    is_error: Option<bool>,
    content: Content<'a>,
}

impl<'de: 'a, 'a> Loose<'de> for Part<'a> {
    fn object<A: serde::de::MapAccess<'de>>(mut object: A) -> Result<Self, A::Error> {
        let mut part = Part::default();
        // The last one of a key that stands twice counts, as in the JSON tree of before.
        while let Some(field) = object.next_key::<Field>()? {
            match field {
                Field::Kind => part.kind = object.next_value::<MaybeText>()?.0,
                Field::Text => part.text = object.next_value::<MaybeText>()?.0,
                Field::Name => part.name = object.next_value::<MaybeText>()?.0,
                Field::Id => part.id = object.next_value::<MaybeText>()?.0,
                Field::Input => part.command = object.next_value::<Command>()?.0,
                Field::ToolUseId => part.tool_use_id = object.next_value::<MaybeText>()?.0,
                Field::IsError => part.is_error = object.next_value::<Flag>()?.0,
                Field::Content => part.content = object.next_value::<Content>()?,
                Field::Command | Field::Other => {
                    object.next_value::<Skip>()?;
                }
            }
        }
        Ok(part)
    }
}

/// A text of a top field of a transcript line: it borrows from the line, or owns its copy when the
/// text has an escape. A value of another kind is an error that drops the line, as before.
struct Strict<'a>(Cow<'a, str>);

impl<'de: 'a, 'a> Deserialize<'de> for Strict<'a> {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct TextVisitor;
        impl<'de> serde::de::Visitor<'de> for TextVisitor {
            type Value = Cow<'de, str>;

            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("a string")
            }
            fn visit_str<E: serde::de::Error>(self, text: &str) -> Result<Cow<'de, str>, E> {
                Ok(Cow::Owned(text.to_owned()))
            }
            fn visit_borrowed_str<E: serde::de::Error>(self, text: &'de str) -> Result<Cow<'de, str>, E> {
                Ok(Cow::Borrowed(text))
            }
        }
        deserializer.deserialize_str(TextVisitor).map(Strict)
    }
}

/// A transcript line for `read_transcript_line` (ticket the-parsed-chat-file-is-small-and-nobody):
/// the top fields of `FlowLine` with the same rules, and the content as the type `C`: `Content` for
/// a file that holds all, `Skip` for a file that holds replies only. It borrows the text of the line.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatLine<'a, C> {
    #[serde(rename = "type", borrow)]
    kind: Strict<'a>,
    #[serde(borrow)]
    timestamp: Option<Strict<'a>>,
    #[serde(default)]
    is_sidechain: bool,
    #[serde(default)]
    is_meta: bool,
    #[serde(borrow)]
    message: Option<ChatMessage<'a, C>>,
}

#[derive(Deserialize)]
struct ChatMessage<'a, C> {
    #[serde(borrow)]
    id: Option<Strict<'a>>,
    #[serde(borrow)]
    model: Option<Strict<'a>>,
    content: C,
    usage: Option<Usage>,
}

/// The text of a tool result: the `content` string, or the `text` parts of a `content` list.
fn result_text<'a>(part: &'a Part) -> Cow<'a, str> {
    match &part.content {
        Content::Text(text) => Cow::Borrowed(text),
        Content::Parts(parts) => Cow::Owned(
            parts
                .iter()
                .filter(|part| part.kind.as_deref() == Some("text"))
                .filter_map(|part| part.text.as_deref())
                .collect::<Vec<_>>()
                .join("\n"),
        ),
        Content::Other => Cow::Borrowed(""),
    }
}

/// The exit code of a Bash result (decision 2 of the series): 0 without the error flag, the number
/// of `Exit code N` on the first line of an error text, else none (it shows as `unknown`).
fn exit_of(error: bool, text: &str) -> Option<i64> {
    if !error {
        return Some(0);
    }
    text.lines()
        .next()
        .and_then(|first| first.trim().strip_prefix("Exit code "))
        .and_then(|number| number.trim().parse::<i64>().ok())
}

/// The last `TAIL_LINES` lines of a text, each cut to `TAIL_CHARS`, as one text with a line end
/// after each line: a tail of no line is empty, a tail of one empty line is one line end. A reader
/// splits it at each line end; a line can end with a carriage return, so `lines()` is no way back.
fn tail_of(text: &str) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let mut tail = String::new();
    for line in &lines[lines.len().saturating_sub(TAIL_LINES)..] {
        tail.push_str(&cut_line(line, TAIL_CHARS));
        tail.push('\n');
    }
    tail.shrink_to_fit();
    tail
}

/// Whether the content of a user line is a notice of Claude Code and no message of the user: the
/// end of a background command, or the hand-back of an agent. Only the start of the text counts,
/// as a reply of the user can quote a notice.
fn notice_line(content: &Content) -> bool {
    let text: Cow<str> = match content {
        Content::Text(text) => Cow::Borrowed(text),
        Content::Parts(parts) => Cow::Owned(parts.iter().filter_map(|part| part.text.as_deref()).collect()),
        Content::Other => Cow::Borrowed(""),
    };
    let text = text.trim_start();
    text.starts_with("<task-notification>") || text.starts_with("Another Claude session sent a message:")
}

/// Adds the reply row of an assistant line with a message id and a usage. The newest main reply of
/// the file keeps its time as text too: the end of a run shows it.
fn add_reply<C>(time: Option<&str>, sidechain: bool, message: &ChatMessage<C>, read: &mut Transcript) {
    let (Some(id), Some(usage)) = (&message.id, &message.usage) else { return };
    let at = time.and_then(crate::core::tokens::parse_time);
    if let (false, Some(at), Some(time)) = (sidechain, at, time) {
        if read.newest.as_ref().is_none_or(|(newest, _)| at > *newest) {
            read.newest = Some((at, time.to_string()));
        }
    }
    let model = match message.model.as_ref().map(|model| model.0.as_ref()) {
        None => NO_MODEL,
        Some(name) => match read.models.iter().position(|known| known == name) {
            Some(place) => place as u32,
            None => {
                read.models.push(name.to_string());
                (read.models.len() - 1) as u32
            }
        },
    };
    read.replies.push(Reply {
        id: key_of(&id.0),
        time: at.unwrap_or(NO_TIME),
        input: usage.input_tokens.unwrap_or(0),
        cache_write: usage.cache_creation_input_tokens.unwrap_or(0),
        cache_read: usage.cache_read_input_tokens.unwrap_or(0),
        output: usage.output_tokens.unwrap_or(0),
        model,
        sidechain,
    });
}

/// Adds what one transcript line gives: the reply of an assistant line with a message id and a
/// usage, its Bash calls, and the results of the Bash calls of the file. The lines of the agents in
/// the transcript of a session (`isSidechain`) count too: the message id and the tool call id
/// remove the line that the agent file also has. Without `all` the file holds replies only: only an
/// assistant line gives something, its reply row.
fn read_transcript_line(line: &str, all: bool, read: &mut Transcript) {
    if !line.contains("\"type\":\"assistant\"") && !line.contains("\"type\":\"user\"") {
        return;
    }
    if !all {
        let Ok(entry) = serde_json::from_str::<ChatLine<Skip>>(line) else { return };
        if let (true, Some(message)) = (entry.kind.0 == "assistant", entry.message.as_ref()) {
            add_reply(entry.timestamp.as_ref().map(|time| time.0.as_ref()), entry.is_sidechain, message, read);
        }
        return;
    }
    let Ok(entry) = serde_json::from_str::<ChatLine<Content>>(line) else { return };
    let Some(message) = entry.message else { return };
    let time = entry.timestamp.as_ref().map(|time| time.0.as_ref());
    let parts: &[Part] = match &message.content {
        Content::Parts(parts) => parts,
        _ => &[],
    };
    let kind_is = |part: &Part, kind: &str| part.kind.as_deref() == Some(kind);
    // A prompt of the user (a reply or a resume) after the end of a turn: the run waited for it.
    if let (false, Some(time)) = (entry.is_sidechain, time) {
        let prompt = entry.kind.0 == "user"
            && !entry.is_meta
            && !notice_line(&message.content)
            && (matches!(message.content, Content::Text(_)) || (!parts.is_empty() && parts.iter().all(|part| !kind_is(part, "tool_result"))));
        if let (true, Some(last)) = (prompt, read.last_time.as_ref()) {
            if last.as_str() < time {
                read.waits.push((last.clone(), time.to_string()));
            }
        }
        if read.first_time.is_none() {
            read.first_time = Some(time.to_string());
        }
        read.last_time = Some(time.to_string());
    }
    match entry.kind.0.as_ref() {
        "assistant" => {
            // An agent of the worker does not move the steps of the run.
            if let (false, Some(time)) = (entry.is_sidechain, time) {
                for part in parts.iter().filter(|part| kind_is(part, "text")) {
                    for (number, text) in part.text.as_deref().unwrap_or_default().lines().filter_map(step_line) {
                        read.steps.push(StepMark { number, text, time: time.to_string() });
                    }
                }
            }
            for part in parts.iter().filter(|part| kind_is(part, "tool_use") && part.name.as_deref() == Some("Bash")) {
                if let (Some(id), Some(command)) = (part.id.as_deref(), part.command.as_deref()) {
                    read.uses.push(BashUse {
                        id: id.to_string(),
                        command: command.to_string(),
                        time: time.map(str::to_string),
                        message: message.id.as_ref().map(|id| key_of(&id.0)),
                        command_key: key_of(command.trim()),
                        sidechain: entry.is_sidechain,
                    });
                }
            }
            add_reply(time, entry.is_sidechain, &message, read);
        }
        "user" => {
            for part in parts.iter().filter(|part| kind_is(part, "tool_result")) {
                let Some(id) = part.tool_use_id.as_deref() else { continue };
                // Claude Code writes the call and its result into the same file.
                let Some(used) = read.uses.iter().position(|bash| bash.id == id) else { continue };
                let text = result_text(part);
                read.results.push(BashResult { used: used as u32, exit: exit_of(part.is_error.unwrap_or(false), &text), tail: tail_of(&text) });
            }
        }
        _ => {}
    }
}

/// Adds what the complete lines of a block of a transcript give (ticket
/// the-parsed-chat-file-is-small-and-nobody), then each list of the file gives back its spare room:
/// a list that doubles holds about 1.4 times its rows.
fn read_lines(block: &[u8], read: &mut Transcript) {
    let all = read.all;
    for line in block.split(|&byte| byte == b'\n') {
        if let Ok(line) = std::str::from_utf8(line) {
            read_transcript_line(line, all, read);
        }
    }
    read.replies.shrink_to_fit();
    read.models.shrink_to_fit();
    read.uses.shrink_to_fit();
    read.results.shrink_to_fit();
    read.steps.shrink_to_fit();
    read.waits.shrink_to_fit();
}

/// What a reader needs of a transcript (ticket the-parsed-chat-file-is-small-and-nobody): the token
/// window needs the replies only, a task read needs all.
#[derive(Clone, Copy, PartialEq)]
enum Need {
    Replies,
    All,
}

/// What the task list knows of one transcript: where the last read ended, the modification time,
/// and what the complete lines before it gave. Each reader shares the kept file.
struct ReadTranscript {
    next: u64,
    modified: Option<std::time::SystemTime>,
    transcript: Arc<Transcript>,
    /// The time of the last ask in milliseconds since the Unix epoch (ticket
    /// chat-files-leave-the-memory-of-the-host).
    asked: u64,
}

/// The reads of each transcript by path. The task list asks every 5 s; a transcript that did not
/// change is not read again, and one that grew is read from where the last read ended.
static TRANSCRIPTS: std::sync::OnceLock<std::sync::Mutex<HashMap<PathBuf, ReadTranscript>>> = std::sync::OnceLock::new();

/// An entry of `TRANSCRIPTS` that no reader asked for in this time leaves (ticket
/// chat-files-leave-the-memory-of-the-host, user decision 3 of the-host-keeps-less-in-memory).
const TRANSCRIPT_KEEP_MS: u64 = 15 * 60 * 1000;

/// The sweep of `TRANSCRIPTS` looks at the list at most this often.
const TRANSCRIPT_SWEEP_MS: u64 = 60 * 1000;

/// The time of the last sweep of `TRANSCRIPTS`, in milliseconds since the Unix epoch.
static TRANSCRIPT_SWEPT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// What a transcript gives, through the cache: the kept file itself, and no copy of it. A file that
/// is now shorter is read from the start, and so is a kept file with replies only when the reader
/// needs all. A file that grows while a reader still holds it gets a copy of its own for the new
/// lines; the reader keeps what it has.
fn transcript_of(path: &Path, need: Need) -> Arc<Transcript> {
    let Ok(meta) = fs::metadata(path) else { return Arc::default() };
    let (len, modified) = (meta.len(), meta.modified().ok());
    let mut cache = TRANSCRIPTS.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let kept = cache.remove(path);
    // A kept file that holds all stays so, also for the token window.
    let all = need == Need::All || kept.as_ref().is_some_and(|kept| kept.transcript.all);
    let known = kept.filter(|known| known.next <= len && known.transcript.all == all);
    let mut read = known.unwrap_or_else(|| ReadTranscript { next: 0, modified: None, transcript: Arc::new(Transcript { all, ..Transcript::default() }), asked: 0 });
    read.asked = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64);
    if read.modified != modified || read.next == 0 {
        if let Ok(mut file) = fs::File::open(path) {
            let mut bytes = Vec::new();
            if file.seek(SeekFrom::Start(read.next)).is_ok() && file.read_to_end(&mut bytes).is_ok() {
                // Claude Code can be in the middle of a line. Use complete lines only.
                if let Some(end) = bytes.iter().rposition(|&byte| byte == b'\n') {
                    read_lines(&bytes[..end], Arc::make_mut(&mut read.transcript));
                    read.next += end as u64 + 1;
                }
                read.modified = modified;
            }
        }
    }
    let transcript = read.transcript.clone();
    cache.insert(path.to_path_buf(), read);
    transcript
}

/// Drops each entry whose last ask is `TRANSCRIPT_KEEP_MS` or more before `now` (milliseconds since
/// the Unix epoch). A later ask reads the file again from the start, once.
fn sweep_transcripts(cache: &mut HashMap<PathBuf, ReadTranscript>, now: u64) {
    cache.retain(|_, read| now.saturating_sub(read.asked) < TRANSCRIPT_KEEP_MS);
}

/// True at most once each `TRANSCRIPT_SWEEP_MS`: it then sets `swept` to `now`.
fn sweep_due(swept: &std::sync::atomic::AtomicU64, now: u64) -> bool {
    use std::sync::atomic::Ordering;
    let last = swept.load(Ordering::Relaxed);
    now.abs_diff(last) >= TRANSCRIPT_SWEEP_MS && swept.compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed).is_ok()
}

/// The time rule of the parsed chat files for the task read (ticket
/// chat-files-leave-the-memory-of-the-host): it needs no file operation and looks at the list at
/// most once a minute.
pub(crate) fn sweep_kept_transcripts(now: u64) {
    if sweep_due(&TRANSCRIPT_SWEPT, now) {
        sweep_transcripts(&mut TRANSCRIPTS.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner()), now);
    }
}

/// The compute rule (ticket chat-files-leave-the-memory-of-the-host): the chat files of a quiet task
/// leave the list after the compute of its facts.
pub(crate) fn forget_transcripts<'a>(paths: impl IntoIterator<Item = &'a Path>) {
    let mut cache = TRANSCRIPTS.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    for path in paths {
        cache.remove(path);
    }
}

/// Whether the list of parsed chat files holds this path (tests of other modules).
#[cfg(test)]
pub(crate) fn transcript_kept(path: &Path) -> bool {
    TRANSCRIPTS.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner()).contains_key(path)
}

/// What the transcript index knows of one folder of `projects` (ticket
/// the-host-stops-the-search-for-the-chat): its modification time and the time of its last list,
/// the ids of its `<id>.jsonl` files and the names of its folders (`<id>` holds the agents of a
/// session).
struct IndexedFolder {
    modified: Option<std::time::SystemTime>,
    listed: std::time::SystemTime,
    sessions: std::collections::HashSet<String>,
    folders: std::collections::HashSet<String>,
}

/// The transcript index of one `projects` folder: its folders by path, and when it was refreshed.
#[derive(Default)]
struct TranscriptIndex {
    refreshed: Option<std::time::Instant>,
    folders: std::collections::BTreeMap<PathBuf, IndexedFolder>,
}

/// The transcript index of each `projects` folder. The task list asks for the transcripts of each
/// session of each task every 5 s; a list of every folder for each of them was the load of an idle
/// Dispatch (ticket the-host-stops-the-search-for-the-chat).
static TRANSCRIPT_INDEX: std::sync::OnceLock<std::sync::Mutex<HashMap<PathBuf, TranscriptIndex>>> = std::sync::OnceLock::new();

/// The bytes of a parsed transcript on the heap (ticket measure-the-memory-of-the-host-and-name).
fn transcript_bytes(transcript: &Transcript) -> usize {
    use crate::core::size::{list, maybe_text, text};
    let models: usize = transcript.models.iter().map(text).sum();
    let newest = transcript.newest.as_ref().map_or(0, |(_, time)| text(time));
    let uses: usize = transcript.uses.iter().map(|used| text(&used.id) + text(&used.command) + maybe_text(&used.time)).sum();
    let results: usize = transcript.results.iter().map(|result| text(&result.tail)).sum();
    let steps: usize = transcript.steps.iter().map(|step| text(&step.text) + text(&step.time)).sum();
    let waits: usize = transcript.waits.iter().map(|(from, to)| text(from) + text(to)).sum();
    list(&transcript.replies) + list(&transcript.models) + models + newest + list(&transcript.uses) + uses + list(&transcript.results) + results + list(&transcript.steps) + steps + maybe_text(&transcript.first_time) + maybe_text(&transcript.last_time) + list(&transcript.waits) + waits
}

/// The size of the kept reads of the transcripts.
fn transcripts_size(cache: &HashMap<PathBuf, ReadTranscript>) -> crate::core::KeptSize {
    let bytes = crate::core::size::map(cache) + cache.iter().map(|(path, read)| crate::core::size::path(path) + transcript_bytes(&read.transcript)).sum::<usize>();
    let replies: usize = cache.values().map(|read| read.transcript.replies.len()).sum();
    let uses: usize = cache.values().map(|read| read.transcript.uses.len()).sum();
    crate::core::KeptSize { name: "transcripts", entries: cache.len(), bytes, note: format!("{replies} replies, {uses} bash uses; an entry leaves 15 minutes after its last ask, the files of a quiet task after the compute of its facts") }
}

/// The size of the transcript index: one entry per indexed chat folder.
fn transcript_index_size(index: &HashMap<PathBuf, TranscriptIndex>) -> crate::core::KeptSize {
    use crate::core::size::{map, path, set, text, tree};
    let mut entries = 0;
    let (mut sessions, mut folders) = (0, 0);
    let mut bytes = map(index);
    for (root, kept) in index {
        bytes += path(root) + tree(&kept.folders);
        for (folder, indexed) in &kept.folders {
            entries += 1;
            sessions += indexed.sessions.len();
            folders += indexed.folders.len();
            bytes += path(folder) + set(&indexed.sessions) + set(&indexed.folders) + indexed.sessions.iter().chain(&indexed.folders).map(text).sum::<usize>();
        }
    }
    crate::core::KeptSize { name: "transcript_index", entries, bytes, note: format!("{sessions} session ids, {folders} agent folder names") }
}

/// The sizes of the kept lists of this module, one lock at a time.
pub(crate) fn kept_sizes() -> Vec<crate::core::KeptSize> {
    let transcripts = transcripts_size(&TRANSCRIPTS.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner()));
    let index = transcript_index_size(&TRANSCRIPT_INDEX.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner()));
    vec![transcripts, index]
}

/// The shortest time between two refreshes of an index: 2 s.
#[cfg(not(test))]
fn index_refresh() -> std::time::Duration {
    std::time::Duration::from_secs(2)
}

/// The tests write a transcript and ask for it at once: there the time between two refreshes is
/// zero, unless a test sets it in milliseconds (the measuring test of the task reads sets the 2 s).
#[cfg(test)]
pub(crate) static INDEX_REFRESH_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[cfg(test)]
fn index_refresh() -> std::time::Duration {
    std::time::Duration::from_millis(INDEX_REFRESH_MS.load(std::sync::atomic::Ordering::Relaxed))
}

/// A folder whose modification time is less than this before its last list is listed again: a file
/// made in the same clock tick as that list leaves the time as it was.
const INDEX_RECENT: std::time::Duration = std::time::Duration::from_secs(5);

impl TranscriptIndex {
    /// Lists `projects`, takes the modification time of each folder in it, and lists again only a
    /// folder that is new, whose time changed, or whose time is recent. A new transcript makes its
    /// folder newer; an append to a transcript needs no new list. A folder that is gone leaves.
    ///
    /// While the watch holds `projects` (ticket the-worker-list-and-the-chat-list-learn) it takes
    /// the marks of the index first. With no mark it asks no file. After the mark "folder list" it
    /// lists `projects` and takes the new and the gone folders by name, and it lists each marked
    /// chat folder again. The first refresh, a lost signal and the safety look refresh as above.
    fn refresh(&mut self, projects: &Path) {
        if self.refreshed.is_some_and(|at| at.elapsed() < index_refresh()) {
            return;
        }
        let take = crate::core::watch::take_index(projects);
        let watched = take.is_some();
        if let Some(take) = take.filter(|take| !take.all && self.refreshed.is_some()) {
            let mut lists = 0;
            let mut listed = std::collections::HashSet::new();
            if take.list {
                lists += 1;
                let mut seen = std::collections::HashSet::new();
                for entry in fs::read_dir(projects).into_iter().flatten().flatten() {
                    if entry.file_type().is_ok_and(|kind| kind.is_file()) {
                        continue;
                    }
                    let path = entry.path();
                    if !self.folders.contains_key(&path) {
                        lists += 1;
                        if let Some(folder) = list_index_folder(&path, None) {
                            self.folders.insert(path.clone(), folder);
                        }
                        listed.insert(path.clone());
                    }
                    seen.insert(path);
                }
                self.folders.retain(|path, _| seen.contains(path));
            }
            for name in &take.folders {
                let path = projects.join(name);
                if !listed.insert(path.clone()) {
                    continue;
                }
                lists += 1;
                match list_index_folder(&path, None) {
                    Some(folder) => self.folders.insert(path, folder),
                    None => self.folders.remove(&path),
                };
            }
            crate::core::watch::note_index(projects, lists);
            self.refreshed = Some(std::time::Instant::now());
            return;
        }
        let mut lists = 1;
        let mut seen = std::collections::HashSet::new();
        for entry in fs::read_dir(projects).into_iter().flatten().flatten() {
            if entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            // The folder itself gives its time: on Windows the list of its parent can give the time
            // before its last change.
            let path = entry.path();
            let Some(meta) = fs::metadata(&path).ok().filter(|meta| meta.is_dir()) else { continue };
            let modified = meta.modified().ok();
            seen.insert(path.clone());
            if let Some(known) = self.folders.get(&path) {
                let settled = modified.is_some_and(|time| known.listed.duration_since(time).is_ok_and(|age| age >= INDEX_RECENT));
                if known.modified == modified && settled {
                    continue;
                }
            }
            lists += 1;
            let folder = list_index_folder(&path, modified).unwrap_or_else(|| IndexedFolder { modified, listed: std::time::SystemTime::now(), sessions: Default::default(), folders: Default::default() });
            self.folders.insert(path, folder);
        }
        self.folders.retain(|path, _| seen.contains(path));
        self.refreshed = Some(std::time::Instant::now());
        if watched {
            crate::core::watch::note_index(projects, lists);
        }
    }
}

/// One list of a chat folder for the transcript index, with the modification time `modified`; none
/// when the folder cannot be listed.
fn list_index_folder(path: &Path, modified: Option<std::time::SystemTime>) -> Option<IndexedFolder> {
    let listed = std::time::SystemTime::now();
    let mut folder = IndexedFolder { modified, listed, sessions: Default::default(), folders: Default::default() };
    for item in fs::read_dir(path).ok()?.flatten() {
        let (Ok(kind), Ok(name)) = (item.file_type(), item.file_name().into_string()) else { continue };
        if kind.is_dir() {
            folder.folders.insert(name);
        } else if let Some(id) = name.strip_suffix(".jsonl") {
            folder.sessions.insert(id.to_string());
        }
    }
    Some(folder)
}

/// An id that can be a part of a path.
fn valid_session(session: &str) -> bool {
    !session.is_empty() && session.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// The transcripts of a session in every folder of `projects`, and the agents beside them.
fn transcripts_of(projects: &Path, session: &str) -> Vec<PathBuf> {
    let paths = indexed_transcripts(projects, session);
    let mut files: Vec<PathBuf> = paths.iter().map(|(path, _)| path.clone()).collect();
    // Most sessions have no agents: only a session with its folder `<id>` can have them.
    for (path, _) in paths.iter().filter(|(_, folder)| *folder) {
        let agents = fs::read_dir(path.with_extension("").join("subagents")).into_iter().flatten().flatten().map(|entry| entry.path());
        files.extend(agents.filter(|agent| {
            let name = agent.file_name().and_then(|name| name.to_str()).unwrap_or_default();
            name.starts_with("agent-") && name.ends_with(".jsonl")
        }));
    }
    files
}

/// The replies of one session and its agents, through the cache of the task list (ticket
/// token-usage): `each` gets each reply row, its model name (`unknown` without one) and `true` when
/// the reply comes from an `agent-*.jsonl` file of the session or is an agent line of its
/// transcript. A reply on several lines comes several times; the caller counts it once by its id
/// key. An id that is no session id gives none. A file that changed last before `since`
/// (milliseconds since the Unix epoch) has no reply in the range and is not opened. The token
/// window needs the replies only: a file that no task read asked for holds nothing else.
pub(crate) fn session_replies(projects: &Path, session: &str, since: u64, mut each: impl FnMut(&Reply, &str, bool)) {
    if !valid_session(session) {
        return;
    }
    for file in transcripts_of(projects, session) {
        if modified_millis(&file).is_some_and(|modified| modified < since) {
            continue;
        }
        let agent_file = file.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.starts_with("agent-"));
        let transcript = transcript_of(&file, Need::Replies);
        for reply in &transcript.replies {
            each(reply, transcript.model_of(reply), agent_file || reply.sidechain);
        }
    }
}

/// The change time of a file in milliseconds since the Unix epoch.
pub(crate) fn modified_millis(path: &Path) -> Option<u64> {
    let modified = fs::metadata(path).ok()?.modified().ok()?;
    Some(modified.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64)
}

/// Whether one of the sessions has a transcript in a folder of `projects` (ticket report-check): a
/// task without one on this machine has no evidence to check its report against. An id that is no
/// session id counts as none.
pub fn has_transcript(projects: &Path, sessions: &[String]) -> bool {
    sessions.iter().any(|session| valid_session(session) && !find_transcripts(projects, session).is_empty())
}

/// One transcript file with its length and modification time.
#[derive(Clone, Debug, PartialEq)]
pub struct FileStamp {
    pub path: PathBuf,
    pub len: u64,
    pub modified: Option<std::time::SystemTime>,
}

/// The main transcripts and the agent files of the sessions, as the token and evidence functions
/// read them, each with its length and modification time (ticket
/// the-host-stops-the-search-for-the-chat): while these stay the same, the task list keeps what
/// they gave. A file that is gone has the length 0 and no time; an id that is no session id is left
/// out.
pub fn transcript_stamps(projects: &Path, sessions: &[String]) -> Vec<FileStamp> {
    sessions
        .iter()
        .filter(|session| valid_session(session))
        .flat_map(|session| transcripts_of(projects, session))
        .map(|path| {
            let meta = fs::metadata(&path).ok();
            FileStamp { len: meta.as_ref().map_or(0, |meta| meta.len()), modified: meta.and_then(|meta| meta.modified().ok()), path }
        })
        .collect()
}

/// The tokens of the sessions of a task per model (ticket task-tokens): the transcripts of each
/// session in every folder of `projects`, and the agents beside them. A reply counts once over all
/// files of all sessions: Claude Code writes one reply on several lines, and a work run of an older
/// script that resumed the plan session as a copy repeats its replies. A reply without a model counts under
/// `unknown`. Sorted by model; an id that is no session id is left out.
pub fn token_usage(projects: &Path, sessions: &[String]) -> Vec<ModelUsage> {
    let mut seen = std::collections::HashSet::new();
    let mut sums: std::collections::BTreeMap<String, ModelUsage> = std::collections::BTreeMap::new();
    for session in sessions {
        if !valid_session(session) {
            continue;
        }
        for file in transcripts_of(projects, session) {
            let transcript = transcript_of(&file, Need::All);
            for reply in &transcript.replies {
                if seen.insert(reply.id) {
                    add_to_model(&mut sums, transcript.model_of(reply), reply);
                }
            }
        }
    }
    sums.into_values().collect()
}

/// Adds the counts of a reply to the sum of its model; only a new model takes a new text.
fn add_to_model(sums: &mut std::collections::BTreeMap<String, ModelUsage>, model: &str, reply: &Reply) {
    if !sums.contains_key(model) {
        sums.insert(model.to_string(), ModelUsage { model: model.to_string(), ..ModelUsage::default() });
    }
    let Some(sum) = sums.get_mut(model) else { return };
    sum.input += reply.input;
    sum.cache_write += reply.cache_write;
    sum.cache_read += reply.cache_read;
    sum.output += reply.output;
}

/// The tokens of each run of a task (ticket run-tokens): `runs` are the `(run, session id)` lines
/// of the session file, in its order. The rule of `token_usage` holds over all runs: a reply counts
/// once, under the first run that has it, so a copy that repeats the replies of its parent counts
/// only its own, and the sum of the runs equals the total of the task. The agents of a session count
/// for its run. A session without a transcript on this computer, or with an id that is no session
/// id, gives no entry.
///
/// The steps, repeats and context of a run (ticket cost-of-a-run-on-the-task-card) come from the
/// main transcripts of its session only, not from its agents. A step is a reply with its own message
/// id, counted once per session: a resumed copy counts the steps that it copied too, because they are
/// in its context. A repeat is a step with a Bash command whose trimmed text an earlier step of the
/// session ran; a tool call id counts once. The context is that of the last main reply of the newest
/// transcript of the session.
///
/// The peak of a run (ticket cost-of-a-task-in-its-report-and-per) is the largest context of a main
/// reply of its session; its end is the time of the newest main reply, compared as a parsed time.
pub fn run_token_usage(projects: &Path, runs: &[(String, String)]) -> Vec<RunUsage> {
    let mut seen = std::collections::HashSet::new();
    let mut list = Vec::new();
    for (run, session) in runs {
        if !valid_session(session) {
            continue;
        }
        let files = transcripts_of(projects, session);
        if files.is_empty() {
            continue;
        }
        let mains = find_transcripts(projects, session);
        // The kept files of the session: the sets below hold number keys, and texts of these files.
        let transcripts: Vec<Arc<Transcript>> = files.iter().map(|file| transcript_of(file, Need::All)).collect();
        let (mut steps, mut tools, mut commands, mut repeats) = (std::collections::HashSet::new(), std::collections::HashSet::new(), std::collections::HashSet::new(), std::collections::HashSet::new());
        let (mut context, mut peak) = (0, 0);
        let mut ended: Option<(u64, &String)> = None;
        let mut started: Option<(u64, &String)> = None;
        let mut waits = std::collections::BTreeSet::new();
        let mut sums: std::collections::BTreeMap<String, ModelUsage> = std::collections::BTreeMap::new();
        for (file, transcript) in files.iter().zip(&transcripts) {
            if mains.contains(file) {
                for reply in transcript.replies.iter().filter(|reply| !reply.sidechain) {
                    steps.insert(reply.id);
                    let size = reply.input + reply.cache_write + reply.cache_read;
                    if mains.first() == Some(file) {
                        context = size;
                    }
                    peak = peak.max(size);
                }
                // The file keeps its first main reply with the largest time; the first file wins too.
                if let Some((at, time)) = transcript.newest.as_ref() {
                    if ended.is_none_or(|(newest, _)| *at > newest) {
                        ended = Some((*at, time));
                    }
                }
                if let Some((at, time)) = transcript.first_time.as_ref().and_then(|time| Some((crate::core::tokens::parse_time(time)?, time))) {
                    if started.is_none_or(|(oldest, _)| at < oldest) {
                        started = Some((at, time));
                    }
                }
                waits.extend(&transcript.waits);
                for bash in transcript.uses.iter().filter(|bash| !bash.sidechain) {
                    if !tools.insert(bash.id.as_str()) {
                        continue;
                    }
                    if let (true, Some(message)) = (commands.contains(&bash.command_key), bash.message) {
                        repeats.insert(message);
                    }
                    commands.insert(bash.command_key);
                }
            }
            for reply in &transcript.replies {
                if seen.insert(reply.id) {
                    add_to_model(&mut sums, transcript.model_of(reply), reply);
                }
            }
        }
        list.push(RunUsage {
            run: run.clone(),
            session: session.clone(),
            models: sums.into_values().collect(),
            steps: steps.len() as u64,
            repeats: repeats.len() as u64,
            context,
            peak,
            ended: ended.map(|(_, time)| time.clone()),
            started: started.map(|(_, time)| time.clone()),
            waited: waits.iter().filter_map(|(from, to)| Some(crate::core::tokens::parse_time(to)?.saturating_sub(crate::core::tokens::parse_time(from)?))).sum(),
        });
    }
    list
}

/// The Bash commands of the runs of a task with their results (ticket task-evidence): `runs` are
/// the `(run, session id)` lines of the session file, in its order. The transcripts of each session
/// and its agents count (decision 3). A tool call counts once over all sessions, under the first
/// run that has it: a work run of an older script that resumed the plan session as a copy repeats its lines. A call
/// without a result has the exit `unknown` and no output. Sorted by the time of the call; an id
/// that is no session id is left out.
pub fn evidence_of(projects: &Path, runs: &[(String, String)]) -> Vec<Evidence> {
    // The kept files of the runs, in their order: the lists below point into them.
    let mut files: Vec<(&str, Arc<Transcript>)> = Vec::new();
    for (run, session) in runs {
        if !valid_session(session) {
            continue;
        }
        for file in transcripts_of(projects, session) {
            files.push((run, transcript_of(&file, Need::All)));
        }
    }
    let mut seen = std::collections::HashSet::new();
    let mut uses: Vec<(&str, &BashUse)> = Vec::new();
    let mut results: HashMap<&str, &BashResult> = HashMap::new();
    for (run, transcript) in &files {
        for bash in &transcript.uses {
            if seen.insert(bash.id.as_str()) {
                uses.push((run, bash));
            }
        }
        // The first result of a tool call id counts, also from another file than its call.
        for result in &transcript.results {
            if let Some(bash) = transcript.uses.get(result.used as usize) {
                results.entry(bash.id.as_str()).or_insert(result);
            }
        }
    }
    // Only what the list gives back is copied; the tail text gives its lines again.
    let mut list: Vec<Evidence> = uses
        .into_iter()
        .map(|(run, bash)| {
            let result = results.get(bash.id.as_str());
            Evidence {
                exit: result.and_then(|result| result.exit).map_or_else(|| "unknown".to_string(), |number| number.to_string()),
                output_tail: result.map(|result| result.tail.split_terminator('\n').map(str::to_string).collect()).unwrap_or_default(),
                id: bash.id.clone(),
                time: bash.time.clone(),
                stage: run.to_uppercase(),
                command: bash.command.clone(),
            }
        })
        .collect();
    list.sort_by(|a, b| a.time.cmp(&b.time));
    list
}

/// The steps that the work runs of a task started (ticket under-work-run-i-want-to-see-bullets-of):
/// `runs` are the `(run, session id)` lines of the session file. Only the main transcript of a `work`
/// run counts. The first mark of a number wins, so a summary at the end of a run moves no step and a
/// resumed copy that repeats old lines changes nothing. Sorted by the number.
pub fn step_marks(projects: &Path, runs: &[(String, String)]) -> Vec<StepMark> {
    let mut marks: std::collections::BTreeMap<u32, StepMark> = std::collections::BTreeMap::new();
    for (_, session) in runs.iter().filter(|(run, session)| run == "work" && valid_session(session)) {
        for file in find_transcripts(projects, session) {
            for mark in &transcript_of(&file, Need::All).steps {
                match marks.get(&mark.number) {
                    Some(known) if known.time <= mark.time => {}
                    _ => {
                        marks.insert(mark.number, mark.clone());
                    }
                }
            }
        }
    }
    marks.into_values().collect()
}

/// The waits of the work runs of a task for a prompt of the user (ticket
/// title-step-timer-counts-the-wait-for-the): `runs` are the `(run, session id)` lines of the session
/// file. Only the main transcript of a `work` run counts, as in `step_marks`. A resumed copy repeats
/// the old lines, so a wait counts once. Sorted by the start of the wait.
pub fn work_waits(projects: &Path, runs: &[(String, String)]) -> Vec<(String, String)> {
    let mut waits = std::collections::BTreeSet::new();
    for (_, session) in runs.iter().filter(|(run, session)| run == "work" && valid_session(session)) {
        for file in find_transcripts(projects, session) {
            for wait in &transcript_of(&file, Need::All).waits {
                if !waits.contains(wait) {
                    waits.insert(wait.clone());
                }
            }
        }
    }
    waits.into_iter().collect()
}

/// What a session and its agents did since the last read: the worker view of the Map asks
/// again and again with the positions it got.
pub fn session_flow(core: &Core, session: String, from: HashMap<String, u64>) -> Result<Vec<FlowFile>, String> {
    let projects = core.home_dir()?.join(".claude").join("projects");
    flow_of(&projects, &session, &from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const ASSISTANT: &str = r#"{"type":"assistant","timestamp":"2026-11-09T10:00:00Z","message":{"id":"msg_1","model":"claude-fable-5-1","content":[{"type":"text","text":"Setting the\nthreshold."},{"type":"tool_use","id":"toolu_1","name":"Edit","input":{"file_path":"config/raid.json","old_string":"a\nb","new_string":"a\nb\nc"}}],"usage":{"input_tokens":2,"cache_creation_input_tokens":100,"cache_read_input_tokens":1000,"output_tokens":50}}}"#;
    const RESULT: &str = r#"{"type":"user","timestamp":"2026-11-09T10:00:03Z","message":{"role":"user","content":[{"tool_use_id":"toolu_1","type":"tool_result","content":"ok","is_error":true}]}}"#;
    const SIDE: &str = r#"{"type":"assistant","isSidechain":true,"timestamp":"t","message":{"id":"msg_2","content":[{"type":"tool_use","id":"toolu_2","name":"Read","input":{"file_path":"x"}}]}}"#;
    const OTHER: &str = r#"{"type":"api-request-blob","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_9","name":"Read","input":{}}]}}"#;

    #[test]
    fn a_reply_gives_its_message_its_tool_call_and_its_tokens() {
        let mut events = Vec::new();
        read_flow_line(ASSISTANT, true, &mut events);
        read_flow_line(RESULT, true, &mut events);
        read_flow_line(OTHER, true, &mut events);
        assert_eq!(events.len(), 4, "{events:?}");
        assert_eq!(events[0].kind, "text");
        assert_eq!(events[0].text.as_deref(), Some("Setting the threshold."));
        let tool = &events[1];
        assert_eq!((tool.kind, tool.name.as_deref(), tool.detail.as_deref()), ("tool", Some("Edit"), Some("config/raid.json")));
        assert_eq!((tool.file.as_deref(), tool.added, tool.removed), (Some("config/raid.json"), Some(3), Some(2)));
        assert_eq!((events[2].kind, events[2].id.as_deref(), events[2].context, events[2].output), ("tokens", Some("msg_1"), Some(1102), Some(50)));
        assert_eq!(events[2].model.as_deref(), Some("claude-fable-5-1"));
        assert_eq!((events[3].kind, events[3].id.as_deref(), events[3].error), ("result", Some("toolu_1"), true));
    }

    #[test]
    fn the_session_leaves_out_the_lines_of_its_agents() {
        let mut events = Vec::new();
        read_flow_line(SIDE, true, &mut events);
        assert!(events.is_empty());
        read_flow_line(SIDE, false, &mut events);
        assert_eq!(events.len(), 1);
    }

    #[test]
    fn a_read_continues_where_the_last_one_ended_and_finds_the_agents() {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let projects = std::env::temp_dir().join(format!("dispatch-flow-test-{nanos}"));
        let folder = projects.join("E--project");
        let session = "11111111-2222-3333-4444-555555555555";
        fs::create_dir_all(folder.join(session).join("subagents")).unwrap();
        let main = folder.join(format!("{session}.jsonl"));
        let cut = 30;
        fs::write(&main, format!("{ASSISTANT}\n{}", &RESULT[..cut])).unwrap();
        let agents = folder.join(session).join("subagents");
        fs::write(agents.join("agent-abc.jsonl"), format!("{RESULT}\n")).unwrap();
        fs::write(agents.join("agent-abc.meta.json"), r#"{"description":"alert sound","toolUseId":"toolu_7","finished":true}"#).unwrap();

        let files = flow_of(&projects, session, &HashMap::new()).unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!((files[0].key.as_str(), files[0].events.len(), files[0].restart), ("main", 3, true));
        // The half line at the end waits for the next read.
        assert_eq!(files[0].next, ASSISTANT.len() as u64 + 1);
        assert_eq!((files[1].key.as_str(), files[1].description.as_deref(), files[1].tool_use_id.as_deref(), files[1].finished), ("abc", Some("alert sound"), Some("toolu_7"), true));

        // Claude Code finishes the line; the next read gives only the new event.
        let mut file = fs::OpenOptions::new().append(true).open(&main).unwrap();
        file.write_all(&RESULT.as_bytes()[cut..]).unwrap();
        file.write_all(b"\n").unwrap();
        let from = HashMap::from([("main".to_string(), files[0].next), ("abc".to_string(), files[1].next)]);
        let files = flow_of(&projects, session, &from).unwrap();
        assert_eq!((files[0].events.len(), files[0].events[0].kind, files[0].restart), (1, "result", false));
        assert!(files[1].events.is_empty());
        assert!(flow_of(&projects, "../x", &HashMap::new()).is_err());

        // The same id in a second folder, changed later: its transcript is the session, and the
        // agents of both folders count.
        std::thread::sleep(std::time::Duration::from_millis(20));
        let moved = projects.join("d--project");
        fs::create_dir_all(moved.join(session).join("subagents")).unwrap();
        fs::write(moved.join(session).join("subagents").join("agent-xyz.jsonl"), "").unwrap();
        fs::write(moved.join(format!("{session}.jsonl")), format!("{RESULT}\n")).unwrap();
        let files = flow_of(&projects, session, &HashMap::new()).unwrap();
        let keys: Vec<&str> = files.iter().map(|file| file.key.as_str()).collect();
        assert_eq!(keys, ["main", "abc", "xyz"]);
        assert_eq!(files[0].events.len(), 1, "the newer transcript has one result");
        fs::remove_dir_all(&projects).unwrap();
    }

    /// A scratch folder of transcripts for one test.
    fn scratch_projects(name: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let projects = std::env::temp_dir().join(format!("dispatch-tokens-{name}-{nanos}"));
        fs::create_dir_all(projects.join("D--project")).unwrap();
        projects
    }

    /// An assistant line of a reply with its id, model and usage.
    fn reply_line(id: &str, model: &str, input: u64, write: u64, read: u64, output: u64) -> String {
        format!(
            r#"{{"type":"assistant","timestamp":"t","message":{{"id":"{id}","model":"{model}","content":[{{"type":"text","text":"x"}}],"usage":{{"input_tokens":{input},"cache_creation_input_tokens":{write},"cache_read_input_tokens":{read},"output_tokens":{output}}}}}}}"#
        )
    }

    #[test]
    fn a_reply_on_two_lines_counts_once() {
        let projects = scratch_projects("twice");
        let session = "11111111-0000-0000-0000-000000000001";
        let line = reply_line("msg_a", "claude-fable-5-1", 2, 100, 1000, 50);
        // Claude Code writes the text and the tool call of one reply as two lines with the same id.
        fs::write(projects.join("D--project").join(format!("{session}.jsonl")), format!("{line}\n{line}\n{RESULT}\n")).unwrap();
        let usage = token_usage(&projects, &[session.to_string()]);
        assert_eq!(usage, [ModelUsage { model: "claude-fable-5-1".into(), input: 2, cache_write: 100, cache_read: 1000, output: 50 }]);
        fs::remove_dir_all(&projects).unwrap();
    }

    #[test]
    fn the_tokens_of_a_task_sum_both_sessions_and_their_agents_per_model() {
        let projects = scratch_projects("task");
        let folder = projects.join("D--project");
        let (plan, work) = ("22222222-0000-0000-0000-00000000000a", "22222222-0000-0000-0000-00000000000b");
        let first = reply_line("msg_1", "claude-fable-5-1", 1, 10, 100, 5);
        let second = reply_line("msg_2", "claude-fable-5-1", 2, 20, 200, 6);
        fs::write(folder.join(format!("{plan}.jsonl")), format!("{first}\n{second}\n")).unwrap();
        // The work run is a copy of the plan session: it repeats the plan replies, then adds its own.
        let third = reply_line("msg_3", "claude-opus-5-5", 3, 30, 300, 7);
        fs::write(folder.join(format!("{work}.jsonl")), format!("{first}\n{second}\n{third}\n")).unwrap();
        // An agent of the work run, with a reply that the session transcript does not have.
        let agents = folder.join(work).join("subagents");
        fs::create_dir_all(&agents).unwrap();
        fs::write(agents.join("agent-x.jsonl"), format!("{}\n", reply_line("msg_4", "claude-haiku-5-5", 4, 40, 400, 8))).unwrap();
        fs::write(agents.join("agent-x.meta.json"), r#"{"description":"search"}"#).unwrap();

        let sessions = [plan.to_string(), work.to_string(), "../x".to_string()];
        let usage = token_usage(&projects, &sessions);
        assert_eq!(
            usage,
            [
                ModelUsage { model: "claude-fable-5-1".into(), input: 3, cache_write: 30, cache_read: 300, output: 11 },
                ModelUsage { model: "claude-haiku-5-5".into(), input: 4, cache_write: 40, cache_read: 400, output: 8 },
                ModelUsage { model: "claude-opus-5-5".into(), input: 3, cache_write: 30, cache_read: 300, output: 7 },
            ]
        );

        // The work run goes on: the next read gives the new reply, also with an unchanged length elsewhere.
        std::thread::sleep(std::time::Duration::from_millis(20));
        let mut file = fs::OpenOptions::new().append(true).open(folder.join(format!("{work}.jsonl"))).unwrap();
        writeln!(file, "{}", reply_line("msg_5", "claude-opus-5-5", 1, 1, 1, 1)).unwrap();
        // A half line at the end waits for the next read.
        write!(file, "{}", &third[..20]).unwrap();
        drop(file);
        let usage = token_usage(&projects, &sessions);
        assert_eq!(usage[2], ModelUsage { model: "claude-opus-5-5".into(), input: 4, cache_write: 31, cache_read: 301, output: 8 });
        assert!(token_usage(&projects, &[]).is_empty());
        fs::remove_dir_all(&projects).unwrap();
    }

    #[test]
    fn the_tokens_of_each_run_sum_to_the_total_of_the_task() {
        let projects = scratch_projects("runs");
        let folder = projects.join("D--project");
        let (plan, work, gone) = ("33333333-0000-0000-0000-00000000000a", "33333333-0000-0000-0000-00000000000b", "33333333-0000-0000-0000-00000000000c");
        let first = reply_line("msg_p1", "claude-fable-5-1", 1, 10, 100, 5);
        fs::write(folder.join(format!("{plan}.jsonl")), format!("{first}\n")).unwrap();
        // The work run is a copy of the plan session: it repeats the plan reply, then adds its own.
        let second = reply_line("msg_w1", "claude-opus-5-5", 2, 20, 200, 6);
        fs::write(folder.join(format!("{work}.jsonl")), format!("{first}\n{second}\n")).unwrap();
        // One agent under each session; the agent of the work run repeats a plan reply too.
        for (session, line) in [(plan, reply_line("msg_pa", "claude-haiku-5-5", 3, 30, 300, 7)), (work, format!("{first}\n{}", reply_line("msg_wa", "claude-haiku-5-5", 4, 40, 400, 8)))] {
            let agents = folder.join(session).join("subagents");
            fs::create_dir_all(&agents).unwrap();
            fs::write(agents.join("agent-a.jsonl"), format!("{line}\n")).unwrap();
        }

        let runs = [("plan".to_string(), plan.to_string()), ("work".to_string(), work.to_string()), ("work".to_string(), gone.to_string()), ("work".to_string(), "../x".to_string())];
        let usage = run_token_usage(&projects, &runs);
        let fable = |input, write, read, output| ModelUsage { model: "claude-fable-5-1".into(), input, cache_write: write, cache_read: read, output };
        let haiku = |input, write, read, output| ModelUsage { model: "claude-haiku-5-5".into(), input, cache_write: write, cache_read: read, output };
        let opus = |input, write, read, output| ModelUsage { model: "claude-opus-5-5".into(), input, cache_write: write, cache_read: read, output };
        // The session without a transcript and the bad id give no entry.
        assert_eq!(
            usage,
            [
                RunUsage { run: "plan".into(), session: plan.into(), models: vec![fable(1, 10, 100, 5), haiku(3, 30, 300, 7)], steps: 1, repeats: 0, context: 111, peak: 111, ended: None, started: None, waited: 0 },
                // The copy counts the copied step too: it is in its context.
                RunUsage { run: "work".into(), session: work.into(), models: vec![haiku(4, 40, 400, 8), opus(2, 20, 200, 6)], steps: 2, repeats: 0, context: 222, peak: 222, ended: None, started: None, waited: 0 },
            ]
        );

        // The sum of the runs per model equals the total of the task.
        let mut sums: std::collections::BTreeMap<String, ModelUsage> = std::collections::BTreeMap::new();
        for model in usage.iter().flat_map(|run| run.models.iter()) {
            let sum = sums.entry(model.model.clone()).or_insert_with(|| ModelUsage { model: model.model.clone(), ..ModelUsage::default() });
            sum.input += model.input;
            sum.cache_write += model.cache_write;
            sum.cache_read += model.cache_read;
            sum.output += model.output;
        }
        let sessions: Vec<String> = runs.iter().map(|(_, id)| id.clone()).collect();
        assert_eq!(sums.into_values().collect::<Vec<_>>(), token_usage(&projects, &sessions));
        assert!(run_token_usage(&projects, &[]).is_empty());
        fs::remove_dir_all(&projects).unwrap();
    }

    /// An assistant line of a reply with Bash calls `(tool call id, command)` and a usage whose
    /// context is `context` (all cache read).
    fn bash_line(id: &str, calls: &[(&str, &str)], context: u64, sidechain: bool) -> String {
        let parts: Vec<Value> = calls.iter().map(|(tool, command)| serde_json::json!({"type": "tool_use", "id": tool, "name": "Bash", "input": {"command": command}})).collect();
        serde_json::json!({"type": "assistant", "isSidechain": sidechain, "timestamp": "t", "message": {"id": id, "model": "claude-opus-5-5", "content": parts, "usage": {"input_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": context, "output_tokens": 1}}}).to_string()
    }

    /// The run, steps, repeats and context of each run.
    fn counts_of(usage: &[RunUsage]) -> Vec<(String, u64, u64, u64)> {
        usage.iter().map(|run| (run.run.clone(), run.steps, run.repeats, run.context)).collect()
    }

    #[test]
    fn run_counts_steps_context_and_repeats() {
        let projects = scratch_projects("counts");
        let folder = projects.join("D--project");
        let (plan, work) = ("66666666-0000-0000-0000-00000000000a", "66666666-0000-0000-0000-00000000000b");
        let p1 = bash_line("msg_p1", &[("toolu_p1", "git status")], 100, false);
        let p2 = bash_line("msg_p2", &[("toolu_p2", " git diff ")], 200, false);
        fs::write(folder.join(format!("{plan}.jsonl")), format!("{p1}\n{p2}\n")).unwrap();
        let lines = [
            // The work run is a copy of the plan session: it repeats the plan lines and tool ids.
            p1.clone(),
            p2.clone(),
            // One reply on two lines: a text, then a Bash call that the copied part ran.
            reply_line("msg_w1", "claude-opus-5-5", 0, 0, 300, 1),
            bash_line("msg_w1", &[("toolu_w1", "git status")], 300, false),
            bash_line("msg_w2", &[("toolu_w2", "cargo test")], 400, false),
            // Two repeats in one reply count as one repeated step.
            bash_line("msg_w3", &[("toolu_w3", "git diff"), ("toolu_w4", "git status")], 500, false),
            // An agent line in the session transcript is no step and no repeat.
            bash_line("msg_s1", &[("toolu_s1", "cargo test")], 9000, true),
        ];
        fs::write(folder.join(format!("{work}.jsonl")), lines.join("\n") + "\n").unwrap();
        let agents = folder.join(work).join("subagents");
        fs::create_dir_all(&agents).unwrap();
        fs::write(agents.join("agent-a.jsonl"), format!("{}\n", bash_line("msg_a1", &[("toolu_a1", "cargo test")], 7000, false))).unwrap();

        let runs = [("plan".to_string(), plan.to_string()), ("work".to_string(), work.to_string())];
        let usage = run_token_usage(&projects, &runs);
        assert_eq!(counts_of(&usage), [("plan".to_string(), 2, 0, 200), ("work".to_string(), 5, 2, 500)]);
        // The tokens still count the agent and the agent line once each.
        assert_eq!(usage[1].models.iter().map(|model| model.cache_read).sum::<u64>(), 300 + 400 + 500 + 9000 + 7000);
        fs::remove_dir_all(&projects).unwrap();
    }

    #[test]
    fn run_counts_grow_with_the_transcript() {
        let projects = scratch_projects("grow");
        let work = "77777777-0000-0000-0000-00000000000b";
        let path = projects.join("D--project").join(format!("{work}.jsonl"));
        fs::write(&path, format!("{}\n", bash_line("msg_1", &[("toolu_1", "git status")], 100, false))).unwrap();
        let runs = [("work".to_string(), work.to_string())];
        assert_eq!(counts_of(&run_token_usage(&projects, &runs)), [("work".to_string(), 1, 0, 100)]);

        // The run goes on: the next poll reads the new step, which repeats the command.
        std::thread::sleep(std::time::Duration::from_millis(20));
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(file, "{}", bash_line("msg_2", &[("toolu_2", "git status")], 250, false)).unwrap();
        drop(file);
        assert_eq!(counts_of(&run_token_usage(&projects, &runs)), [("work".to_string(), 2, 1, 250)]);
        fs::remove_dir_all(&projects).unwrap();
    }

    /// An assistant line of a main or agent reply at `time` with a context of `context` (all cache read).
    fn timed_line(id: &str, time: &str, context: u64, sidechain: bool) -> String {
        serde_json::json!({"type": "assistant", "isSidechain": sidechain, "timestamp": time, "message": {"id": id, "model": "claude-opus-5-5", "content": [{"type": "text", "text": "x"}], "usage": {"input_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": context, "output_tokens": 1}}}).to_string()
    }

    #[test]
    fn run_peak_and_end_time() {
        let projects = scratch_projects("peak");
        let folder = projects.join("D--project");
        let work = "88888888-0000-0000-0000-00000000000b";
        let lines = [
            timed_line("msg_1", "2026-12-07T10:00:00.000Z", 1000, false),
            // The peak is in the middle of the run.
            timed_line("msg_2", "2026-12-07T10:05:00.000Z", 160_200, false),
            // An agent line in the session transcript is larger and later, but no main reply.
            timed_line("msg_s1", "2026-12-07T12:00:00.000Z", 900_000, true),
            // After a compaction the context is smaller; this is the newest main reply.
            timed_line("msg_3", "2026-12-07T11:00:00.000+01:00", 30_000, false),
            timed_line("msg_4", "2026-12-07T10:30:00.000Z", 20_000, false),
        ];
        fs::write(folder.join(format!("{work}.jsonl")), lines.join("
") + "
").unwrap();
        let agents = folder.join(work).join("subagents");
        fs::create_dir_all(&agents).unwrap();
        fs::write(agents.join("agent-a.jsonl"), format!("{}
", timed_line("msg_a1", "2026-12-07T13:00:00.000Z", 800_000, false))).unwrap();

        let usage = run_token_usage(&projects, &[("work".to_string(), work.to_string())]);
        assert_eq!(usage.len(), 1);
        assert_eq!((usage[0].context, usage[0].peak), (20_000, 160_200));
        // 11:00 at +01:00 is 10:00 UTC: the newest main reply is the one at 10:30 UTC.
        assert_eq!(usage[0].ended.as_deref(), Some("2026-12-07T10:30:00.000Z"));
        fs::remove_dir_all(&projects).unwrap();
    }

    /// The counts of the runs of a real task (ticket cost-of-a-run-on-the-task-card):
    /// `RUN_COST_SESSION_FILE` is the `.session` file of the task, `RUN_COST_PROJECTS` the folder of
    /// the transcripts (default `.claude/projects` in the home folder). The Starminer task
    /// space-junk-for-the-basic-training has a run with 1237 steps and about 700 repeats.
    #[test]
    #[ignore]
    fn run_cost_of_a_real_task() {
        let session_file = PathBuf::from(std::env::var_os("RUN_COST_SESSION_FILE").expect("RUN_COST_SESSION_FILE"));
        let projects = std::env::var_os("RUN_COST_PROJECTS").map(PathBuf::from).or_else(crate::core::pipeline::claude_projects_dir).expect("no projects folder");
        let runs = crate::core::pipeline::read_session_runs(&session_file);
        let usage = run_token_usage(&projects, &runs);
        for run in &usage {
            let tokens: u64 = run.models.iter().map(|model| model.input + model.cache_write + model.cache_read + model.output).sum();
            println!("{} {} steps {} repeated {} context {} tokens {}", run.run, run.session, run.steps, run.repeats, run.context, tokens);
        }
        assert!(usage.iter().any(|run| run.steps == 1237 && (650..=750).contains(&run.repeats)), "no run with 1237 steps and 650 to 750 repeats");
    }

    /// An assistant line with one text part.
    fn text_line(text: &str, time: &str) -> String {
        serde_json::json!({"type": "assistant", "timestamp": time, "message": {"id": format!("msg_{time}"), "content": [{"type": "text", "text": text}]}}).to_string()
    }

    /// The number, the words and the time of each mark.
    fn marks_of(projects: &Path, runs: &[(String, String)]) -> Vec<(u32, String, String)> {
        step_marks(projects, runs).into_iter().map(|mark| (mark.number, mark.text, mark.time)).collect()
    }

    fn work(session: &str) -> (String, String) {
        ("work".to_string(), session.to_string())
    }

    #[test]
    fn work_step_line_has_a_number_and_the_words_of_the_worker() {
        assert_eq!(step_line("Step 1: Read the code"), Some((1, "Read the code".to_string())));
        assert_eq!(step_line("  **Step 12:** Run the tests  "), Some((12, "Run the tests".to_string())));
        assert_eq!(step_line("Step 3 of 9: Build"), Some((3, "Build".to_string())));
        assert_eq!(step_line("Step 4:"), Some((4, String::new())));
        let long = step_line(&format!("Step 5: {}", "w".repeat(150))).unwrap().1;
        assert_eq!(long, format!("{}…", "w".repeat(STEP_TEXT_CHARS)));
        for other in ["Step one: x", "Step 1 x", "Step 1 of: x", "Step 1 of 2 x", "Next is Step 1: x", "step 1: x", "- Step 1: x", ""] {
            assert_eq!(step_line(other), None, "{other}");
        }
        assert_eq!(
            step_line("Step 11 (end): the gate net test, in one background call."),
            Some((11, "the gate net test, in one background call.".to_string()))
        );
        assert_eq!(step_line("Step 11 of 12 (end): x"), Some((11, "x".to_string())));
        assert_eq!(step_line("**Step 11 (end):** x"), Some((11, "x".to_string())));
        for other in ["Step 3 runs a 4.27 editor dump; I start it early", "Step 3 (the dump) runs now: x", "Step 3 (end: x", "Step 3 (end) x"] {
            assert_eq!(step_line(other), None, "{other}");
        }
    }

    #[test]
    fn work_step_marks_come_from_the_main_transcript_of_the_work_run() {
        let projects = scratch_projects("steps-main");
        let (plan, session) = ("55555555-0000-0000-0000-000000000001", "55555555-0000-0000-0000-000000000002");
        let agent_line = serde_json::json!({"type": "assistant", "isSidechain": true, "timestamp": "2026-11-18T10:00:02.000Z", "message": {"content": [{"type": "text", "text": "Step 3: agent line"}]}}).to_string();
        let blob = serde_json::json!({"type": "api-request-blob", "timestamp": "2026-11-18T10:00:03.000Z", "message": {"role": "assistant", "content": [{"type": "text", "text": "Step 4: blob"}]}}).to_string();
        let user = serde_json::json!({"type": "user", "timestamp": "2026-11-18T10:00:04.000Z", "message": {"role": "user", "content": [{"type": "text", "text": "Step 5: user words"}]}}).to_string();
        let lines = [
            text_line("I start now.\nStep 1: Read the code\nMore text.", "2026-11-18T10:00:01.000Z"),
            agent_line,
            blob,
            user,
            text_line("Step 2: Write the code", "2026-11-18T10:00:05.000Z"),
            // The summary at the end of the run repeats a step line.
            text_line("Step 1: Summary", "2026-11-18T10:00:09.000Z"),
        ];
        fs::write(projects.join("D--project").join(format!("{session}.jsonl")), lines.join("\n") + "\n").unwrap();
        fs::write(projects.join("D--project").join(format!("{plan}.jsonl")), text_line("Step 7: The plan run", "2026-11-18T09:00:00.000Z") + "\n").unwrap();
        // An agent file of the session gives no step either.
        let agents = projects.join("D--project").join(session).join("subagents");
        fs::create_dir_all(&agents).unwrap();
        fs::write(agents.join("agent-a1.jsonl"), text_line("Step 6: The agent", "2026-11-18T10:00:06.000Z") + "\n").unwrap();
        let runs = [("plan".to_string(), plan.to_string()), work(session)];
        assert_eq!(
            marks_of(&projects, &runs),
            vec![
                (1, "Read the code".to_string(), "2026-11-18T10:00:01.000Z".to_string()),
                (2, "Write the code".to_string(), "2026-11-18T10:00:05.000Z".to_string()),
            ]
        );
        // A plan run alone, and an id that is no session id, give no mark.
        assert!(marks_of(&projects, &runs[..1]).is_empty());
        assert!(marks_of(&projects, &[work("../x")]).is_empty());
        fs::remove_dir_all(&projects).unwrap();
    }

    #[test]
    fn work_step_marks_take_a_line_with_a_note_in_brackets() {
        let projects = scratch_projects("steps-note");
        let session = "55555555-0000-0000-0000-000000000003";
        let lines = [
            text_line("Step 9: Visual check of Earth orbit start station.", "2026-11-18T10:00:01.000Z"),
            text_line("Step 11 (end): the gate net test, in one background call.", "2026-11-18T12:00:00.000Z"),
        ];
        fs::write(projects.join("D--project").join(format!("{session}.jsonl")), lines.join("\n") + "\n").unwrap();
        assert_eq!(
            marks_of(&projects, &[work(session)]),
            vec![
                (9, "Visual check of Earth orbit start station.".to_string(), "2026-11-18T10:00:01.000Z".to_string()),
                (11, "the gate net test, in one background call.".to_string(), "2026-11-18T12:00:00.000Z".to_string()),
            ]
        );
        fs::remove_dir_all(&projects).unwrap();
    }

    #[test]
    fn work_step_marks_of_a_resumed_copy_keep_the_first_time() {
        let projects = scratch_projects("steps-copy");
        let (first, copy) = ("66666666-0000-0000-0000-000000000001", "66666666-0000-0000-0000-000000000002");
        let old = text_line("Step 1: Read the code", "2026-11-18T10:00:01.000Z");
        let folder = projects.join("D--project");
        fs::write(folder.join(format!("{first}.jsonl")), format!("{old}\n")).unwrap();
        // The copy repeats the old line and goes on with the next step.
        fs::write(folder.join(format!("{copy}.jsonl")), format!("{old}\n{}\n", text_line("Step 2: Test it", "2026-11-18T11:00:00.000Z"))).unwrap();
        let expected = vec![(1, "Read the code".to_string(), "2026-11-18T10:00:01.000Z".to_string()), (2, "Test it".to_string(), "2026-11-18T11:00:00.000Z".to_string())];
        assert_eq!(marks_of(&projects, &[work(first), work(copy)]), expected);
        assert_eq!(marks_of(&projects, &[work(copy), work(first)]), expected);
        fs::remove_dir_all(&projects).unwrap();
    }

    /// A prompt of the user: a user line with a string content.
    fn prompt_line(text: &str, time: &str) -> String {
        serde_json::json!({"type": "user", "timestamp": time, "message": {"role": "user", "content": text}}).to_string()
    }

    /// The last reply of a run, with its tokens: only such a reply gives the end of the run.
    fn last_reply(time: &str) -> String {
        serde_json::json!({"type": "assistant", "timestamp": time, "message": {"id": "msg_last", "model": "claude-opus-5-5", "content": [{"type": "text", "text": "Done."}], "usage": {"input_tokens": 1, "output_tokens": 1}}}).to_string()
    }

    #[test]
    fn run_time_of_a_plain_run_is_its_first_line_to_its_last_reply() {
        let projects = scratch_projects("run-time");
        let session = "78787878-0000-0000-0000-000000000001";
        let lines = [
            serde_json::json!({"type": "user", "isSidechain": true, "timestamp": "2026-11-18T00:59:00.000Z", "message": {"role": "user", "content": "agent prompt"}}).to_string(),
            prompt_line("Plan approved", "2026-11-18T01:00:00.000Z"),
            text_line("Step 1: Read the code", "2026-11-18T01:00:01.000Z"),
            last_reply("2026-11-18T01:09:00.000Z"),
        ];
        fs::write(projects.join("D--project").join(format!("{session}.jsonl")), lines.join("\n") + "\n").unwrap();
        let usage = run_token_usage(&projects, &[work(session)]);
        assert_eq!((usage[0].started.as_deref(), usage[0].ended.as_deref(), usage[0].waited), (Some("2026-11-18T01:00:00.000Z"), Some("2026-11-18T01:09:00.000Z"), 0));
        fs::remove_dir_all(&projects).unwrap();
    }

    #[test]
    fn run_time_of_a_resumed_run_has_the_first_start_and_the_wait_for_the_answer() {
        let projects = scratch_projects("run-time-wait");
        let (first, copy) = ("79797979-0000-0000-0000-000000000001", "79797979-0000-0000-0000-000000000002");
        let folder = projects.join("D--project");
        let old = [prompt_line("Plan approved", "2026-11-18T01:00:00.000Z"), text_line("A question for you.", "2026-11-18T01:28:00.000Z")];
        fs::write(folder.join(format!("{first}.jsonl")), old.join("\n") + "\n").unwrap();
        let new = [prompt_line("Answer to question 1: Yes", "2026-11-18T09:40:00.000Z"), last_reply("2026-11-18T09:41:00.000Z")];
        fs::write(folder.join(format!("{copy}.jsonl")), old.join("\n") + "\n" + &new.join("\n") + "\n").unwrap();
        let usage = run_token_usage(&projects, &[work(first), work(copy)]);
        assert_eq!((usage[0].started.as_deref(), usage[0].waited), (Some("2026-11-18T01:00:00.000Z"), 0));
        let wait = (8 * 60 + 12) * 60_000;
        assert_eq!((usage[1].started.as_deref(), usage[1].ended.as_deref(), usage[1].waited), (Some("2026-11-18T01:00:00.000Z"), Some("2026-11-18T09:41:00.000Z"), wait));
        fs::remove_dir_all(&projects).unwrap();
    }

    #[test]
    fn work_waits_count_the_time_before_a_prompt_once() {
        let projects = scratch_projects("waits");
        let (first, copy) = ("77777777-0000-0000-0000-000000000001", "77777777-0000-0000-0000-000000000002");
        let folder = projects.join("D--project");
        let old = [
            prompt_line("Plan approved", "2026-11-18T01:00:00.000Z"),
            text_line("Step 1: Read the code", "2026-11-18T01:00:01.000Z"),
            tool_result("toolu_1", serde_json::json!("ok"), None, "2026-11-18T01:00:05.000Z"),
            // An agent line and a meta line are no end of a turn and no prompt.
            serde_json::json!({"type": "user", "isSidechain": true, "timestamp": "2026-11-18T01:20:00.000Z", "message": {"role": "user", "content": "agent prompt"}}).to_string(),
            serde_json::json!({"type": "user", "isMeta": true, "timestamp": "2026-11-18T01:21:00.000Z", "message": {"role": "user", "content": "meta"}}).to_string(),
            text_line("A question for you.", "2026-11-18T01:28:00.000Z"),
        ];
        fs::write(folder.join(format!("{first}.jsonl")), old.join("
") + "
").unwrap();
        // The copy repeats the old lines and goes on with the answer.
        let new = [prompt_line("Answer to question 1: Yes", "2026-11-18T09:40:00.000Z"), text_line("Step 2: Test it", "2026-11-18T09:41:00.000Z")];
        fs::write(folder.join(format!("{copy}.jsonl")), old.join("
") + "
" + &new.join("
") + "
").unwrap();
        let expected = vec![("2026-11-18T01:28:00.000Z".to_string(), "2026-11-18T09:40:00.000Z".to_string())];
        assert_eq!(work_waits(&projects, &[work(first), work(copy)]), expected);
        assert_eq!(work_waits(&projects, &[work(copy), work(first)]), expected);
        // A plan run gives no wait.
        assert!(work_waits(&projects, &[("plan".to_string(), copy.to_string())]).is_empty());
        fs::remove_dir_all(&projects).unwrap();
    }

    #[test]
    fn work_waits_skip_notices_of_background_commands_and_agents() {
        let projects = scratch_projects("notice-waits");
        let session = "77777777-0000-0000-0000-000000000003";
        let handback = "Another Claude session sent a message: <agent-message from=\"a1\">done</agent-message>";
        let lines = [
            prompt_line("Plan approved", "2026-11-18T01:00:00.000Z"),
            text_line("Step 1: Run the tests", "2026-11-18T01:00:01.000Z"),
            prompt_line("<task-notification>\n<status>completed</status>\n</task-notification>", "2026-11-18T01:10:00.000Z"),
            text_line("The tests passed.", "2026-11-18T01:11:00.000Z"),
            serde_json::json!({"type": "user", "timestamp": "2026-11-18T01:20:00.000Z", "message": {"role": "user", "content": [{"type": "text", "text": handback}]}}).to_string(),
            text_line("A question for you.", "2026-11-18T01:28:00.000Z"),
            prompt_line("Answer to question 1: Yes", "2026-11-18T09:40:00.000Z"),
        ];
        fs::write(projects.join("D--project").join(format!("{session}.jsonl")), lines.join("\n") + "\n").unwrap();
        let expected = vec![("2026-11-18T01:28:00.000Z".to_string(), "2026-11-18T09:40:00.000Z".to_string())];
        assert_eq!(work_waits(&projects, &[work(session)]), expected);
        fs::remove_dir_all(&projects).unwrap();
    }

    /// An assistant line with one tool call.
    fn tool_use(id: &str, name: &str, input: Value, time: &str) -> String {
        serde_json::json!({"type": "assistant", "timestamp": time, "message": {"id": format!("msg_{id}"), "content": [{"type": "tool_use", "id": id, "name": name, "input": input}]}}).to_string()
    }

    /// A Bash call with its command.
    fn bash_use(id: &str, command: &str, time: &str) -> String {
        tool_use(id, "Bash", serde_json::json!({"command": command, "description": "x"}), time)
    }

    /// A user line with the result of a tool call; `error` is the `is_error` flag, absent with none.
    fn tool_result(id: &str, content: Value, error: Option<bool>, time: &str) -> String {
        let mut part = serde_json::json!({"tool_use_id": id, "type": "tool_result", "content": content});
        if let Some(error) = error {
            part["is_error"] = Value::Bool(error);
        }
        serde_json::json!({"type": "user", "timestamp": time, "message": {"role": "user", "content": [part]}}).to_string()
    }

    /// One line of the evidence for an assert: id, stage, exit, tail.
    fn row(evidence: &Evidence) -> (&str, &str, &str, Vec<&str>) {
        (evidence.id.as_str(), evidence.stage.as_str(), evidence.exit.as_str(), evidence.output_tail.iter().map(String::as_str).collect())
    }

    #[test]
    fn a_bash_call_and_its_result_make_one_evidence_line() {
        let projects = scratch_projects("evidence");
        let session = "33333333-0000-0000-0000-000000000001";
        let long_output: Vec<String> = (1..=25).map(|n| format!("line {n}")).collect();
        // A command longer than the 160 characters of the Map, on two lines.
        let long_command = format!("cd src-tauri && cargo test --lib \\\n  {}", "x".repeat(180));
        let wide = "w".repeat(250);
        let lines = [
            bash_use("toolu_b1", "cargo test --lib", "2026-11-13T10:00:01Z"),
            tool_result("toolu_b1", Value::String(long_output.join("\n")), None, "2026-11-13T10:00:02Z"),
            bash_use("toolu_b2", &long_command, "2026-11-13T10:00:03Z"),
            tool_result("toolu_b2", Value::String("Exit code 1\nerror: boom".into()), Some(true), "2026-11-13T10:00:04Z"),
            bash_use("toolu_b3", "rm -rf build", "2026-11-13T10:00:05Z"),
            tool_result("toolu_b3", Value::String("Permission to use Bash has been denied.".into()), Some(true), "2026-11-13T10:00:06Z"),
            bash_use("toolu_b4", "npm run build", "2026-11-13T10:00:07Z"),
            tool_result("toolu_b4", serde_json::json!([{"type": "text", "text": format!("a\n{wide}")}, {"type": "image", "source": {}}]), Some(false), "2026-11-13T10:00:08Z"),
            // A Read call and its result are no evidence.
            tool_use("toolu_r1", "Read", serde_json::json!({"file_path": "x"}), "2026-11-13T10:00:09Z"),
            tool_result("toolu_r1", Value::String("text".into()), None, "2026-11-13T10:00:10Z"),
        ];
        fs::write(projects.join("D--project").join(format!("{session}.jsonl")), format!("{}\n", lines.join("\n"))).unwrap();

        let list = evidence_of(&projects, &[("plan".to_string(), session.to_string())]);
        let tail: Vec<&str> = long_output[5..].iter().map(String::as_str).collect();
        let cut = format!("{}…", "w".repeat(200));
        assert_eq!(
            list.iter().map(row).collect::<Vec<_>>(),
            [
                ("toolu_b1", "PLAN", "0", tail),
                ("toolu_b2", "PLAN", "1", vec!["Exit code 1", "error: boom"]),
                ("toolu_b3", "PLAN", "unknown", vec!["Permission to use Bash has been denied."]),
                ("toolu_b4", "PLAN", "0", vec!["a", cut.as_str()]),
            ]
        );
        assert_eq!(list[1].command, long_command, "the command stays uncut");
        assert_eq!((list[0].command.as_str(), list[0].time.as_deref()), ("cargo test --lib", Some("2026-11-13T10:00:01Z")));
        let json = serde_json::to_value(&list[0]).unwrap();
        assert_eq!((json["stage"].as_str(), json["outputTail"].as_array().map(Vec::len)), (Some("PLAN"), Some(20)));
        fs::remove_dir_all(&projects).unwrap();
    }

    #[test]
    fn the_evidence_of_a_task_takes_both_runs_once_and_in_order() {
        let projects = scratch_projects("evidence-runs");
        let folder = projects.join("D--project");
        let (plan, work) = ("44444444-0000-0000-0000-00000000000a", "44444444-0000-0000-0000-00000000000b");
        let plan_lines = [bash_use("toolu_p1", "git status", "2026-11-13T09:00:00Z"), tool_result("toolu_p1", Value::String("ok".into()), None, "2026-11-13T09:00:01Z")];
        fs::write(folder.join(format!("{plan}.jsonl")), format!("{}\n", plan_lines.join("\n"))).unwrap();
        // The work run is a copy of the plan session: it repeats the plan lines, then adds its own.
        let work_lines = [
            bash_use("toolu_w1", "cargo test --lib", "2026-11-13T09:10:00Z"),
            tool_result("toolu_w1", Value::String("Exit code 2\nfail".into()), Some(true), "2026-11-13T09:10:01Z"),
            // Still running: no result yet.
            bash_use("toolu_w2", "npm run build", "2026-11-13T09:20:00Z"),
        ];
        fs::write(folder.join(format!("{work}.jsonl")), format!("{}\n{}\n", plan_lines.join("\n"), work_lines.join("\n"))).unwrap();
        // An agent of the work run ran a command too.
        let agents = folder.join(work).join("subagents");
        fs::create_dir_all(&agents).unwrap();
        let agent_lines = [bash_use("toolu_a1", "node --test", "2026-11-13T09:15:00Z"), tool_result("toolu_a1", Value::String("agent ok".into()), None, "2026-11-13T09:15:01Z")];
        fs::write(agents.join("agent-x.jsonl"), format!("{}\n", agent_lines.join("\n"))).unwrap();

        let runs = [("plan".to_string(), plan.to_string()), ("work".to_string(), work.to_string()), ("work".to_string(), "../x".to_string())];
        let list = evidence_of(&projects, &runs);
        assert_eq!(
            list.iter().map(row).collect::<Vec<_>>(),
            [
                ("toolu_p1", "PLAN", "0", vec!["ok"]),
                ("toolu_w1", "WORK", "2", vec!["Exit code 2", "fail"]),
                ("toolu_a1", "WORK", "0", vec!["agent ok"]),
                ("toolu_w2", "WORK", "unknown", vec![]),
            ]
        );

        // The command ends: the next read gives its result; a half line at the end waits.
        std::thread::sleep(std::time::Duration::from_millis(20));
        let mut file = fs::OpenOptions::new().append(true).open(folder.join(format!("{work}.jsonl"))).unwrap();
        writeln!(file, "{}", tool_result("toolu_w2", Value::String("built".into()), None, "2026-11-13T09:20:30Z")).unwrap();
        write!(file, "{}", &bash_use("toolu_w3", "git log", "2026-11-13T09:30:00Z")[..40]).unwrap();
        drop(file);
        let list = evidence_of(&projects, &runs);
        assert_eq!(list.len(), 4);
        assert_eq!(row(&list[3]), ("toolu_w2", "WORK", "0", vec!["built"]));
        assert!(evidence_of(&projects, &[]).is_empty());
        fs::remove_dir_all(&projects).unwrap();
    }

    /// Sets the modification time of a file or a folder.
    fn set_time(path: &Path, time: std::time::SystemTime) {
        #[cfg(windows)]
        let file = {
            use std::os::windows::fs::OpenOptionsExt;
            // FILE_WRITE_ATTRIBUTES, and FILE_FLAG_BACKUP_SEMANTICS, which opens a folder.
            fs::OpenOptions::new().access_mode(0x0100).custom_flags(0x0200_0000).open(path).unwrap()
        };
        #[cfg(not(windows))]
        let file = fs::File::open(path).unwrap();
        file.set_modified(time).unwrap();
    }

    /// Ticket the-worker-list-and-the-chat-list-learn: the index of a `projects` folder that the
    /// watch holds asks no file with no mark, and with a marked chat folder lists only that folder.
    #[test]
    fn claude_watch_the_index_of_a_watched_folder_lists_only_what_a_mark_names() {
        use notify::event::{CreateKind, RemoveKind};
        use notify::EventKind;
        let base = scratch_projects("claude-index");
        let claude = base.join(".claude");
        let projects = claude.join("projects");
        let (one, two) = (projects.join("D--one"), projects.join("D--two"));
        fs::create_dir_all(&one).unwrap();
        fs::create_dir_all(&two).unwrap();
        crate::core::watch::test_claude_record(&claude);
        let line = format!("{}
", reply_line("msg_1", "claude-opus-5-5", 1, 0, 0, 1));
        let ids: Vec<String> = (1..=6).map(|n| format!("44444444-0000-0000-0000-00000000000{n}")).collect();
        fs::write(one.join(format!("{}.jsonl", ids[0])), &line).unwrap();
        // The first refresh lists each folder.
        assert_eq!(find_transcripts(&projects, &ids[0]), [one.join(format!("{}.jsonl", ids[0]))]);
        let counts = || crate::core::watch::claude_counts(&claude).unwrap();
        let first = counts();
        assert!(first.index_lists >= 3, "{first:?}");
        // With no mark a refresh asks no file: a new file with no signal stays unknown.
        fs::write(one.join(format!("{}.jsonl", ids[1])), &line).unwrap();
        fs::write(two.join(format!("{}.jsonl", ids[2])), &line).unwrap();
        assert!(find_transcripts(&projects, &ids[1]).is_empty());
        assert!(find_transcripts(&projects, &ids[2]).is_empty());
        assert_eq!(counts().index_lists, first.index_lists);
        assert_eq!(counts().index_memory, first.index_memory + 2);
        // A marked chat folder: only that folder is listed again.
        crate::core::watch::test_claude_signal(EventKind::Create(CreateKind::File), &one.join(format!("{}.jsonl", ids[1])));
        assert_eq!(find_transcripts(&projects, &ids[1]), [one.join(format!("{}.jsonl", ids[1]))]);
        assert_eq!(counts().index_lists, first.index_lists + 1);
        assert!(find_transcripts(&projects, &ids[2]).is_empty());
        // The folder of the agents of a session marks its chat folder.
        fs::create_dir_all(two.join(&ids[2]).join("subagents")).unwrap();
        crate::core::watch::test_claude_signal(EventKind::Create(CreateKind::Folder), &two.join(&ids[2]));
        assert_eq!(indexed_transcripts(&projects, &ids[2]), [(two.join(format!("{}.jsonl", ids[2])), true)]);
        // A new chat folder: the mark "folder list" lists `projects` and the new folder.
        let three = projects.join("D--three");
        fs::create_dir_all(&three).unwrap();
        fs::write(three.join(format!("{}.jsonl", ids[3])), &line).unwrap();
        crate::core::watch::test_claude_signal(EventKind::Create(CreateKind::Folder), &three);
        let before = counts().index_lists;
        assert_eq!(find_transcripts(&projects, &ids[3]), [three.join(format!("{}.jsonl", ids[3]))]);
        assert_eq!(counts().index_lists, before + 2);
        // A chat folder that left leaves the index.
        fs::remove_dir_all(&three).unwrap();
        crate::core::watch::test_claude_signal(EventKind::Remove(RemoveKind::Folder), &three);
        assert!(find_transcripts(&projects, &ids[3]).is_empty());
        assert!(!chat_folders(&projects).contains(&three));
        crate::core::watch::test_forget_claude(&claude);
        fs::remove_dir_all(&base).unwrap();
    }

    /// An index of a folder that nobody watched refreshes as before the watch.
    #[test]
    fn claude_watch_an_index_that_nobody_watched_refreshes_as_before() {
        let projects = scratch_projects("claude-unwatched");
        let folder = projects.join("D--project");
        let line = format!("{}
", reply_line("msg_1", "claude-opus-5-5", 1, 0, 0, 1));
        let (first, second) = ("55555555-0000-0000-0000-000000000001", "55555555-0000-0000-0000-000000000002");
        fs::write(folder.join(format!("{first}.jsonl")), &line).unwrap();
        assert_eq!(find_transcripts(&projects, first).len(), 1);
        fs::write(folder.join(format!("{second}.jsonl")), &line).unwrap();
        assert_eq!(find_transcripts(&projects, second), [folder.join(format!("{second}.jsonl"))]);
        assert_eq!(chat_folders(&projects), [folder]);
        fs::remove_dir_all(&projects).unwrap();
    }

    /// Ticket the-host-stops-the-search-for-the-chat: the transcript index finds a transcript that
    /// a known folder gets later, one in a new folder, and the agents of a session whose folder
    /// comes later. A folder that is gone leaves the index.
    #[test]
    fn the_index_finds_new_transcripts_in_known_and_new_folders() {
        let projects = scratch_projects("index");
        let folder = projects.join("D--project");
        let (first, second, third) = ("33333333-0000-0000-0000-000000000001", "33333333-0000-0000-0000-000000000002", "33333333-0000-0000-0000-000000000003");
        let line = format!("{}\n", reply_line("msg_1", "claude-opus-5-5", 1, 0, 0, 1));
        let main = folder.join(format!("{first}.jsonl"));
        fs::write(&main, &line).unwrap();
        // A folder that changed an hour ago: the index lists it again only when its time changes.
        let hour_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        set_time(&folder, hour_ago);
        assert_eq!(find_transcripts(&projects, first), [main.clone()]);
        assert!(find_transcripts(&projects, second).is_empty());
        // The proof that the folder is not listed again: a file whose folder gets its old time back
        // stays unknown.
        fs::write(folder.join(format!("{second}.jsonl")), &line).unwrap();
        set_time(&folder, hour_ago);
        assert!(find_transcripts(&projects, second).is_empty());

        // A new transcript in the known folder changes its time.
        fs::write(folder.join(format!("{third}.jsonl")), &line).unwrap();
        assert_eq!(find_transcripts(&projects, second), [folder.join(format!("{second}.jsonl"))]);
        assert_eq!(find_transcripts(&projects, third), [folder.join(format!("{third}.jsonl"))]);

        // A new folder with a transcript.
        let other = projects.join("E--other");
        let fourth = "33333333-0000-0000-0000-000000000004";
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join(format!("{fourth}.jsonl")), &line).unwrap();
        assert_eq!(find_transcripts(&projects, fourth), [other.join(format!("{fourth}.jsonl"))]);

        // The agents of a session whose folder comes after the first read.
        set_time(&folder, hour_ago);
        assert_eq!(transcripts_of(&projects, first), [main.clone()]);
        let agents = folder.join(first).join("subagents");
        fs::create_dir_all(&agents).unwrap();
        fs::write(agents.join("agent-a.jsonl"), &line).unwrap();
        assert_eq!(transcripts_of(&projects, first), [main.clone(), agents.join("agent-a.jsonl")]);

        // A folder that is gone leaves the index.
        fs::remove_dir_all(&other).unwrap();
        assert!(find_transcripts(&projects, fourth).is_empty());
        fs::remove_dir_all(&projects).unwrap();
    }

    /// Ticket the-host-stops-the-search-for-the-chat: an id in two folders gives the transcript that
    /// changed last first, also through the index.
    #[test]
    fn an_id_in_two_folders_gives_the_newest_transcript_first() {
        let projects = scratch_projects("index-two");
        let (old, new) = (projects.join("D--project"), projects.join("E--project"));
        fs::create_dir_all(&new).unwrap();
        let session = "33333333-0000-0000-0000-000000000005";
        let (a, b) = (old.join(format!("{session}.jsonl")), new.join(format!("{session}.jsonl")));
        fs::write(&a, "").unwrap();
        fs::write(&b, "").unwrap();
        let now = std::time::SystemTime::now();
        set_time(&a, now - std::time::Duration::from_secs(60));
        set_time(&b, now - std::time::Duration::from_secs(30));
        assert_eq!(find_transcripts(&projects, session), [b.clone(), a.clone()]);
        // The copy in the first folder changes last: it comes first.
        set_time(&a, now);
        assert_eq!(find_transcripts(&projects, session), [a, b]);
        fs::remove_dir_all(&projects).unwrap();
    }

    /// The memory record of the host (ticket measure-the-memory-of-the-host-and-name): a filled
    /// list gives its entries and bytes.
    #[test]
    fn kept_size_of_the_transcripts_and_the_index() {
        let mut transcript = Transcript { all: true, ..Transcript::default() };
        read_transcript_line(ASSISTANT, true, &mut transcript);
        read_transcript_line(RESULT, true, &mut transcript);
        let empty = transcripts_size(&HashMap::new());
        assert_eq!((empty.entries, empty.bytes), (0, 0));
        let mut cache = HashMap::new();
        cache.insert(PathBuf::from("a.jsonl"), ReadTranscript { next: 1, modified: None, transcript: Arc::new(transcript), asked: 0 });
        let size = transcripts_size(&cache);
        assert_eq!((size.name, size.entries), ("transcripts", 1));
        assert!(size.bytes > 0);
        assert!(size.note.starts_with("1 replies"), "{}", size.note);
        assert!(size.note.contains("15 minutes after its last ask"), "{}", size.note);

        let folder = IndexedFolder { modified: None, listed: std::time::SystemTime::now(), sessions: ["s1".to_string()].into(), folders: ["s1".to_string()].into() };
        let mut index = HashMap::new();
        index.insert(PathBuf::from("projects"), TranscriptIndex { refreshed: None, folders: [(PathBuf::from("projects/x"), folder)].into() });
        let size = transcript_index_size(&index);
        assert_eq!((size.name, size.entries, size.note.as_str()), ("transcript_index", 1, "1 session ids, 1 agent folder names"));
        assert!(size.bytes > 0);
    }

    /// Ticket the-parsed-chat-file-is-small-and-nobody: each reader gets the kept file itself. A file
    /// that grows while a reader holds it leaves that reader what it has; without such a reader it
    /// grows in place, and its lists hold no spare room.
    #[test]
    fn a_reader_gets_the_kept_file_and_no_copy() {
        let projects = scratch_projects("shared");
        let path = projects.join("D--project").join("99999999-0000-0000-0000-000000000001.jsonl");
        fs::write(&path, format!("{}\n", bash_line("msg_1", &[("toolu_1", "git status")], 100, false))).unwrap();
        let first = transcript_of(&path, Need::All);
        let second = transcript_of(&path, Need::All);
        assert!(Arc::ptr_eq(&first, &second), "two task reads share the file");
        assert!(Arc::ptr_eq(&first, &transcript_of(&path, Need::Replies)), "the token window shares it too");
        let kept = TRANSCRIPTS.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get(&path).map(|read| read.transcript.clone()).unwrap();
        assert!(Arc::ptr_eq(&first, &kept), "the reader holds the file of the kept list");
        drop((second, kept));

        // The file grows while a reader holds it: the reader keeps its lines, the next one has all.
        let append = |line: String| {
            std::thread::sleep(std::time::Duration::from_millis(20));
            let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(file, "{line}").unwrap();
        };
        append(bash_line("msg_2", &[("toolu_2", "git diff")], 200, false));
        let grown = transcript_of(&path, Need::All);
        assert_eq!((first.replies.len(), first.uses.len(), grown.replies.len(), grown.uses.len()), (1, 1, 2, 2));
        assert!(!Arc::ptr_eq(&first, &grown));
        drop(first);

        // No reader holds it: the new lines go into the same kept file.
        let place = Arc::as_ptr(&grown);
        drop(grown);
        append(bash_line("msg_3", &[("toolu_3", "git log")], 300, false));
        let again = transcript_of(&path, Need::All);
        assert_eq!(Arc::as_ptr(&again), place);
        assert_eq!((again.replies.len(), again.uses.len()), (3, 3));
        assert_eq!((again.replies.capacity(), again.uses.capacity(), again.models.capacity()), (3, 3, 1), "no spare room");
        fs::remove_dir_all(&projects).unwrap();
    }

    /// Sets the time of the last ask of one kept path. The tests share the list: a test makes only
    /// its own entries old.
    fn set_asked(path: &Path, asked: u64) {
        TRANSCRIPTS.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get_mut(path).expect("a kept path").asked = asked;
    }

    /// Ticket chat-files-leave-the-memory-of-the-host: an entry that no reader asked for in 15
    /// minutes leaves; one asked 14 minutes ago stays. The next ask reads the file again from the
    /// start, once, and gives the same replies and Bash uses.
    #[test]
    fn an_unused_chat_file_leaves_after_15_minutes() {
        let projects = scratch_projects("leave");
        let old = projects.join("D--project").join("99999999-0000-0000-0000-000000000011.jsonl");
        let recent = projects.join("D--project").join("99999999-0000-0000-0000-000000000012.jsonl");
        let lines = [bash_line("msg_1", &[("toolu_1", "git status")], 100, false), bash_line("msg_2", &[("toolu_2", "git diff")], 200, false)];
        for path in [&old, &recent] {
            fs::write(path, lines.join("\n") + "\n").unwrap();
        }
        let first = transcript_of(&old, Need::All);
        let kept_recent = transcript_of(&recent, Need::All);
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
        set_asked(&old, now - TRANSCRIPT_KEEP_MS - 1_000);
        set_asked(&recent, now - 14 * 60 * 1000);
        // The sweep with no gate: the entries of other tests were asked just now and stay.
        sweep_transcripts(&mut TRANSCRIPTS.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner()), now);
        assert!(!transcript_kept(&old), "an entry of 15 minutes and 1 second stayed");
        assert!(transcript_kept(&recent), "an entry of 14 minutes left");
        assert!(Arc::ptr_eq(&kept_recent, &transcript_of(&recent, Need::All)));

        // The next ask reads it again: a new file with the same values; a second ask shares it.
        let values = |transcript: &Transcript| {
            let replies: Vec<_> = transcript.replies.iter().map(|reply| (reply.id, reply.cache_read)).collect();
            let uses: Vec<_> = transcript.uses.iter().map(|used| (used.id.clone(), used.command.clone())).collect();
            (replies, uses)
        };
        let again = transcript_of(&old, Need::All);
        assert!(!Arc::ptr_eq(&first, &again), "the entry did not leave");
        assert_eq!(values(&again), values(&first));
        assert_eq!(again.replies.len(), 2);
        assert!(Arc::ptr_eq(&again, &transcript_of(&old, Need::All)), "a second ask read the file again");
        fs::remove_dir_all(&projects).unwrap();
    }

    /// Ticket chat-files-leave-the-memory-of-the-host: the sweep looks at the list at most once a
    /// minute. The test uses a gate of its own: the static gate is shared by all tests.
    #[test]
    fn the_sweep_looks_at_most_once_a_minute() {
        let swept = std::sync::atomic::AtomicU64::new(0);
        let start = 1_000_000_000;
        assert!(sweep_due(&swept, start), "the first sweep waits");
        assert!(!sweep_due(&swept, start), "a second sweep at the same time");
        assert!(!sweep_due(&swept, start + TRANSCRIPT_SWEEP_MS - 1), "a sweep before the minute");
        assert!(sweep_due(&swept, start + TRANSCRIPT_SWEEP_MS), "no sweep after the minute");
        assert!(!sweep_due(&swept, start + TRANSCRIPT_SWEEP_MS + 1_000));
    }

    /// Ticket the-parsed-chat-file-is-small-and-nobody: a reply is a row of numbers. The file holds
    /// each model name once, and the text of its newest main time.
    #[test]
    fn a_reply_row_holds_numbers_only() {
        assert!(std::mem::size_of::<Reply>() <= 56, "{} bytes", std::mem::size_of::<Reply>());
        let lines = [
            timed_line("msg_1", "2026-12-07T10:00:00.000Z", 1000, false),
            // The same time in another zone: the first reply stays the newest.
            timed_line("msg_2", "2026-12-07T11:00:00.000+01:00", 2000, false),
            // An agent line is later, but no main reply.
            timed_line("msg_s", "2026-12-07T12:00:00.000Z", 3000, true),
            // A time that does not parse, and a second model.
            reply_line("msg_3", "claude-fable-5-1", 1, 2, 3, 4),
            // No model, no time and one count only.
            serde_json::json!({"type": "assistant", "message": {"id": "msg_4", "content": [], "usage": {"output_tokens": 7}}}).to_string(),
        ];
        let mut read = Transcript { all: true, ..Transcript::default() };
        for line in &lines {
            read_transcript_line(line, true, &mut read);
        }
        assert_eq!(read.models, ["claude-opus-5-5", "claude-fable-5-1"]);
        let ten = crate::core::tokens::parse_time("2026-12-07T10:00:00.000Z");
        let rows: Vec<(u64, Option<u64>, &str, [u64; 4], bool)> =
            read.replies.iter().map(|reply| (reply.id, reply.time(), read.model_of(reply), [reply.input, reply.cache_write, reply.cache_read, reply.output], reply.sidechain)).collect();
        assert_eq!(
            rows,
            [
                (key_of("msg_1"), ten, "claude-opus-5-5", [0, 0, 1000, 1], false),
                (key_of("msg_2"), ten, "claude-opus-5-5", [0, 0, 2000, 1], false),
                (key_of("msg_s"), crate::core::tokens::parse_time("2026-12-07T12:00:00.000Z"), "claude-opus-5-5", [0, 0, 3000, 1], true),
                (key_of("msg_3"), None, "claude-fable-5-1", [1, 2, 3, 4], false),
                (key_of("msg_4"), None, "unknown", [0, 0, 0, 7], false),
            ]
        );
        assert_eq!(read.newest, Some((ten.unwrap(), "2026-12-07T10:00:00.000Z".to_string())));

        // The same id gives the same key in another file, also in one with replies only.
        let mut other = Transcript::default();
        read_transcript_line(&lines[0], false, &mut other);
        assert_eq!(other.replies[0].id, read.replies[0].id);
        assert_ne!(key_of("msg_1"), key_of("msg_2"));
    }

    /// Ticket the-parsed-chat-file-is-small-and-nobody: a file that only the token window asked for
    /// holds replies only. The first task read reads it again from the start, once; then the token
    /// window shares the full file.
    #[test]
    fn a_file_of_the_token_window_holds_no_bash_use() {
        let projects = scratch_projects("token-level");
        let session = "99999999-0000-0000-0000-000000000002";
        let path = projects.join("D--project").join(format!("{session}.jsonl"));
        let lines = [
            prompt_line("Plan approved", "2026-11-18T01:00:00.000Z"),
            text_line("Step 1: Read the code", "2026-11-18T01:00:01.000Z"),
            bash_line("msg_1", &[("toolu_1", "git status")], 100, false),
            tool_result("toolu_1", serde_json::json!("ok"), None, "2026-11-18T01:00:05.000Z"),
            text_line("A question for you.", "2026-11-18T01:28:00.000Z"),
            prompt_line("Answer to question 1: Yes", "2026-11-18T09:40:00.000Z"),
        ];
        fs::write(&path, lines.join("\n") + "\n").unwrap();
        let rows_of = || {
            let mut rows = Vec::new();
            session_replies(&projects, session, 0, |reply, model, agent| rows.push((reply.id, model.to_string(), reply.cache_read, agent)));
            rows
        };
        let expected = vec![(key_of("msg_1"), "claude-opus-5-5".to_string(), 100, false)];
        assert_eq!(rows_of(), expected);
        let kept = transcript_of(&path, Need::Replies);
        assert!(!kept.all);
        assert_eq!((kept.replies.len(), kept.uses.len(), kept.results.len(), kept.steps.len(), kept.waits.len(), kept.last_time.as_deref()), (1, 0, 0, 0, 0, None));

        // A task read needs more than the replies.
        let runs = [work(session)];
        assert_eq!(evidence_of(&projects, &runs).iter().map(row).collect::<Vec<_>>(), [("toolu_1", "WORK", "0", vec!["ok"])]);
        assert_eq!(marks_of(&projects, &runs), vec![(1, "Read the code".to_string(), "2026-11-18T01:00:01.000Z".to_string())]);
        assert_eq!(work_waits(&projects, &runs), vec![("2026-11-18T01:28:00.000Z".to_string(), "2026-11-18T09:40:00.000Z".to_string())]);
        let all = transcript_of(&path, Need::All);
        assert!(all.all && !Arc::ptr_eq(&kept, &all));
        assert_eq!((all.replies.len(), all.uses.len(), all.results.len(), all.steps.len(), all.waits.len()), (1, 1, 1, 1, 1), "one read from the start");

        // The token window takes the full file as it is.
        assert!(Arc::ptr_eq(&all, &transcript_of(&path, Need::Replies)));
        assert_eq!(rows_of(), expected);
        fs::remove_dir_all(&projects).unwrap();
    }

    /// Ticket the-parsed-chat-file-is-small-and-nobody: the tail of a result is one text with a line
    /// end after each line, and the exit code is a number. The evidence shows the same lines and
    /// the same exit text as before.
    #[test]
    fn an_output_tail_keeps_its_lines_as_one_text() {
        assert_eq!(tail_of(""), "");
        assert_eq!(tail_of("\n"), "\n");
        assert_eq!(tail_of("a\r\r\nb\n\nc"), "a\r\nb\n\nc\n");
        let long: Vec<String> = (1..=25).map(|n| format!("line {n}")).collect();
        let tail = tail_of(&long.join("\n"));
        assert_eq!((tail.matches('\n').count(), tail.starts_with("line 6\n"), tail.ends_with("line 25\n")), (TAIL_LINES, true, true));
        assert_eq!(tail.capacity(), tail.len(), "no spare room");
        assert_eq!(tail_of(&"w".repeat(250)), format!("{}…\n", "w".repeat(TAIL_CHARS)));
        assert_eq!(exit_of(false, "Exit code 3"), Some(0));
        assert_eq!(exit_of(true, "Exit code 3\nx"), Some(3));
        assert_eq!(exit_of(true, "  Exit code -2  "), Some(-2));
        assert_eq!(exit_of(true, "denied"), None);

        let projects = scratch_projects("tail");
        let session = "99999999-0000-0000-0000-000000000003";
        let text = |text: &str| Value::String(text.into());
        let lines = [
            bash_use("toolu_t1", "a", "2026-11-13T10:00:01Z"),
            tool_result("toolu_t1", text(""), None, "2026-11-13T10:00:02Z"),
            bash_use("toolu_t2", "b", "2026-11-13T10:00:03Z"),
            tool_result("toolu_t2", text("\n"), None, "2026-11-13T10:00:04Z"),
            bash_use("toolu_t3", "c", "2026-11-13T10:00:05Z"),
            tool_result("toolu_t3", text("a\r\r\nb\n\nc"), None, "2026-11-13T10:00:06Z"),
            bash_use("toolu_t4", "d", "2026-11-13T10:00:07Z"),
            tool_result("toolu_t4", text("Exit code 007\nfail"), Some(true), "2026-11-13T10:00:08Z"),
            bash_use("toolu_t5", "e", "2026-11-13T10:00:09Z"),
            tool_result("toolu_t5", text("boom"), Some(true), "2026-11-13T10:00:10Z"),
        ];
        fs::write(projects.join("D--project").join(format!("{session}.jsonl")), lines.join("\n") + "\n").unwrap();
        let list = evidence_of(&projects, &[("plan".to_string(), session.to_string())]);
        assert_eq!(
            list.iter().map(row).collect::<Vec<_>>(),
            [
                ("toolu_t1", "PLAN", "0", vec![]),
                ("toolu_t2", "PLAN", "0", vec![""]),
                ("toolu_t3", "PLAN", "0", vec!["a\r", "b", "", "c"]),
                ("toolu_t4", "PLAN", "7", vec!["Exit code 007", "fail"]),
                ("toolu_t5", "PLAN", "unknown", vec!["boom"]),
            ]
        );
        fs::remove_dir_all(&projects).unwrap();
    }

    /// Ticket the-parsed-chat-file-is-small-and-nobody: the parse without a JSON tree keeps the
    /// rules of the tree. A field of a part with the wrong kind gives nothing and the line stays; a
    /// top field of the wrong kind drops the line, and so does a bad value in the content.
    #[test]
    fn a_part_of_the_wrong_kind_gives_nothing() {
        let mut read = Transcript { all: true, ..Transcript::default() };
        let assistant = serde_json::json!({"type": "assistant", "timestamp": "2026-11-18T10:00:00.000Z", "message": {"id": "msg_w", "model": "m", "content": [
            5, "text", null, true, [1, 2],
            {"type": 5, "text": "Step 1: no type"},
            {"type": "text", "text": ["Step 2: a list"]},
            {"type": "text", "text": "Step 3: counts"},
            {"type": "tool_use", "name": "Bash", "id": 7, "input": {"command": "a"}},
            {"type": "tool_use", "name": "Bash", "id": "toolu_x1", "input": ["command"]},
            {"type": "tool_use", "name": "Bash", "id": "toolu_x2", "input": {"command": 5}},
            {"type": "tool_use", "name": ["Bash"], "id": "toolu_x3", "input": {"command": "b"}},
            {"type": "tool_use", "name": "Bash", "id": "toolu_ok", "input": {"timeout": 1.5e3, "nested": {"command": "no"}, "command": " git status "}},
        ], "usage": {"output_tokens": 3}}})
        .to_string();
        read_transcript_line(&assistant, true, &mut read);
        assert_eq!(read.steps, [StepMark { number: 3, text: "counts".into(), time: "2026-11-18T10:00:00.000Z".into() }]);
        let uses: Vec<(&str, &str, Option<u64>, u64)> = read.uses.iter().map(|used| (used.id.as_str(), used.command.as_str(), used.message, used.command_key)).collect();
        assert_eq!(uses, [("toolu_ok", " git status ", Some(key_of("msg_w")), key_of("git status"))]);
        assert_eq!(read.replies.len(), 1);

        let user = serde_json::json!({"type": "user", "timestamp": "2026-11-18T10:00:01.000Z", "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": 5, "content": "no id"},
            {"type": "tool_result", "tool_use_id": "toolu_ok", "is_error": "yes", "content": "Exit code 1\nx"},
            {"type": "tool_result", "tool_use_id": "toolu_ok", "is_error": true, "content": {"text": "x"}},
            {"type": "tool_result", "tool_use_id": "toolu_ok", "content": [{"type": "text", "text": "a"}, 5, {"type": "text", "text": 7}, {"type": "image", "text": "no"}, {"type": "text", "text": "b"}]},
        ]}})
        .to_string();
        read_transcript_line(&user, true, &mut read);
        let results: Vec<(u32, Option<i64>, &str)> = read.results.iter().map(|result| (result.used, result.exit, result.tail.as_str())).collect();
        assert_eq!(results, [(0, Some(0), "Exit code 1\nx\n"), (0, None, ""), (0, Some(0), "a\nb\n")]);

        // The last one of a key that stands twice counts, in a part and in its input.
        let twice = r#"{"type":"assistant","timestamp":"2026-11-18T10:00:02.000Z","message":{"id":"msg_d","content":[{"type":"text","type":"tool_use","name":"Bash","id":"toolu_d","input":{"command":"first"},"input":{"command":"x","command":"second"}}],"usage":{}}}"#;
        read_transcript_line(twice, true, &mut read);
        assert_eq!(read.uses.last().map(|used| (used.id.as_str(), used.command.as_str())), Some(("toolu_d", "second")));
        assert_eq!(read.replies.len(), 2);

        // A content of any kind keeps the line, with all and with replies only.
        let mut replies = Transcript::default();
        for content in ["5", "null", r#"{"a":[1]}"#, r#""text""#] {
            let line = format!(r#"{{"type":"assistant","message":{{"id":"msg_c","content":{content},"usage":{{}}}}}}"#);
            let before = (read.replies.len(), replies.replies.len());
            read_transcript_line(&line, true, &mut read);
            read_transcript_line(&line, false, &mut replies);
            assert_eq!((read.replies.len(), replies.replies.len()), (before.0 + 1, before.1 + 1), "{line}");
        }

        // These lines are dropped, with all and with replies only: a top field of the wrong kind or
        // twice, no content, and a value in the content that the JSON tree did not take.
        let dropped = [
            r#"{"type":"assistant","timestamp":5,"message":{"id":"msg_x","content":[],"usage":{}}}"#,
            r#"{"type":"assistant","isSidechain":"yes","message":{"id":"msg_x","content":[],"usage":{}}}"#,
            r#"{"type":"assistant","type":"assistant","message":{"id":"msg_x","content":[],"usage":{}}}"#,
            r#"{"type":"assistant","message":{"id":5,"content":[],"usage":{}}}"#,
            r#"{"type":"assistant","message":{"id":"msg_x","model":5,"content":[],"usage":{}}}"#,
            r#"{"type":"assistant","message":{"id":"msg_x","content":[],"usage":{"output_tokens":"3"}}}"#,
            r#"{"type":"assistant","message":{"id":"msg_x","usage":{}}}"#,
            r#"{"type":"assistant","message":{"id":"msg_x","content":[{"type":"text","text":"\ud83d"}],"usage":{}}}"#,
            r#"{"type":"assistant","message":{"id":"msg_x","content":[{"type":"tool_use","input":{"n":1e999}}],"usage":{}}}"#,
            r#"{"type":"assistant","message":{"id":"msg_x","content":[{"type":"text","source":{"\ud83d":1}}],"usage":{}}}"#,
        ];
        for line in dropped {
            assert!(serde_json::from_str::<FlowLine>(line).is_err(), "the JSON tree took: {line}");
            let before = (read.replies.len(), replies.replies.len());
            read_transcript_line(line, true, &mut read);
            read_transcript_line(line, false, &mut replies);
            assert_eq!((read.replies.len(), replies.replies.len()), before, "{line}");
        }
    }

    /// The chat files of a projects folder: `<chat folder>/<id>.jsonl`, and the agent files
    /// `<chat folder>/<id>/subagents/agent-*.jsonl` beside them.
    fn chat_files(projects: &Path) -> Vec<PathBuf> {
        let entries = |folder: &Path| fs::read_dir(folder).into_iter().flatten().flatten().map(|entry| entry.path()).collect::<Vec<PathBuf>>();
        let mut files = Vec::new();
        for folder in entries(projects) {
            for path in entries(&folder) {
                if path.extension().is_some_and(|extension| extension == "jsonl") {
                    files.push(path);
                } else if path.is_dir() {
                    files.extend(entries(&path.join("subagents")).into_iter().filter(|agent| {
                        let name = agent.file_name().and_then(|name| name.to_str()).unwrap_or_default();
                        name.starts_with("agent-") && name.ends_with(".jsonl")
                    }));
                }
            }
        }
        files.sort();
        files
    }

    /// Ticket the-host-keeps-less-in-memory: what the parsed chat files hold. It parses each chat
    /// file of the folder in `DISPATCH_PARSED_FOLDER` (the chat folder of this computer without it)
    /// with `read_lines`, the complete lines as `transcript_of` takes them for a task read and
    /// without the kept list, and prints the counts and the heap bytes per field group, each as
    /// `parsed <name>: <value>`. The bytes are the reserved room, as `transcript_bytes` counts them.
    /// The bytes of the replies are the rows, the model names of each file and the text of its
    /// newest main time; a row holds its id and its time, so the id bytes are 0. It only reads.
    #[test]
    #[ignore]
    fn sizes_of_the_parsed_chat_files() {
        use crate::core::size::{list, maybe_text, text};
        let folder = std::env::var_os("DISPATCH_PARSED_FOLDER").map(PathBuf::from).or_else(crate::core::pipeline::claude_projects_dir).expect("no projects folder");
        let files = chat_files(&folder);
        let mut ids = std::collections::HashSet::new();
        let (mut file_bytes, mut total_bytes) = (0u64, 0usize);
        let (mut reply_rows, mut reply_bytes, reply_id_bytes, mut reply_model_bytes, mut reply_time_bytes) = (0, 0, 0, 0, 0);
        let (mut bash_uses, mut command_bytes, mut use_bytes, use_message_bytes) = (0, 0, 0, 0);
        let (mut results, mut tail_bytes, mut result_bytes) = (0, 0, 0);
        let (mut steps, mut step_bytes, mut waits, mut wait_bytes) = (0, 0, 0, 0);
        for file in &files {
            let Ok(bytes) = fs::read(file) else { continue };
            file_bytes += bytes.len() as u64;
            let mut read = Transcript { all: true, ..Transcript::default() };
            if let Some(end) = bytes.iter().rposition(|&byte| byte == b'\n') {
                read_lines(&bytes[..end], &mut read);
            }
            total_bytes += transcript_bytes(&read);
            reply_rows += read.replies.len();
            ids.extend(read.replies.iter().map(|reply| reply.id));
            reply_model_bytes += list(&read.models) + read.models.iter().map(text).sum::<usize>();
            reply_time_bytes += read.newest.as_ref().map_or(0, |(_, time)| text(time));
            reply_bytes += list(&read.replies);
            bash_uses += read.uses.len();
            command_bytes += read.uses.iter().map(|used| text(&used.command)).sum::<usize>();
            use_bytes += list(&read.uses) + read.uses.iter().map(|used| text(&used.id) + maybe_text(&used.time)).sum::<usize>();
            results += read.results.len();
            tail_bytes += read.results.iter().map(|result| text(&result.tail)).sum::<usize>();
            result_bytes += list(&read.results);
            steps += read.steps.len();
            step_bytes += list(&read.steps) + read.steps.iter().map(|step| text(&step.text) + text(&step.time)).sum::<usize>();
            waits += read.waits.len();
            wait_bytes += list(&read.waits) + read.waits.iter().map(|(from, to)| text(from) + text(to)).sum::<usize>() + maybe_text(&read.last_time);
        }
        reply_bytes += reply_id_bytes + reply_model_bytes + reply_time_bytes;
        use_bytes += use_message_bytes;
        // cargo writes the name of the test without a line end before this output.
        println!();
        println!("parsed folder: {}", folder.display());
        println!("parsed files: {}", files.len());
        println!("parsed file_bytes: {file_bytes}");
        println!("parsed total_bytes: {total_bytes}");
        println!("parsed reply_rows: {reply_rows}");
        println!("parsed distinct_reply_ids: {}", ids.len());
        println!("parsed reply_bytes: {reply_bytes}");
        println!("parsed reply_id_bytes: {reply_id_bytes}");
        println!("parsed reply_model_bytes: {reply_model_bytes}");
        println!("parsed reply_time_bytes: {reply_time_bytes}");
        println!("parsed bash_uses: {bash_uses}");
        println!("parsed command_bytes: {command_bytes}");
        println!("parsed use_bytes_without_command: {use_bytes}");
        println!("parsed use_message_id_bytes: {use_message_bytes}");
        println!("parsed results: {results}");
        println!("parsed tail_bytes: {tail_bytes}");
        println!("parsed result_bytes_without_tail: {result_bytes}");
        println!("parsed steps: {steps}");
        println!("parsed step_bytes: {step_bytes}");
        println!("parsed waits: {waits}");
        println!("parsed wait_bytes: {wait_bytes}");
    }
}
