//! Types words of the user into a running background session (ticket
//! the-card-of-a-working-task-has-a-box): the box of the card of a working task.
//!
//! Claude Code has no command that gives words to a running session. So `send` opens the session with
//! `claude attach <id>` in a hidden pseudo terminal, types the words, sends them with Enter and leaves
//! with Ctrl+Z. Measured with Claude Code 2.1.354 (2026-12-26):
//!
//! - During a turn the words wait as `queue-operation` `enqueue` in the transcript. The run reads them
//!   after its next tool call; the transcript then has `remove` with the reason `absorbed_mid_turn`. A
//!   command that runs in the foreground moves to the background at once.
//! - A session whose turn ended takes the words as a `user` line and starts a turn at once.
//! - Keys in small pieces keep the line breaks and stay plain text. A large piece at once counts as a
//!   paste, and Claude Code wraps it in `<pasted_content>`.
//!
//! A key at a permission prompt answers it. So the first line has no digit, `y` or `n`, and nothing
//! follows, also no Enter, before the screen shows this line in the message box.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde::Serialize;
use serde_json::Value;

use crate::core::claude::chats::{check_session_id, permission_prompt, screen_text, transcript_path, worker_finished};
use crate::core::claude::{cli, files, flow};
use crate::core::{err, Core};

/// The start of the message box on the screen of a session. A list of options has a normal space there.
const BOX: &str = "❯\u{a0}";
/// The letters of a mark: none that answers a prompt.
const MARK_LETTERS: &[u8; 16] = b"abcdefghkmpqrstu";
const MARK_LENGTH: usize = 10;
/// The most characters of one message.
const MAX_CHARS: usize = 8000;
/// The characters of one piece of typed text, and the pause after it.
const PIECE: usize = 32;
const PIECE_PAUSE: Duration = Duration::from_millis(8);
/// The longest wait for the message box, for the first line in it, and for the words in the transcript.
const OPEN_LIMIT: Duration = Duration::from_secs(10);
const ECHO_LIMIT: Duration = Duration::from_secs(5);
const ARRIVE_LIMIT: Duration = Duration::from_secs(5);
/// The output of the hidden terminal that stays: Claude Code writes the whole screen again and again.
const SCREEN_BYTES: usize = 256 * 1024;
/// The state of a message reads the end of the transcript first.
const TAIL_BYTES: u64 = 1024 * 1024;
/// An ended session loses its words only when its transcript rests this long.
const REST: Duration = Duration::from_secs(5);

const AT_PROMPT: &str = "The run waits for a permission. Answer it first, then send your words.";
const ENDED: &str = "The run ended before it could read your words.";

/// What became of a message.
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MessageState {
    /// `waiting`, `taken` or `lost`.
    state: &'static str,
    /// The time at which the run took the words (RFC 3339).
    taken_at: Option<String>,
}

/// A mark for the first line of a message: random letters that no prompt takes as an answer.
fn new_mark() -> Result<String, String> {
    let mut bytes = [0u8; MARK_LENGTH];
    getrandom::fill(&mut bytes).map_err(err)?;
    Ok(bytes.iter().map(|byte| MARK_LETTERS[usize::from(byte % 16)] as char).collect())
}

/// The first line of a message. It also keeps words that start with `/` or `!` from being a command.
fn first_line(mark: &str) -> String {
    format!("[Words of the user from the task card: {mark}]")
}

/// The words as keys: the line breaks stay, a tab is a space, and no other control character stays.
fn typed_words(words: &str) -> String {
    let text: String = words
        .replace("\r\n", "\n")
        .chars()
        .map(|c| if c == '\r' { '\n' } else if c == '\t' { ' ' } else { c })
        .filter(|c| *c == '\n' || !c.is_control())
        .collect();
    text.trim().to_string()
}

/// The entry of a background session in the list of `claude agents`.
fn entry_of<'a>(sessions: &'a [Value], job: &str) -> Option<&'a Value> {
    sessions.iter().find(|session| text_of(session, "id") == Some(job) && text_of(session, "kind") == Some("background"))
}

fn text_of<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

/// The session still runs: it has a process, and it works or waits. A session that Claude Code marks
/// `done` waits only while its background work is `in_flight` and it is not at a prompt (ticket
/// a-run-that-claude-code-marks-done-keeps), as in `Worker::can_park`.
fn runs(entry: &Value, in_flight: bool) -> bool {
    entry.get("pid").and_then(Value::as_u64).is_some()
        && match text_of(entry, "state") {
            Some("working" | "blocked") => true,
            Some("done") => in_flight && text_of(entry, "status") != Some("waiting"),
            _ => false,
        }
}

/// Whether the job file of the run `job` names background work in flight.
fn work_in_flight(core: &Core, job: &str) -> Result<bool, String> {
    Ok(worker_finished(&core.home_dir()?.join(".claude"), job, SystemTime::now()) == Some(false))
}

/// Why no words can go into a session now, or `None`.
fn refusal(entry: Option<&Value>, in_flight: bool) -> Option<&'static str> {
    match entry {
        Some(entry) if runs(entry, in_flight) => (text_of(entry, "status") == Some("waiting")).then_some(AT_PROMPT),
        _ => Some(ENDED),
    }
}

/// The background sessions, also the ended ones.
fn sessions() -> Result<Vec<Value>, String> {
    let output = cli::agents().map_err(err)?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    serde_json::from_slice(&output.stdout).map_err(err)
}

/// The words of the user in a transcript line: a text, or the text parts of a list. A tool result that
/// quotes a mark is no message.
fn has_mark(content: Option<&Value>, mark: &str) -> bool {
    match content {
        Some(Value::String(text)) => text.contains(mark),
        Some(Value::Array(parts)) => parts.iter().any(|part| text_of(part, "text").is_some_and(|text| text.contains(mark))),
        _ => false,
    }
}

/// What the transcript lines `text` say about the message with `mark`: `None` when no line has it.
pub(super) fn state_in(text: &str, mark: &str) -> Option<MessageState> {
    let mut found = None;
    for line in text.lines().filter(|line| line.contains(mark)) {
        let Ok(line) = serde_json::from_str::<Value>(line) else { continue };
        let flag = |key: &str| line.get(key).and_then(Value::as_bool) == Some(true);
        let taken = match text_of(&line, "type") {
            Some("queue-operation") if has_mark(line.get("content"), mark) => match text_of(&line, "operation") {
                Some("enqueue") => false,
                Some("remove") if text_of(&line, "reason") == Some("absorbed_mid_turn") => true,
                _ => continue,
            },
            Some("attachment") => {
                let Some(attachment) = line.get("attachment") else { continue };
                if text_of(attachment, "type") != Some("queued_command") || !has_mark(attachment.get("prompt"), mark) {
                    continue;
                }
                true
            }
            Some("user") if !flag("isMeta") && !flag("isSidechain") && has_mark(line.get("message").and_then(|message| message.get("content")), mark) => true,
            _ => continue,
        };
        if taken {
            return Some(MessageState { state: "taken", taken_at: text_of(&line, "timestamp").map(str::to_string) });
        }
        found = Some(MessageState { state: "waiting", taken_at: None });
    }
    found
}

/// The text of a transcript from byte `from` to its end.
fn transcript_text(path: &std::path::Path, from: u64) -> Result<String, String> {
    use std::io::{Seek, SeekFrom};
    let mut file = std::fs::File::open(path).map_err(err)?;
    file.seek(SeekFrom::Start(from)).map_err(err)?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(err)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// The transcript of a listed session.
fn transcript_of(core: &Core, entry: Option<&Value>) -> Result<Option<PathBuf>, String> {
    let projects = flow::chat_folders(&files::projects_dir(&core.home_dir()?));
    Ok(entry.and_then(|entry| text_of(entry, "sessionId")).and_then(|session| transcript_path(&projects, session)))
}

/// The hidden terminal in which a session is open. The drop ends the terminal, never the session.
struct Attached {
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    screen: Arc<Mutex<Vec<u8>>>,
    child: Box<dyn portable_pty::Child + Send + Sync>,
    _master: Box<dyn portable_pty::MasterPty + Send>,
}

impl Attached {
    fn open(core: &Core, job: &str) -> Result<Self, String> {
        #[cfg(windows)]
        let mut command = {
            let mut command = CommandBuilder::new("cmd");
            command.args(["/C", "claude", "attach", job]);
            command
        };
        #[cfg(not(windows))]
        let mut command = {
            let mut command = CommandBuilder::new("claude");
            command.args(["attach", job]);
            command.env("TERM", "xterm-256color");
            command
        };
        command.cwd(core.home_dir()?);
        // The size of the screen that a background session has without a terminal.
        let pair = native_pty_system().openpty(PtySize { rows: 50, cols: 200, pixel_width: 0, pixel_height: 0 }).map_err(err)?;
        let child = pair.slave.spawn_command(command).map_err(err)?;
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().map_err(err)?;
        let writer = Arc::new(Mutex::new(pair.master.take_writer().map_err(err)?));
        let screen = Arc::new(Mutex::new(Vec::new()));
        let (answers, output) = (writer.clone(), screen.clone());
        std::thread::spawn(move || {
            let mut buffer = [0u8; 8192];
            while let Ok(count @ 1..) = reader.read(&mut buffer) {
                // The pseudo console of Windows asks for the cursor position and shows nothing before the
                // answer. A window answers this; here no window is there.
                if buffer[..count].windows(4).any(|part| part == b"\x1b[6n") {
                    let _ = answers.lock().unwrap().write_all(b"\x1b[1;1R");
                }
                let mut output = output.lock().unwrap();
                output.extend_from_slice(&buffer[..count]);
                let old = output.len().saturating_sub(SCREEN_BYTES);
                output.drain(..old);
            }
        });
        Ok(Self { writer, screen, child, _master: pair.master })
    }

    fn screen(&self) -> String {
        String::from_utf8_lossy(&self.screen.lock().unwrap()).into_owned()
    }

    fn keys(&self, keys: &str) -> Result<(), String> {
        let mut writer = self.writer.lock().unwrap();
        writer.write_all(keys.as_bytes()).and_then(|()| writer.flush()).map_err(err)
    }

    /// Types `text` in small pieces, so that Claude Code takes it as keys and not as a paste.
    fn type_text(&self, text: &str) -> Result<(), String> {
        let chars: Vec<char> = text.chars().collect();
        for piece in chars.chunks(PIECE) {
            // A key must not answer a prompt that opens while the text goes in.
            if at_prompt(&self.screen()) {
                return Err(AT_PROMPT.to_string());
            }
            self.keys(&piece.iter().collect::<String>())?;
            std::thread::sleep(PIECE_PAUSE);
        }
        Ok(())
    }

    /// Waits until `ready` holds for the screen. An error when a permission prompt opens, when the
    /// terminal ends or when `limit` passes.
    fn wait(&mut self, limit: Duration, ready: impl Fn(&str) -> bool) -> Result<(), String> {
        let end = Instant::now() + limit;
        loop {
            let screen = self.screen();
            if at_prompt(&screen) {
                return Err(AT_PROMPT.to_string());
            }
            if ready(&screen) {
                return Ok(());
            }
            if self.child.try_wait().map_err(err)?.is_some() {
                let said = screen_text(&screen);
                let said = said.lines().map(str::trim).rfind(|line| !line.is_empty()).unwrap_or("no reason").to_string();
                return Err(format!("Claude Code did not open the run: {said}"));
            }
            if Instant::now() > end {
                return Err("The message box of the run did not answer.".to_string());
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

impl Drop for Attached {
    fn drop(&mut self) {
        // Ctrl+Z leaves the session; it goes on.
        let _ = self.keys("\x1a");
        let end = Instant::now() + Duration::from_secs(1);
        while Instant::now() < end && matches!(self.child.try_wait(), Ok(None)) {
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A permission prompt stands on the screen now: its box came after the last message box.
fn at_prompt(screen: &str) -> bool {
    screen.rsplit(BOX).next().is_some_and(|rest| permission_prompt(rest).is_some())
}

/// The message box shows the first line with `mark`.
fn box_has(screen: &str, mark: &str) -> bool {
    screen.rsplit(BOX).next().is_some_and(|rest| screen != rest && screen_text(rest).contains(mark))
}

/// Types `words` into the run `job` and ends when Claude Code holds them: the run reads them at its
/// next step. Gives the mark of the message, for `state`. No words arrive after an error.
pub fn send(core: &Core, job: String, words: String) -> Result<String, String> {
    check_session_id(&job)?;
    let words = typed_words(&words);
    if words.is_empty() {
        return Err("The message is empty.".to_string());
    }
    if words.chars().count() > MAX_CHARS {
        return Err(format!("The message is too long: {MAX_CHARS} characters maximum."));
    }
    let list = sessions()?;
    let entry = entry_of(&list, &job);
    if let Some(reason) = refusal(entry, work_in_flight(core, &job)?) {
        return Err(reason.to_string());
    }
    let transcript = transcript_of(core, entry)?.ok_or("Dispatch found no chat file of this run.")?;
    let from = std::fs::metadata(&transcript).map_err(err)?.len();
    let mark = new_mark()?;
    let arrived = || transcript_text(&transcript, from).ok().and_then(|text| state_in(&text, &mark)).is_some();

    let mut terminal = Attached::open(core, &job)?;
    terminal.wait(OPEN_LIMIT, |screen| screen.contains(BOX))?;
    let first = first_line(&mark);
    let rest = format!("\n{words}");
    let sent = (|| {
        terminal.type_text(&first)?;
        terminal.wait(ECHO_LIMIT, |screen| box_has(screen, &mark))?;
        // The space closes the list of files that a last word with `@` opens: Enter would pick from it.
        terminal.type_text(&format!("{rest} "))?;
        std::thread::sleep(Duration::from_millis(300));
        terminal.wait(Duration::ZERO, |_| true)?;
        terminal.keys("\r")?;
        let end = Instant::now() + ARRIVE_LIMIT;
        while Instant::now() < end {
            if arrived() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        Err("Claude Code did not take the words.".to_string())
    })();
    if sent.is_err() {
        // The typed words must not stay in the message box of the run: the next message would hold
        // them too. A backspace answers no prompt.
        for _ in 0..(first.chars().count() + rest.chars().count() + 1).div_ceil(PIECE) {
            let _ = terminal.keys(&"\x7f".repeat(PIECE));
            std::thread::sleep(PIECE_PAUSE);
        }
        if arrived() {
            return Ok(mark);
        }
    }
    sent.map(|()| mark)
}

/// What became of the message with `mark` in the run `job`: it waits, the run took it, or the run
/// ended without it.
pub fn state(core: &Core, job: String, mark: String) -> Result<MessageState, String> {
    check_session_id(&job)?;
    if mark.len() != MARK_LENGTH || !mark.bytes().all(|byte| MARK_LETTERS.contains(&byte)) {
        return Err(format!("invalid mark: {mark}"));
    }
    let list = sessions()?;
    let entry = entry_of(&list, &job);
    let mut rests = true;
    if let Some(path) = transcript_of(core, entry)? {
        let meta = std::fs::metadata(&path).map_err(err)?;
        let from = meta.len().saturating_sub(TAIL_BYTES);
        let mut found = state_in(&transcript_text(&path, from)?, &mark);
        if found.is_none() && from > 0 {
            found = state_in(&transcript_text(&path, 0)?, &mark);
        }
        if let Some(found) = found.filter(|found| found.state == "taken") {
            return Ok(found);
        }
        rests = meta.modified().ok().and_then(|time| SystemTime::now().duration_since(time).ok()).is_none_or(|age| age >= REST);
    }
    let in_flight = work_in_flight(core, &job)?;
    let lost = rests && !entry.is_some_and(|entry| runs(entry, in_flight));
    Ok(MessageState { state: if lost { "lost" } else { "waiting" }, taken_at: None })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const MARK: &str = "abcdefghkm";

    fn line(value: Value) -> String {
        format!("{value}\n")
    }

    #[test]
    fn the_first_line_of_a_message_answers_no_prompt() {
        for _ in 0..50 {
            let mark = new_mark().unwrap();
            assert_eq!(mark.len(), MARK_LENGTH);
            let first = first_line(&mark);
            assert!(!first.chars().any(|c| c.is_ascii_digit() || c.is_control() || "yYnN".contains(c)), "{first}");
        }
        assert_ne!(new_mark().unwrap(), new_mark().unwrap());
    }

    #[test]
    fn a_message_keeps_its_lines_and_loses_control_characters() {
        assert_eq!(typed_words("  one\r\ntwo\tthree\r\n\r\n/stop \u{1b}[Aäöü 🙂\x03\n"), "one\ntwo three\n\n/stop [Aäöü 🙂");
        assert_eq!(typed_words(" \n\t "), "");
    }

    #[test]
    fn a_message_waits_until_the_run_takes_it() {
        let words = format!("{}\nStop that test.", first_line(MARK));
        let enqueue = line(json!({"type": "queue-operation", "operation": "enqueue", "timestamp": "2026-12-26T10:00:00.000Z", "content": words}));
        let remove = line(json!({"type": "queue-operation", "operation": "remove", "timestamp": "2026-12-26T10:00:08.000Z", "content": words, "reason": "absorbed_mid_turn"}));
        let attachment = line(json!({"type": "attachment", "timestamp": "2026-12-26T10:00:00.000Z", "attachment": {"type": "queued_command", "prompt": words}}));
        let taken = |at: &str| Some(MessageState { state: "taken", taken_at: Some(at.to_string()) });
        assert_eq!(state_in("", MARK), None);
        assert_eq!(state_in(&enqueue, MARK), Some(MessageState { state: "waiting", taken_at: None }));
        // The time of `remove` is the time of the read; the attachment has the time of the send.
        assert_eq!(state_in(&format!("{enqueue}{remove}{attachment}"), MARK), taken("2026-12-26T10:00:08.000Z"));
        assert_eq!(state_in(&format!("{enqueue}{attachment}"), MARK), taken("2026-12-26T10:00:00.000Z"));
        // A session whose turn ended has only the user line, as a text or as a list.
        let user = line(json!({"type": "user", "timestamp": "2026-12-26T10:01:00.000Z", "message": {"content": words}}));
        assert_eq!(state_in(&user, MARK), taken("2026-12-26T10:01:00.000Z"));
        let list = line(json!({"type": "user", "timestamp": "2026-12-26T10:01:00.000Z", "message": {"content": [{"type": "text", "text": words}]}}));
        assert_eq!(state_in(&list, MARK), taken("2026-12-26T10:01:00.000Z"));
    }

    #[test]
    fn a_quote_of_the_mark_is_no_message() {
        let words = first_line(MARK);
        let quotes = [
            json!({"type": "user", "message": {"content": [{"type": "tool_result", "content": words}]}}),
            json!({"type": "user", "isMeta": true, "message": {"content": words}}),
            json!({"type": "assistant", "message": {"content": [{"type": "text", "text": words}]}}),
            json!({"type": "queue-operation", "operation": "remove", "reason": "other", "content": words}),
            json!({"type": "attachment", "attachment": {"type": "other", "prompt": words}}),
        ];
        for quote in quotes {
            assert_eq!(state_in(&line(quote.clone()), MARK), None, "{quote}");
        }
    }

    #[test]
    fn words_go_only_into_a_run_that_works() {
        let list = [
            json!({"id": "a1", "kind": "background", "state": "working", "status": "busy", "pid": 1}),
            json!({"id": "a2", "kind": "background", "state": "blocked", "status": "idle", "pid": 1}),
            json!({"id": "a3", "kind": "background", "state": "blocked", "status": "waiting", "pid": 1}),
            json!({"id": "a4", "kind": "background", "state": "done", "status": "idle", "pid": 1}),
            json!({"id": "a5", "kind": "background", "state": "working"}),
            json!({"id": "a6", "kind": "interactive", "state": "working", "pid": 1}),
            json!({"id": "a8", "kind": "background", "state": "done", "status": "busy"}),
            json!({"id": "a9", "kind": "background", "state": "done", "status": "waiting", "pid": 1}),
        ];
        let reason = |job: &str| refusal(entry_of(&list, job), false);
        assert_eq!((reason("a1"), reason("a2")), (None, None));
        assert_eq!(reason("a3"), Some(AT_PROMPT));
        for job in ["a4", "a5", "a6", "a7"] {
            assert_eq!(reason(job), Some(ENDED), "{job}");
        }
        // Claude Code marked the run done, but its background command still runs.
        let waits = |job: &str| refusal(entry_of(&list, job), true);
        assert_eq!(waits("a4"), None);
        for job in ["a5", "a6", "a7", "a8", "a9"] {
            assert_eq!(waits(job), Some(ENDED), "{job}");
        }
    }

    #[test]
    fn the_screen_tells_the_message_box_from_a_prompt() {
        let rule = "─".repeat(60);
        let first = first_line(MARK);
        let empty = format!("{rule}\r\n{BOX}\r\n{rule}");
        let full = format!("{rule}\r\n{BOX}\x1b[m{first}\x1b[K\r\n{rule}");
        let prompt = format!("\x1b[H{rule}\r\n Bash command\r\n\r\n   echo hello\r\n\r\n Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No\r\n\r\n Esc to cancel");
        assert!(!at_prompt(&empty) && !box_has(&empty, MARK));
        assert!(!at_prompt(&full) && box_has(&full, MARK));
        assert!(at_prompt(&prompt) && !box_has(&prompt, MARK));
        // The prompt opened over the message box, and closed again.
        assert!(at_prompt(&format!("{full}{prompt}")));
        assert!(!at_prompt(&format!("{prompt}{full}")));
        // The mark in the chat text above an empty message box is not in the box.
        assert!(!box_has(&format!("{first}\r\n{empty}"), MARK));
    }
}
