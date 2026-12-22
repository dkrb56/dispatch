//! The session files and the transcript read of the side panel (ticket
//! the-files-of-claude-code-are-read-only): `.claude/sessions/<pid>.json` of each running session
//! and the lines of `.claude/projects/<folder>/<session id>.jsonl` that the panel shows.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::core::info::{file_kind, is_descendant, parent_pids};

/// One MCP server of a Claude Code session.
#[derive(Serialize)]
pub(crate) struct Connector {
    name: String,
    /// `connected`, `pending` or `failed`.
    state: &'static str,
}

/// Claude Code writes `~/.claude/sessions/<pid>.json` for each session that runs.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionFile {
    pub(crate) pid: u32,
    pub(crate) session_id: String,
    pub(crate) kind: Option<String>,
    pub(crate) name: Option<String>,
    pub(crate) status: Option<String>,
    /// The file has this field only while the session is connected to Remote Control.
    pub(crate) bridge_session_id: Option<String>,
}

/// Whether `folder` below `parent` is the folder with the jobs of Claude Code, `.claude/jobs`. Text
/// can stand before the folder name in `parent`.
pub(crate) fn is_jobs_folder(parent: &str, folder: &str) -> bool {
    folder == "jobs" && parent.ends_with(".claude")
}

/// The `status` of the session of the process `pid`: `shell` when the turn ended and a background
/// command still runs. None without the file.
pub(crate) fn session_status(claude: &Path, pid: u32) -> Option<String> {
    serde_json::from_slice::<SessionFile>(&fs::read(claude.join("sessions").join(format!("{pid}.json"))).ok()?).ok()?.status
}

/// Reads the session file of each Claude Code session that runs, with the change time of the file.
pub(crate) fn running_sessions(claude: &Path) -> Vec<(SessionFile, SystemTime)> {
    let Ok(entries) = fs::read_dir(claude.join("sessions")) else {
        return Vec::new();
    };
    entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .filter_map(|path| {
            let session: SessionFile = serde_json::from_slice(&fs::read(&path).ok()?).ok()?;
            let modified = fs::metadata(&path).ok()?.modified().ok()?;
            Some((session, modified))
        })
        .collect()
}

/// Finds the Claude Code session whose process is below the shell of a terminal.
pub(crate) fn find_claude_session(claude: &Path, shell_pid: u32) -> Option<SessionFile> {
    let parents = parent_pids();
    running_sessions(claude)
        .into_iter()
        .filter(|(session, _)| is_descendant(&parents, session.pid, shell_pid))
        .max_by_key(|(session, modified)| (session.kind.as_deref() == Some("interactive"), *modified))
        .map(|(session, _)| session)
}

/// One line of a session transcript. Only the fields that the side panel needs.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    is_sidechain: bool,
    /// The user line that `/compact` writes: the summary of the earlier messages.
    #[serde(default)]
    is_compact_summary: bool,
    cwd: Option<String>,
    /// The time of the line, RFC 3339.
    timestamp: Option<String>,
    /// The title lines (kinds `custom-title`, `ai-title` and `last-prompt`).
    custom_title: Option<String>,
    ai_title: Option<String>,
    last_prompt: Option<String>,
    message: Option<Message>,
    attachment: Option<Attachment>,
}

/// A `deferred_tools_delta` attachment: the tools that the session got or lost.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attachment {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    added_names: Vec<String>,
    #[serde(default)]
    readded_names: Vec<String>,
    #[serde(default)]
    removed_names: Vec<String>,
    pending_mcp_servers: Option<Vec<String>>,
    failed_mcp_servers: Option<Vec<FailedServer>>,
}

#[derive(Deserialize)]
struct FailedServer {
    name: String,
}

#[derive(Deserialize)]
struct Message {
    model: Option<String>,
    usage: Option<Usage>,
    #[serde(default, deserialize_with = "parts")]
    content: Vec<Part>,
}

/// The parts of a message. A user line can hold its text as a plain string (the compact summary does): it has no parts.
fn parts<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Vec<Part>, D::Error> {
    match Value::deserialize(de)? {
        Value::String(_) => Ok(Vec::new()),
        value => serde_json::from_value(value).map_err(serde::de::Error::custom),
    }
}

#[derive(Deserialize)]
struct Usage {
    #[serde(default)]
    input_tokens: u64,
    #[serde(default)]
    cache_creation_input_tokens: u64,
    #[serde(default)]
    cache_read_input_tokens: u64,
}

#[derive(Deserialize)]
struct Part {
    #[serde(rename = "type")]
    kind: String,
    name: Option<String>,
    input: Option<Value>,
}

/// What the app read from one transcript. A poll reads only the new lines.
#[derive(Default)]
pub(crate) struct Transcript {
    path: Option<PathBuf>,
    offset: u64,
    /// Files of a gallery kind that the session wrote or looked at. The newest is last.
    pub(crate) outputs: Vec<String>,
    pub(crate) context_tokens: Option<u64>,
    pub(crate) model: Option<String>,
    /// The count of compact summary lines of the main session in the file.
    pub(crate) compactions: u32,
    /// The MCP tools that the session has. The name of a tool is `mcp__<server>__<tool>`.
    mcp_tools: HashSet<String>,
    /// The MCP servers that did not connect, as the last attachment gave them.
    pending_servers: Vec<String>,
    failed_servers: Vec<String>,
    /// The newest title lines of the chat. `title()` picks one, as the Chats list does.
    custom_title: Option<String>,
    ai_title: Option<String>,
    last_prompt: Option<String>,
    /// The time of the last reply of the main session (RFC 3339). Each reply renews the cache.
    pub(crate) last_reply_at: Option<String>,
}

#[derive(Default)]
pub struct Transcripts(pub(crate) Mutex<HashMap<String, Transcript>>);

/// Claude Code names a claude.ai connector `claude.ai <name>`, and `claude_ai_<name>` in a tool name.
fn connector_name(server: &str) -> String {
    match server.strip_prefix("claude_ai_") {
        Some(name) => name.replace('_', " "),
        None => server.strip_prefix("claude.ai ").unwrap_or(server).to_string(),
    }
}

impl Transcript {
    /// The MCP servers of the session. The connected servers are first.
    pub(crate) fn connectors(&self) -> Vec<Connector> {
        let connected: BTreeSet<String> = self
            .mcp_tools
            .iter()
            .filter_map(|tool| tool.strip_prefix("mcp__")?.split("__").next())
            .map(connector_name)
            .collect();
        let other = |servers: &[String], state| {
            let names: BTreeSet<String> = servers.iter().map(|server| connector_name(server)).collect();
            names
                .into_iter()
                .filter(|name| !connected.contains(name))
                .map(move |name| Connector { name, state })
                .collect::<Vec<_>>()
        };
        let mut connectors = other(&self.pending_servers, "pending");
        connectors.extend(other(&self.failed_servers, "failed"));
        connectors.splice(0..0, connected.iter().cloned().map(|name| Connector { name, state: "connected" }));
        connectors
    }

    /// The title of the chat: the custom title, else the AI title, else the last prompt.
    pub(crate) fn title(&self) -> Option<String> {
        self.custom_title.clone().or_else(|| self.ai_title.clone()).or_else(|| self.last_prompt.clone())
    }

    fn read(&mut self, entry: Entry) {
        if matches!(entry.kind.as_str(), "custom-title" | "ai-title" | "last-prompt") {
            self.custom_title = entry.custom_title.or(self.custom_title.take());
            self.ai_title = entry.ai_title.or(self.ai_title.take());
            self.last_prompt = entry.last_prompt.or(self.last_prompt.take());
            return;
        }
        if let Some(delta) = entry.attachment {
            if delta.kind == "deferred_tools_delta" && !entry.is_sidechain {
                for name in delta.added_names.into_iter().chain(delta.readded_names) {
                    if name.starts_with("mcp__") {
                        self.mcp_tools.insert(name);
                    }
                }
                for name in &delta.removed_names {
                    self.mcp_tools.remove(name);
                }
                if let Some(pending) = delta.pending_mcp_servers {
                    self.pending_servers = pending;
                }
                if let Some(failed) = delta.failed_mcp_servers {
                    self.failed_servers = failed.into_iter().map(|server| server.name).collect();
                }
            }
            return;
        }
        if entry.kind == "user" && entry.is_compact_summary && !entry.is_sidechain {
            self.compactions += 1;
            return;
        }
        let (true, Some(message)) = (entry.kind == "assistant", entry.message) else {
            return;
        };
        // Each reply of the main session renews the cache of Claude.
        if !entry.is_sidechain && entry.timestamp.is_some() {
            self.last_reply_at = entry.timestamp.clone();
        }
        // A subagent has its own context. The panel shows the context of the main session.
        if let (false, Some(usage)) = (entry.is_sidechain, &message.usage) {
            let tokens = usage.input_tokens
                + usage.cache_creation_input_tokens
                + usage.cache_read_input_tokens;
            if tokens > 0 {
                self.context_tokens = Some(tokens);
                self.model = message.model.clone();
            }
        }
        for part in message.content {
            let (Some(name), Some(input)) = (part.name, part.input) else {
                continue;
            };
            if part.kind != "tool_use" {
                continue;
            }
            let text = |key: &str| input.get(key).and_then(Value::as_str);
            let paths: Vec<&str> = match name.as_str() {
                "Write" | "Edit" | "MultiEdit" => text("file_path").into_iter().collect(),
                "NotebookEdit" => text("notebook_path").into_iter().collect(),
                // Claude reads an image to look at it. Thus an image from a command shows here.
                "Read" => text("file_path")
                    .filter(|path| file_kind(Path::new(path)) == "image")
                    .into_iter()
                    .collect(),
                "SendUserFile" => input
                    .get("files")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect(),
                _ => continue,
            };
            for path in paths {
                // Windows takes both separators; the gallery compares paths with `\`.
                #[cfg(windows)]
                let mut path = PathBuf::from(path.replace('/', "\\"));
                #[cfg(not(windows))]
                let mut path = PathBuf::from(path);
                if path.is_relative() {
                    let Some(cwd) = &entry.cwd else { continue };
                    path = Path::new(cwd).join(path);
                }
                // The side panel gallery shows no videos.
                if matches!(file_kind(&path), "other" | "video") {
                    continue;
                }
                let path = path.to_string_lossy().into_owned();
                self.outputs.retain(|known| !known.eq_ignore_ascii_case(&path));
                self.outputs.push(path);
            }
        }
    }

    /// Reads the lines that Claude Code added to the transcript since the last call.
    pub(crate) fn update(&mut self, claude: &Path, session_id: &str) {
        if self.path.is_none() {
            // The folder name comes from the start folder of the session. Look in all of them.
            self.path = fs::read_dir(claude.join("projects")).ok().and_then(|dirs| {
                dirs.flatten()
                    .map(|dir| dir.path().join(format!("{session_id}.jsonl")))
                    .find(|path| path.is_file())
            });
        }
        let Some(path) = self.path.clone() else { return };
        let Ok(mut file) = fs::File::open(&path) else { return };
        let len = file.metadata().map(|meta| meta.len()).unwrap_or(0);
        if len < self.offset {
            // The file is shorter than before. Read it again from the start.
            *self = Transcript { path: Some(path), ..Transcript::default() };
        }
        if len == self.offset || file.seek(SeekFrom::Start(self.offset)).is_err() {
            return;
        }
        let mut bytes = Vec::new();
        if file.read_to_end(&mut bytes).is_err() {
            return;
        }
        // Claude Code can be in the middle of a line. Use complete lines only.
        let Some(end) = bytes.iter().rposition(|&byte| byte == b'\n') else {
            return;
        };
        self.offset += end as u64 + 1;
        for line in bytes[..end].split(|&byte| byte == b'\n') {
            let Ok(line) = std::str::from_utf8(line) else { continue };
            // A fast test before the JSON parse. Most lines are not assistant messages or tool lists.
            if !line.contains("\"type\":\"assistant\"")
                && !line.contains("\"deferred_tools_delta\"")
                && !line.contains("\"isCompactSummary\":true")
                && !line.contains("\"type\":\"custom-title\"")
                && !line.contains("\"type\":\"ai-title\"")
                && !line.contains("\"type\":\"last-prompt\"")
            {
                continue;
            }
            if let Ok(entry) = serde_json::from_str::<Entry>(line) {
                self.read(entry);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_transcript_counts_its_compact_summaries() {
        let root = std::env::temp_dir().join(format!("dispatch-compact-{}", std::process::id()));
        let dir = root.join("projects").join("D--x");
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("s1.jsonl");
        let lines = [
            r#"{"type":"assistant","message":{"model":"m","usage":{"input_tokens":5,"cache_read_input_tokens":90000},"content":[]}}"#,
            r#"{"type":"user","isCompactSummary":true,"message":{"role":"user","content":"This session is being continued."}}"#,
            r#"{"type":"user","message":{"role":"user","content":"hello"}}"#,
            r#"{"type":"assistant","message":{"model":"m","usage":{"input_tokens":7,"cache_read_input_tokens":12000},"content":[]}}"#,
        ];
        fs::write(&file, format!("{}\n", lines.join("\n"))).unwrap();
        let mut transcript = Transcript::default();
        transcript.update(&root, "s1");
        assert_eq!(transcript.compactions, 1);
        assert_eq!(transcript.context_tokens, Some(12007));
        transcript.update(&root, "s1");
        assert_eq!(transcript.compactions, 1, "no new lines keep the count");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_transcript_keeps_no_video_output() {
        let root = std::env::temp_dir().join(format!("dispatch-video-output-{}", std::process::id()));
        let dir = root.join("projects").join("D--x");
        fs::create_dir_all(&dir).unwrap();
        let clip = root.join("clip.mp4").to_string_lossy().into_owned();
        let notes = root.join("notes.md").to_string_lossy().into_owned();
        let write = |path: &str| serde_json::json!({"type": "tool_use", "name": "Write", "input": {"file_path": path, "content": "x"}});
        let line = serde_json::json!({"type": "assistant", "message": {"model": "m", "content": [write(&clip), write(&notes)]}});
        fs::write(dir.join("s1.jsonl"), format!("{line}\n")).unwrap();
        let mut transcript = Transcript::default();
        transcript.update(&root, "s1");
        assert_eq!(transcript.outputs, vec![notes]);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_transcript_gives_the_title_and_the_time_of_the_last_main_reply() {
        let root = std::env::temp_dir().join(format!("dispatch-title-{}", std::process::id()));
        let dir = root.join("projects").join("D--x");
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("s2.jsonl");
        let lines = [
            r#"{"type":"last-prompt","lastPrompt":"fix the head…","sessionId":"s2"}"#,
            r#"{"type":"assistant","timestamp":"2026-12-15T10:00:00.000Z","message":{"model":"m","content":[]}}"#,
            r#"{"type":"ai-title","aiTitle":"Fix the header","sessionId":"s2"}"#,
            r#"{"type":"assistant","timestamp":"2026-12-15T10:05:00.000Z","message":{"model":"m","usage":{"input_tokens":5},"content":[]}}"#,
            r#"{"type":"assistant","isSidechain":true,"timestamp":"2026-12-15T10:09:00.000Z","message":{"model":"m","content":[]}}"#,
        ];
        fs::write(&file, format!("{}\n", lines.join("\n"))).unwrap();
        let mut transcript = Transcript::default();
        transcript.update(&root, "s2");
        assert_eq!(transcript.title().as_deref(), Some("Fix the header"), "the AI title beats the prompt");
        assert_eq!(transcript.last_reply_at.as_deref(), Some("2026-12-15T10:05:00.000Z"));
        let more = r#"{"type":"custom-title","customTitle":"My chat","sessionId":"s2"}"#;
        fs::write(&file, format!("{}\n{more}\n", lines.join("\n"))).unwrap();
        transcript.update(&root, "s2");
        assert_eq!(transcript.title().as_deref(), Some("My chat"), "the custom title beats the AI title");
        fs::remove_dir_all(&root).unwrap();
    }
}
