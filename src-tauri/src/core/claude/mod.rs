//! Each call of Claude Code by Dispatch, in one place (ticket one-module-owns-every-call-of-claude).
//!
//! Dispatch depends on commands, flags and file forms of Claude Code that can change with an
//! update. This module owns them, so that one search finds each dependence:
//!
//! - `cli`: each start of the `claude` program by the backend. No code outside this module makes
//!   that process; the test `only_this_module_starts_claude` holds it.
//! - `message`: words of the user for a running background session, typed through `claude attach` in
//!   a hidden terminal (ticket the-card-of-a-working-task-has-a-box). It needs a terminal, so it
//!   starts `claude` itself and not through `cli`.
//! - `COMMANDS` and `FLAGS`: the one list of the commands and flags of Claude Code that Dispatch
//!   uses, with where Dispatch uses each and what it needs from it. Each flag of `cli` stands in the
//!   list; the test `the_list_names_each_flag_of_the_calls` holds it.
//! - The block `#region Claude Code calls` of the worker script (`pipeline::WORKER_SCRIPT`, ticket
//!   one-block-of-worker-ps1-owns-every-call): each start of `claude` by the script, the read of the
//!   job file and the start arguments of a run. The test `the_worker_script_calls_claude_only_in_its_block`
//!   holds it, and checks each flag of the block against `FLAGS`.
//! - `flags`: the flags of the plan and work option files and the model and effort options of a
//!   session (`session_flags`), ticket the-option-files-and-the-terminal-start.
//! - `terminal`: the lines that start Claude Code in a terminal of the backend (`start_line`).
//! - The window file `src/claude.ts`: the lines that the window types into a terminal and the
//!   update line of the bar.
//! - `check`: the compatibility check of `dispatch-host --check-claude` (ticket
//!   compatibility-test-for-a-new-claude-code): a plan run, a work run, a reply, a resume and the
//!   transcript reads on a small test project, with PASS or FAIL per step.
//! - `rule_measure`: test code only, the measurement of the worker rules with real `claude -p` sessions.
//!
//! Each flag of `flags`, `terminal` and `src/claude.ts` stands in `FLAGS`. No code line outside
//! these places passes a flag of `FLAGS` as a literal; the test `no_flag_literal_outside_the_module`
//! holds it.
//!
//! The reads of the files of Claude Code stand here too (ticket the-files-of-claude-code-are-read-only):
//!
//! - `files`: the folders `.claude`, `.claude/projects` and `.claude/jobs` of a home folder, the
//!   folder name of a project in `projects`, and the list of the chat transcripts of a project.
//! - `session`: the session files `.claude/sessions/<pid>.json` and the transcript read of the side
//!   panel.
//! - `flow`: the transcripts `<session id>.jsonl`, the agent files `subagents/agent-<id>.jsonl` and
//!   their `.meta.json`, with the caches of the reads.
//! - `chats`: the chat list and chat view, and the worker list from the job files
//!   `.claude/jobs/<id>/state.json` and `timeline.jsonl`, the transcripts and the reports of Dispatch.
//!
//! No code line outside this module names one of these folders or files; the test
//! `the_files_of_claude_code_are_named_only_in_the_module` holds it.
//!
//! `FIELDS` names each field that Dispatch reads from these files and from the worker list
//! (ticket one-list-names-the-fields-of-the-claude). The files in `samples/` show exactly those
//! fields, one file per kind; after an update of Claude Code, put a real file beside its sample and
//! compare. The test `each_reader_reads_only_the_listed_fields` holds both: it fails when a sample
//! has a field that the list lacks or the list has a field that no sample has, and it runs the
//! readers on the samples.

pub mod chats;
pub mod check;
pub(crate) mod cli;
#[cfg(test)]
mod fields;
pub(crate) mod files;
pub(crate) mod flags;
pub mod flow;
pub mod message;
#[cfg(test)]
mod rule_measure;
pub(crate) mod session;
pub(crate) mod terminal;

/// The commands of Claude Code that Dispatch uses: the word, then where Dispatch uses it and what
/// it needs from it.
pub const COMMANDS: &[(&str, &str)] = &[
    ("agents", "cli::agents, with --json and --all: the list of the background sessions, also the ended ones, as JSON (the Workers list, the work run guard, the cleanup of archived tasks). Claude-Agents of the worker script block, the same. terminal::start_line and agentViewLine of src/claude.ts: the agent view of a terminal, with --cwd."),
    ("stop", "cli::stop: ends one background session (End button of the old sessions). Claude-Stop of the worker script block: the verb stop."),
    ("rm", "cli::remove: takes one ended session out of the list of Claude Code (archived tasks)."),
    ("logs", "cli::logs: the output of one background session; Dispatch reads its tail for a permission prompt."),
    ("auth status", "cli::AUTH_STATUS: JSON with the login state and the email (the bar). Ends with code 1 when nobody is signed in, and still writes the JSON."),
    ("attach", "terminal::start_line: the terminal line that opens a running worker; the window gives the attach id to it (src/claude.ts names no attach line). The refusal texts of the worker script. message::send: opens a running session in a hidden terminal and types words of the user into it; Ctrl+Z leaves it."),
    ("update", "CLAUDE_UPDATE_COMMAND of src/claude.ts: the line that the window gives the user to update Claude Code."),
    ("/context", "cli::context, in print mode: the context table of a session, as the result text of the JSON reply."),
    ("/usage", "cli::usage_args, in print mode: the weekly usage lines, as the result text of the JSON reply (the bar)."),
];

/// The flags of Claude Code that Dispatch uses: the flag, then each place that uses it and what it
/// needs from it.
pub const FLAGS: &[(&str, &str)] = &[
    ("-p", "cli::context, cli::print, cli::usage_args: print mode, one answer and then the end of the process."),
    ("--version", "cli::VERSION: the version of Claude Code (the bar); a missing program ends with an error code."),
    ("--json", "cli::agents, Claude-Agents of the worker script block: the list of the sessions as JSON."),
    ("--all", "cli::agents, Claude-Agents of the worker script block: the list also holds the ended sessions."),
    ("--resume", "cli::context: the session to read. Claude-Args of the worker script block resumes a run with it; a worker may not use it. The terminal lines: terminal::start_line continues a chat with it."),
    ("--fork-session", "cli::context: the read of /context does not change the session of the user. Claude-Args of the worker script block: a work run that moves to another work folder goes on as a copy there."),
    ("--no-session-persistence", "cli::context, cli::print, cli::usage_args: no saved chat for the call."),
    ("--strict-mcp-config", "cli::context, cli::print, cli::usage_args: no MCP server starts for the call."),
    ("--output-format", "cli::context, cli::print, cli::usage_args: with json, one JSON reply with the result text and the turn count."),
    ("--settings", "cli::context, cli::print, cli::usage_args: a settings file that turns the hooks off. flags::SETTINGS: the option files name the settings file of the workers."),
    ("--model", "cli::context, cli::print (the Rules popup, the commit message), cli::usage_args (haiku). flags::MODEL and flags::session_flags: the option files, the Rules popup and the terminal lines of terminal::start_line."),
    ("--effort", "cli::print (the Rules popup, the pick of the checks). flags::EFFORT and flags::session_flags: the option files and the terminal lines of terminal::start_line."),
    ("--tools", "cli::print: an empty value, so no tool runs. flags::TOOLS: the tools of a plan run and a work run in the option files."),
    ("--bg", "Claude-Args of the worker script block: starts a run as a background session and prints its job id. A worker may not use it."),
    ("--name", "Claude-Args of the worker script block: the name of the run in the list of the sessions; Dispatch finds the run of a ticket by it."),
    ("--permission-mode", "flags::PERMISSION_MODE, option files: the permission mode of a plan run and a work run."),
    ("--allowedTools", "flags::ALLOWED_TOOLS, option files: the allowed tool rules of a plan run."),
    ("--disallowedTools", "flags::DISALLOWED_TOOLS, option files: the refused tools of a plan run and a work run."),
    ("--autocompact", "flags::AUTOCOMPACT, option files: the context size at which a work run compacts. Run-Claude of the worker script block starts claude without CLAUDE_CODE_AUTO_COMPACT_WINDOW when the flag is there."),
    ("--cwd", "Terminal lines: terminal::start_line and agentViewLine of src/claude.ts, the folder of the agent view (claude agents --cwd)."),
    ("--continue", "Refused in a worker: a worker starts and resumes no session."),
    ("-r", "Refused in a worker: the short form of --resume."),
    ("-c", "Refused in a worker: the short form of --continue."),
];

/// The fields of the files of Claude Code that Dispatch reads: the file, the field path, then each
/// reader that uses it and what it needs from it. The files: `worker list` (the JSON of
/// `claude agents --json --all`), `session file` (`.claude/sessions/<pid>.json`), `job state`
/// (`.claude/jobs/<id>/state.json`), `job timeline` (`.claude/jobs/<id>/timeline.jsonl`), `agent
/// meta` (`subagents/agent-<id>.meta.json`) and `transcript` (`<session id>.jsonl`, and the agent
/// files `agent-<id>.jsonl` with the same lines). A path joins object keys with `.`; `[]` stands for
/// each element of a list. A path that ends with `*` is a value that a reader passes on whole: the
/// fields below it are not listed. The print mode replies (`/context`, `/usage`) and the JSON of
/// `auth status` are not in this list.
pub const FIELDS: &[(&str, &str, &str)] = &[
    ("worker list", "id", "chats::workers_of (the Worker id, the key of the kept facts, the job folder), chats::end_session (the session to stop), chats::stop_command (the run of the command), pipeline::worker_runs_in and running_worker_in (the job record), archive::old_workers (the session to remove), the worker script block (the job folder of Job-InFlight, the attach id); message::send and message::state (the run that gets the words)."),
    ("worker list", "kind", "chats::workers_of: an `interactive` session is no worker. chats::end_session, chats::stop_command and archive::old_workers: only `background`; message::send and message::state (only `background`)."),
    ("worker list", "name", "chats::workers_of (`<ticket> [plan]` or `[work]` is a run of the pipeline), pipeline::worker_runs_in and running_worker_in (the run of a ticket), archive::old_workers, chats::end_session, the worker script block (Run-Name)."),
    ("worker list", "cwd", "chats::workers_of (the project of a run, the next job of the same name), pipeline::worker_runs_in and running_worker_in (the project root or a work folder), archive::old_workers, the worker script block (Own-Worker)."),
    ("worker list", "sessionId", "chats::workers_of (the transcript and the agents of a worker, the transcript of the stuck check), the worker script block (the session of a resume); message::send and message::state (the transcript of the run)."),
    ("worker list", "startedAt", "chats::workers_of (milliseconds; the newest job of a name, the result of a run), pipeline::worker_runs_in and running_worker_in (the newest run), archive::old_workers (the age), the worker script block (the order of the runs)."),
    ("worker list", "state", "chats::workers_of (`working`, `blocked`, `done`, `failed`, `stopped`), pipeline::worker_runs_in and running_worker_in (`working`, or `blocked` with status `waiting`, or a `blocked` or `done` work run with background work in flight, runs), archive::old_workers (only `done`, `failed`, `stopped`), chats::stop_command (only `working`, or `blocked` or `done` with a status other than `waiting`), the worker script block. A work run that is `blocked` or `done`, or `working` and `idle`, with background work in flight counts as `working`, also with a written report, in chats::workers_of and in Worker-State of the worker script; message::send and message::state (only `working` or `blocked`, or `done` with background work in flight, gets words)."),
    ("worker list", "status", "chats::workers_of (`waiting` at a prompt, `idle` after the turn, `busy`; the stuck check skips `waiting`; a `blocked` or `done` run with background work in flight needs a status or a pid to count as `working`; an `idle` work run with background work in flight is not ended by its report), pipeline::worker_runs_in and running_worker_in (`waiting` at a prompt runs; else as chats::workers_of), chats::stop_command, the worker script block (the same); message::send and message::state (no words at `waiting`)."),
    ("worker list", "waitingFor", "chats::workers_of: why a blocked worker waits; `settle` drops it for a worker that is done."),
    ("worker list", "pid", "chats::workers_of (Claude Code still holds the session; the session process above the open commands whose processor time chats::command_signs samples; a `blocked` or `done` run with background work in flight and no status), pipeline::worker_runs_in and running_worker_in (the same), archive::old_workers (a session with a process stays), chats::stop_command (the session process above the command), the worker script block (as chats::workers_of, a `blocked` or `done` run); message::send and message::state (a run without a process gets no words)."),
    ("session file", "pid", "session::running_sessions and find_claude_session: the process of the session below the shell of a terminal."),
    ("session file", "sessionId", "session::find_claude_session: the transcript of the side panel and of the chat view."),
    ("session file", "kind", "session::find_claude_session: an `interactive` session comes first."),
    ("session file", "name", "info: the name of the session in the side panel."),
    ("session file", "status", "info and chats::chat_view: the status of the session, for example `idle` or `busy`. session::session_status: `shell` when the turn ended and a background command still runs."),
    ("session file", "bridgeSessionId", "info: Remote Control is connected while the field is there."),
    ("job state", "inFlight.tasks", "chats::job_finished: 0 with inFlight.queued 0 means nothing left in flight; else a work run that is `blocked`, `done` or `idle` still works and keeps its work folder; message::send and message::state: a `done` run then gets words; pipeline::worker_runs_in and running_worker_in: a `blocked` or `done` work run then runs. Not counted when inFlight.kinds names only `artifact_watch`. Job-InFlight of the worker script block, the same."),
    ("job state", "inFlight.queued", "chats::job_finished (also for pipeline::worker_runs_in and running_worker_in) and Job-InFlight of the worker script block, as inFlight.tasks, but only for 10 minutes after the last change of the file: Claude Code can keep an old number for weeks."),
    ("job state", "inFlight.kinds[]", "chats::job_finished (also for pipeline::worker_runs_in and running_worker_in) and Job-InFlight of the worker script block: only `artifact_watch`, the watch of a published page, means that inFlight.tasks does not count."),
    ("job state", "needs", "chats::job_needs: why a job stopped, as text."),
    ("job state", "fan[].id", "chats::job_fan: the id of an open background command, as the transcript names it. chats::stop_command: the command to end."),
    ("job state", "fan[].kind", "chats::job_fan: only `shell`, a Bash command, counts."),
    ("job state", "fan[].label", "chats::job_fan: the command, cut at about 200 characters; it names the command of a stuck or quiet run when the transcript does not."),
    ("job state", "fan[].doneAt", "chats::job_fan: an entry with this time ended; Claude Code keeps it in the list. chats::job_ended (milliseconds): the end of the command, for its running time."),
    ("job state", "fan[].failed", "chats::job_ended: the command ended with an error, or something killed it."),
    ("job state", "fan[].startedAt", "chats::job_fan (milliseconds; a stuck or quiet wait needs a command older than 30 minutes), chats::command_signs and chats::stop_command (the process that started near that time). chats::waits_on and chats::job_ended: the start of the running time."),
    ("job state", "reapedMidWorkAt", "chats::job_reaped: the time at which the daemon found the job dead while it worked."),
    ("job timeline", "at", "chats::timeline_end: the end of a worker, from the last line with a text `at`. Job-ConnectionStop of the worker script block, the same."),
    ("job timeline", "state", "chats::timeline_end: the state of the last step (`blocked` for a question, `working` for a crash). Job-ConnectionStop of the worker script block: only `blocked`."),
    ("job timeline", "detail", "Job-ConnectionStop of the worker script block: the message of a run that stopped at a connection error; it keeps the work folder for 10 minutes."),
    ("agent meta", "description", "flow::flow_of: what the session asked the agent to do."),
    ("agent meta", "toolUseId", "flow::flow_of: the tool call of the session that started the agent."),
    ("agent meta", "finished", "flow::flow_of: Claude Code marked the agent as finished."),
    ("transcript", "type", "Each reader: the line kinds `user` and `assistant` (flow, chats::read_chat, chats::worker_error, session::Transcript), `custom-title`, `ai-title` and `last-prompt` (chats::read_summary, session::Transcript; `type` stands first in such a line), `attachment` lines pass by their own kind. message::state_in: `queue-operation`, `attachment` and `user`."),
    ("transcript", "timestamp", "flow: the time of each event, of a reply, of a step mark and of a wait (RFC 3339). session::Transcript: the time of the last reply of the main session."),
    ("transcript", "cwd", "chats::read_summary: the folder of a chat. session::Transcript: the base of a relative file path."),
    ("transcript", "isSidechain", "flow (an agent line in the transcript of its session), chats::read_chat, session::Transcript: such a line is left out or counts for the agents."),
    ("transcript", "isMeta", "flow and chats::read_chat: a line of Claude Code for Claude; it shows nothing and is no prompt."),
    ("transcript", "isCompactSummary", "session::Transcript (the count of compactions) and chats::read_chat (a note)."),
    ("transcript", "isApiErrorMessage", "chats::worker_error: the last message is an API error of Claude Code."),
    ("transcript", "error", "chats::worker_error: the kind of that error, for example `rate_limit` or `authentication_failed`."),
    ("transcript", "customTitle", "chats::read_summary and session::Transcript: the title that the user gave the chat."),
    ("transcript", "aiTitle", "chats::read_summary and session::Transcript: the title that Claude Code made."),
    ("transcript", "lastPrompt", "chats::read_summary and session::Transcript: the last prompt, the title of a chat without another one."),
    ("transcript", "operation", "message::state_in: a line `queue-operation` with `enqueue` (the words wait) or `remove`."),
    ("transcript", "reason", "message::state_in: `absorbed_mid_turn` in a `remove` line: the run read the words at the timestamp of the line."),
    ("transcript", "content", "message::state_in: the words of a `queue-operation` line."),
    ("transcript", "toolUseResult.answers*", "chats::read_chat: the answers to a question of AskUserQuestion, a text or a list of labels per question."),
    ("transcript", "toolUseResult.backgroundTaskId", "chats::background_output: the id of the background command that a Bash call started."),
    ("transcript", "toolUseResult.backgroundOutputPath", "chats::background_output: the output file of that command; a stuck wait needs a file older than 30 minutes."),
    ("transcript", "attachment.type", "session::Transcript: only `deferred_tools_delta` counts. message::state_in: only `queued_command`."),
    ("transcript", "attachment.prompt", "message::state_in: the words of a `queued_command` that the run read in the middle of its turn."),
    ("transcript", "attachment.addedNames[]", "session::Transcript: the tools that the session got; `mcp__<server>__<tool>` gives a connected server."),
    ("transcript", "attachment.readdedNames[]", "session::Transcript: as attachment.addedNames."),
    ("transcript", "attachment.removedNames[]", "session::Transcript: the tools that the session lost."),
    ("transcript", "attachment.pendingMcpServers[]", "session::Transcript: the servers that still connect."),
    ("transcript", "attachment.failedMcpServers[].name", "session::Transcript: the servers that did not connect."),
    ("transcript", "message.id", "flow: a reply that stands on several lines counts once; the steps of a run."),
    ("transcript", "message.model", "flow (the tokens per model) and session::Transcript (the model of the side panel)."),
    ("transcript", "message.content", "As a text: chats::read_chat (a message of the user, a compact summary), flow (a prompt of the user for the waits), message::state_in (words that started a turn). As a list: the parts below."),
    ("transcript", "message.usage.input_tokens", "flow (tokens, context) and session::Transcript (context)."),
    ("transcript", "message.usage.cache_creation_input_tokens", "flow (tokens, context) and session::Transcript (context)."),
    ("transcript", "message.usage.cache_read_input_tokens", "flow (tokens, context) and session::Transcript (context)."),
    ("transcript", "message.usage.output_tokens", "flow: the tokens that a reply wrote."),
    ("transcript", "message.content[].type", "flow, chats::read_chat and session::Transcript: the part kinds `text`, `tool_use`, `tool_result` and `image`. chats::background_output: `tool_use` and `tool_result`."),
    ("transcript", "message.content[].text", "flow (a text event, the step lines `Step N:`), chats::read_chat (a message), chats::worker_error (the error text)."),
    ("transcript", "message.content[].name", "flow, chats::read_chat and session::Transcript: the tool names Bash, Edit, MultiEdit, Write, NotebookEdit, Read, SendUserFile and AskUserQuestion; each other name shows as it is."),
    ("transcript", "message.content[].id", "flow (a tool event, the evidence of a Bash call), chats::read_chat (a question) and chats::background_output (the call of a background command)."),
    ("transcript", "message.content[].tool_use_id", "flow (a result event, the result of a Bash call), chats::read_chat (an answer) and chats::background_output (the call of a background command)."),
    ("transcript", "message.content[].is_error", "flow (a failed call, the exit code of a Bash call) and chats::read_chat (a cancelled question)."),
    ("transcript", "message.content[].content", "As a text: flow, the output of a Bash call. As a list: the parts below."),
    ("transcript", "message.content[].content[].type", "flow: only a `text` part of a result counts."),
    ("transcript", "message.content[].content[].text", "flow: the output of a Bash call (`Exit code N` on the first line of an error)."),
    ("transcript", "message.content[].input.file_path", "flow (the detail and the file of Edit, MultiEdit and Write), chats::read_chat (the detail), session::Transcript (the files of Write, Edit, MultiEdit and of Read for an image)."),
    ("transcript", "message.content[].input.notebook_path", "flow (the detail) and session::Transcript (the file of NotebookEdit)."),
    ("transcript", "message.content[].input.files[]", "session::Transcript: the files of SendUserFile."),
    ("transcript", "message.content[].input.command", "flow (the detail, the Bash command of the evidence and its repeats), chats::read_chat (the detail) and chats::background_output (the background command, for the tooltip of a stuck or quiet run)."),
    ("transcript", "message.content[].input.pattern", "flow and chats::read_chat: the detail of a tool call."),
    ("transcript", "message.content[].input.description", "flow and chats::read_chat: the detail of a tool call. chats::background_output: the name of the background command on the card."),
    ("transcript", "message.content[].input.skill", "flow and chats::read_chat: the detail of a tool call."),
    ("transcript", "message.content[].input.url", "flow and chats::read_chat: the detail of a tool call."),
    ("transcript", "message.content[].input.query", "flow and chats::read_chat: the detail of a tool call."),
    ("transcript", "message.content[].input.old_string", "flow: the lines that an Edit removes."),
    ("transcript", "message.content[].input.new_string", "flow: the lines that an Edit adds."),
    ("transcript", "message.content[].input.content", "flow: the lines that a Write adds."),
    ("transcript", "message.content[].input.edits[].old_string", "flow: the lines that a MultiEdit removes."),
    ("transcript", "message.content[].input.edits[].new_string", "flow: the lines that a MultiEdit adds."),
    ("transcript", "message.content[].input.questions*", "chats::read_chat: the questions of AskUserQuestion, given whole to the chat view."),
];

/// One case of `WAITING_RUNS`: a work run as `claude agents` lists it, whether its report is written,
/// the numbers and the kinds of `inFlight` of its job, whether the file of the job is old, and the
/// state that the worker script and the worker list give it.
#[cfg(test)]
pub(crate) struct WaitingRun {
    pub(crate) state: &'static str,
    pub(crate) status: Option<&'static str>,
    pub(crate) report: bool,
    pub(crate) tasks: u64,
    pub(crate) queued: u64,
    pub(crate) kinds: &'static [&'static str],
    /// The file of the job changed last an hour ago, not now.
    pub(crate) old: bool,
    pub(crate) expected: &'static str,
}

/// The states of a work run that is blocked or done or whose turn ended (tickets
/// a-run-keeps-its-work-folder-while-its and the-window-shows-a-run-as-done-only-when). The test of the
/// worker script and the test of `chats::workers_of` read this one table, so both sides agree.
#[cfg(test)]
pub(crate) const WAITING_RUNS: &[WaitingRun] = &[
    // The turn ended while a background command runs, or while its notice waits: the run goes on.
    WaitingRun { state: "blocked", status: Some("idle"), report: false, tasks: 1, queued: 0, kinds: &["local_bash"], old: false, expected: "working" },
    WaitingRun { state: "blocked", status: Some("idle"), report: false, tasks: 0, queued: 1, kinds: &[], old: false, expected: "working" },
    // The turn ended with a question and nothing in flight.
    WaitingRun { state: "blocked", status: Some("idle"), report: false, tasks: 0, queued: 0, kinds: &[], old: false, expected: "done" },
    // A permission prompt.
    WaitingRun { state: "blocked", status: Some("waiting"), report: false, tasks: 1, queued: 0, kinds: &["local_bash"], old: false, expected: "blocked" },
    // No session any more, for example after a restart of the computer: the old numbers count for nothing.
    WaitingRun { state: "blocked", status: None, report: false, tasks: 1, queued: 0, kinds: &["local_bash"], old: false, expected: "done" },
    // An old notice and the watch of a published page are no running work; a command beside the watch is.
    WaitingRun { state: "blocked", status: Some("idle"), report: false, tasks: 0, queued: 1, kinds: &[], old: true, expected: "done" },
    WaitingRun { state: "blocked", status: Some("idle"), report: false, tasks: 1, queued: 0, kinds: &["artifact_watch"], old: false, expected: "done" },
    WaitingRun { state: "blocked", status: Some("idle"), report: false, tasks: 2, queued: 0, kinds: &["artifact_watch", "local_bash"], old: false, expected: "working" },
    // Claude Code left the run at working and its report is written: the same rules.
    WaitingRun { state: "working", status: Some("idle"), report: true, tasks: 1, queued: 0, kinds: &["local_bash"], old: false, expected: "working" },
    WaitingRun { state: "working", status: Some("idle"), report: true, tasks: 0, queued: 0, kinds: &[], old: false, expected: "done" },
    WaitingRun { state: "working", status: Some("idle"), report: true, tasks: 0, queued: 1, kinds: &[], old: false, expected: "working" },
    WaitingRun { state: "working", status: Some("idle"), report: true, tasks: 0, queued: 1, kinds: &[], old: true, expected: "done" },
    WaitingRun { state: "working", status: Some("idle"), report: true, tasks: 1, queued: 0, kinds: &["artifact_watch"], old: false, expected: "done" },
    // The command runs and no report is written.
    WaitingRun { state: "working", status: Some("idle"), report: false, tasks: 1, queued: 0, kinds: &["local_bash"], old: false, expected: "working" },
    // The turn still goes on.
    WaitingRun { state: "working", status: Some("busy"), report: true, tasks: 1, queued: 0, kinds: &["local_bash"], old: false, expected: "working" },
    // Claude Code marked the run done from the words of its last message, but its command still runs
    // (ticket a-run-that-claude-code-marks-done-keeps).
    WaitingRun { state: "done", status: Some("busy"), report: false, tasks: 1, queued: 0, kinds: &["local_bash"], old: false, expected: "working" },
    WaitingRun { state: "done", status: Some("idle"), report: false, tasks: 1, queued: 0, kinds: &["local_bash"], old: false, expected: "working" },
    WaitingRun { state: "done", status: Some("busy"), report: true, tasks: 1, queued: 0, kinds: &["local_bash"], old: false, expected: "working" },
    WaitingRun { state: "done", status: Some("idle"), report: false, tasks: 0, queued: 1, kinds: &[], old: false, expected: "working" },
    WaitingRun { state: "done", status: Some("idle"), report: false, tasks: 2, queued: 0, kinds: &["artifact_watch", "local_bash"], old: false, expected: "working" },
    // Nothing in flight, no session any more, a prompt, an old notice or only the watch of a page: done.
    WaitingRun { state: "done", status: Some("idle"), report: false, tasks: 0, queued: 0, kinds: &[], old: false, expected: "done" },
    WaitingRun { state: "done", status: Some("busy"), report: false, tasks: 0, queued: 0, kinds: &[], old: false, expected: "done" },
    WaitingRun { state: "done", status: None, report: false, tasks: 1, queued: 0, kinds: &["local_bash"], old: false, expected: "done" },
    WaitingRun { state: "done", status: Some("waiting"), report: false, tasks: 1, queued: 0, kinds: &["local_bash"], old: false, expected: "done" },
    WaitingRun { state: "done", status: Some("idle"), report: false, tasks: 0, queued: 1, kinds: &[], old: true, expected: "done" },
    WaitingRun { state: "done", status: Some("idle"), report: false, tasks: 1, queued: 0, kinds: &["artifact_watch"], old: false, expected: "done" },
];

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    /// The words of a source text that look like a flag of Claude Code: each word that starts with
    /// `--`, and `-p`.
    fn flag_words(text: &str) -> Vec<String> {
        let mut words: Vec<String> = text
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '-'))
            .filter(|word| (word.len() > 2 && word.starts_with("--") && !word.starts_with("---")) || *word == "-p")
            .map(str::to_string)
            .collect();
        words.sort();
        words.dedup();
        words
    }

    /// The window file of the module: the lines that the window types into a terminal.
    fn window_file() -> String {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("src").join("claude.ts");
        std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()))
    }

    #[test]
    fn the_list_names_each_flag_of_the_calls() {
        let words = flag_words(include_str!("cli.rs"));
        assert!(words.contains(&"--json".to_string()) && words.contains(&"-p".to_string()), "the search finds no flag: {words:?}");
        let window = window_file();
        let files = [("cli.rs", include_str!("cli.rs")), ("flags.rs", include_str!("flags.rs")), ("terminal.rs", include_str!("terminal.rs")), ("src/claude.ts", window.as_str())];
        for (name, text) in files {
            let words = flag_words(text);
            let known = if name == "src/claude.ts" { "--cwd" } else { "--model" };
            assert!(words.contains(&known.to_string()) || name == "cli.rs", "the search finds no flag in {name}: {words:?}");
            let missing: Vec<&String> = words.iter().filter(|word| !FLAGS.iter().any(|(flag, _)| flag == word)).collect();
            assert!(missing.is_empty(), "{name} uses flags that FLAGS lacks: {missing:?}");
        }
        for (word, use_) in FLAGS.iter().chain(COMMANDS) {
            assert!(!word.is_empty() && !use_.is_empty(), "an empty entry in the list: {word:?}");
        }
    }

    /// Each `.rs` file below `dir`, also in sub folders.
    fn rust_files(dir: &Path, files: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                rust_files(&path, files);
            } else if path.extension().is_some_and(|extension| extension == "rs") {
                files.push(path);
            }
        }
    }

    #[test]
    fn only_this_module_starts_claude() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let own = src.join("core").join("claude");
        let mut files = Vec::new();
        rust_files(&src, &mut files);
        assert!(files.len() > 10, "the search finds no source files below {}", src.display());
        let patterns = ["claude_command", "Command::new(\"claude", "\"/C\", \"claude\""];
        let mut found = Vec::new();
        for file in files.iter().filter(|file| !file.starts_with(&own)) {
            let text = std::fs::read_to_string(file).unwrap();
            for (number, line) in text.lines().enumerate() {
                if patterns.iter().any(|pattern| line.contains(pattern)) {
                    found.push(format!("{}:{}: {}", file.display(), number + 1, line.trim()));
                }
            }
        }
        assert!(found.is_empty(), "code outside core/claude starts claude:\n{}", found.join("\n"));
    }

    /// The rule that a code line breaks when it names a file or folder of Claude Code, or `None`.
    /// Rule 1: a folder name as a literal. Rule 2: a path text into a folder. Rule 3: a name in a
    /// transcript or job folder. Rule 4: a transcript file, unless the line names a `.jsonl` file of
    /// Dispatch.
    fn claude_file_rule(line: &str) -> Option<u8> {
        let folders = ["projects", "sessions", "jobs"];
        if folders.iter().any(|folder| line.contains(&format!("\"{folder}\""))) {
            return Some(1);
        }
        if folders.iter().any(|folder| line.contains(&format!(".claude/{folder}")) || line.contains(&format!(".claude\\\\{folder}"))) {
            return Some(2);
        }
        if ["\"subagents\"", "\"agent-", "timeline.jsonl", "meta.json"].iter().any(|name| line.contains(name)) {
            return Some(3);
        }
        let own = ["tickets.jsonl", "archive/tickets/", "usage-history.jsonl", "months_dir("];
        if line.contains("jsonl") && !own.iter().any(|name| line.contains(name)) {
            return Some(4);
        }
        None
    }

    #[test]
    fn the_files_of_claude_code_are_named_only_in_the_module() {
        // The search finds the fail case: these lines name a file of Claude Code; the others do not.
        let hit = |line: &str| code_lines(line, true).iter().find_map(|(_, line)| claude_file_rule(line));
        assert_eq!(hit(r#"let dir = home.join(".claude").join("projects");"#), Some(1));
        assert_eq!(hit(r#"let jobs = format!("{home}/.claude/jobs/{id}");"#), Some(2));
        assert_eq!(hit(r#"let agents = folder.join(session).join("subagents");"#), Some(3));
        assert_eq!(hit(r#"let path = dir.join(format!("{session_id}.jsonl"));"#), Some(4));
        assert_eq!(hit(r#"if path.extension().is_none_or(|ext| ext != "jsonl") {"#), Some(4));
        assert_eq!(hit(r#"let tickets = root.join(".dispatch").join("tickets.jsonl");"#), None);
        assert_eq!(hit(r#"let file = months_dir(&root).join(format!("{month}.jsonl"));"#), None);
        assert_eq!(hit(r#"// home.join(".claude").join("projects") holds the transcripts."#), None);
        // The source files outside the module.
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let own = src.join("core").join("claude");
        let mut files = Vec::new();
        rust_files(&src, &mut files);
        assert!(files.len() > 10, "the search finds no source files below {}", src.display());
        let mut found = Vec::new();
        for file in files.iter().filter(|file| !file.starts_with(&own)) {
            let text = std::fs::read_to_string(file).unwrap();
            for (number, line) in code_lines(&text, true) {
                if let Some(rule) = claude_file_rule(line) {
                    found.push(format!("{}:{number}: rule {rule}: {}", file.display(), line.trim()));
                }
            }
        }
        assert!(found.is_empty(), "code outside core/claude names a file or folder of Claude Code:\n{}", found.join("\n"));
    }

    /// Words of `FLAGS` that git, the shell and yarn also use. A literal that is only one of these
    /// words is no hit (decision 1 of the plan of ticket the-option-files-and-the-terminal-start):
    /// the backend passes them to other programs in five files.
    const SHARED_WORDS: [&str; 5] = ["-p", "-r", "-c", "--all", "--cwd"];

    /// True when `flag` stands at byte `at` of `text` as a whole word: no letter, digit or `-` follows.
    fn whole_word_at(text: &str, at: usize, flag: &str) -> bool {
        text[at..].starts_with(flag) && !text[at + flag.len()..].chars().next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '-')
    }

    /// The flags of `FLAGS` that a code line passes as a literal. (a) Rust only: the literal is the
    /// flag alone. (b) A quote, one space, the flag. (c) A literal that starts with `claude ` and holds
    /// the flag later. A Rust literal opens with a double quote; a window literal also with a single
    /// quote or a backtick.
    fn flag_literals(text: &str, rust: bool) -> Vec<String> {
        let quotes: &[char] = if rust { &['"'] } else { &['"', '\'', '`'] };
        let mut hits = Vec::new();
        for (flag, _) in FLAGS {
            let alone = rust && !SHARED_WORDS.contains(flag) && text.contains(&format!("\"{flag}\""));
            let in_literal = quotes.iter().any(|quote| {
                let open = format!("{quote} {flag}");
                let after_quote = text.match_indices(&open).any(|(at, _)| whole_word_at(text, at + 2, flag));
                let after_claude = text.match_indices(&format!("{quote}claude ")).any(|(at, _)| {
                    let body = &text[at + 1..];
                    let body = body.find(*quote).map_or(body, |end| &body[..end]);
                    body.match_indices(&format!(" {flag}")).any(|(at, _)| whole_word_at(body, at + 1, flag))
                });
                after_quote || after_claude
            });
            if alone || in_literal {
                hits.push(flag.to_string());
            }
        }
        hits
    }

    /// The code lines of a source file with their numbers from 1. A Rust file loses its comment
    /// lines, the worker script (its own test checks it) and the tests module at its end; a window
    /// file loses its comment lines.
    fn code_lines(text: &str, rust: bool) -> Vec<(usize, &str)> {
        let mut lines = Vec::new();
        let mut in_script = false;
        for (number, line) in text.lines().enumerate() {
            let trimmed = line.trim();
            if rust && trimmed.ends_with("mod tests {") {
                break;
            }
            if rust && trimmed.starts_with("pub(crate) const WORKER_SCRIPT") {
                in_script = true;
            }
            if in_script {
                in_script = trimmed != "\"##;";
                continue;
            }
            let comment = trimmed.starts_with("//") || (!rust && (trimmed.starts_with("/*") || trimmed.starts_with('*')));
            if !comment {
                lines.push((number + 1, line));
            }
        }
        lines
    }

    /// Each `.ts` file below `dir`, also in sub folders.
    fn window_files(dir: &Path, files: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                window_files(&path, files);
            } else if path.extension().is_some_and(|extension| extension == "ts") {
                files.push(path);
            }
        }
    }

    #[test]
    fn no_flag_literal_outside_the_module() {
        // The search finds the fail case: these lines pass a flag; the others do not.
        let hit = |line: &str, rust: bool| code_lines(line, rust).iter().flat_map(|(_, line)| flag_literals(line, rust)).collect::<Vec<String>>();
        assert_eq!(hit(r#"cmd.args(["--model", m]);"#, true), ["--model"]);
        assert_eq!(hit(r#"let name = " --name Chat";"#, true), ["--name"]);
        assert_eq!(hit(r#"format!("claude --resume {id}")"#, true), ["--resume"]);
        assert_eq!(hit("const line = `claude agents --cwd ${folder}`;", false), ["--cwd"]);
        assert!(hit(r#"git(root, &["log", "--all", "-p"]);"#, true).is_empty());
        assert!(hit(r#"// cmd.args(["--model", m]);"#, true).is_empty());
        assert!(hit(r#"  * `claude --resume ${id}` continues the chat."#, false).is_empty());
        assert!(hit(r#""Bash(claude agents --json --all)".to_string(),"#, true).is_empty());
        assert!(hit(r#"root.style.setProperty("--bg", color);"#, false).is_empty());
        // The source files outside the module.
        let backend = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let window = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("src");
        let (own, own_window) = (backend.join("core").join("claude"), window.join("claude.ts"));
        let mut files = Vec::new();
        rust_files(&backend, &mut files);
        let rust_count = files.len();
        window_files(&window, &mut files);
        assert!(rust_count > 10 && files.len() > rust_count + 10, "the search finds no source files below {} and {}", backend.display(), window.display());
        let mut found = Vec::new();
        for (index, file) in files.iter().enumerate().filter(|(_, file)| !file.starts_with(&own) && **file != own_window) {
            let rust = index < rust_count;
            let text = std::fs::read_to_string(file).unwrap();
            for (number, line) in code_lines(&text, rust) {
                let flags = flag_literals(line, rust);
                if !flags.is_empty() {
                    found.push(format!("{}:{number}: {}: {}", file.display(), flags.join(" "), line.trim()));
                }
            }
        }
        assert!(found.is_empty(), "code outside core/claude and src/claude.ts passes a flag of FLAGS as a literal:\n{}", found.join("\n"));
    }

    #[test]
    fn the_worker_script_calls_claude_only_in_its_block() {
        let script = crate::core::pipeline::WORKER_SCRIPT;
        let lines: Vec<&str> = script.lines().collect();
        let marks = |mark: &str| lines.iter().enumerate().filter(|(_, line)| line.trim() == mark).map(|(number, _)| number).collect::<Vec<usize>>();
        let (begins, ends) = (marks("#region Claude Code calls"), marks("#endregion Claude Code calls"));
        assert!(begins.len() == 1 && ends.len() == 1, "the worker script needs each mark of the block once: begin at {begins:?}, end at {ends:?}");
        let (begin, end) = (begins[0], ends[0]);
        assert!(begin < end, "the mark #region Claude Code calls stands after its #endregion");
        let patterns = ["& claude", "'jobs'", "state.json", "timeline.jsonl"];
        let outside: Vec<String> = lines
            .iter()
            .enumerate()
            .filter(|(number, line)| (*number < begin || *number > end) && patterns.iter().any(|pattern| line.contains(pattern)))
            .map(|(number, line)| format!("script line {}: {}", number + 1, line.trim()))
            .collect();
        assert!(outside.is_empty(), "the worker script calls claude or reads the job file outside its block #region Claude Code calls:\n{}", outside.join("\n"));
        let block = lines[begin..=end].join("\n");
        let calls = block.matches("& claude").count();
        assert!(calls >= 3, "the block holds {calls} calls `& claude`, fewer than 3: the search finds not every call");
        assert!(block.contains("'jobs'"), "the block holds no read of the job file ('jobs')");
        let words = flag_words(&block);
        assert!(words.contains(&"--bg".to_string()) && words.contains(&"--resume".to_string()), "the search finds no flag in the block: {words:?}");
        let missing: Vec<&String> = words.iter().filter(|word| !FLAGS.iter().any(|(flag, _)| flag == word)).collect();
        assert!(missing.is_empty(), "the block of the worker script uses flags that FLAGS lacks: {missing:?}");
    }
}
