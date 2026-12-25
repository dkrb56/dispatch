//! Sudo in a chat (ticket a-message-that-starts-with-sudo-frees-a): a message that the user types into a
//! terminal of the Dispatch window and that starts with `sudo` frees that chat from the Dispatch rules
//! for a plain chat until the chat ends. docs/worker-rules.md, section "Sudo in a chat".
//!
//! Two files below `.dispatch/run-settings/sudo/` (git, the watch and `dispatch/tasks` leave the folder
//! out): `<terminal id>.typed` is the mark of a typed line, with its time and not its words, and
//! `<session id>.on` is the switch of one chat. The window writes the mark (`sudo_typed`) before its Enter;
//! the prompt hook of Claude Code uses the mark once and sets the switch (`hook`). A text of Dispatch, of
//! another chat or of a timer has no mark. A worker is never free.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};

use crate::core::pipeline::{self, check_ticket, Project};
use crate::core::tickets::{self, TicketFields};

/// A message can wait while Claude works, so the mark of its line stays this long.
const MARK_MS: u64 = 60 * 60 * 1000;
/// The window sends the mark and the Enter as two calls: the hook looks this long for the mark.
pub const MARK_WAIT: Duration = Duration::from_secs(1);
const MARK_POLL: Duration = Duration::from_millis(25);

const NOTICE_ON: &str = "Dispatch: sudo is on for this chat until you close, clear or reopen it. Claude Code still asks before a risky command.";
const NOTICE_OFF: &str = "Dispatch: sudo is not on. Only a line that you type in a terminal of the Dispatch window counts, and sudo must be its first word. Type the line again.";

/// What a free chat may do: the text that the chat gets with the switch.
const RULES_OFF: &str = "The user typed sudo in this terminal. Until this chat ends, the Dispatch rules for a plain chat (the line on a plain chat in the section Background workers of CLAUDE.md) do not hold for it. \
Do what the user asks without a further word for each step. You can write a brief, and with the worker script .dispatch/worker.ps1 you can run: approve <ticket-id> <answers file> (the answers file of queue-approval; it starts the work run at once), merge <ticket-id>, ticket <ticket-id> <file>, plan, reply, stop and resume. You can push after a merge. \
The verb ticket changes the list of tickets. Its file holds one JSON object: {\"do\": \"edit\", \"title\", \"summary\", \"kind\", \"level\", \"fields\"} with only the keys that change, {\"do\": \"move\", \"column\": \"Backlog\", \"Scheduled\", \"Done\" or \"Canceled\", \"note\"}, or {\"do\": \"delete\"}. Never open .dispatch/tickets.jsonl with an edit tool: such a write can lose a line of Dispatch. A move into Scheduled lets Dispatch start the plan. \
The permission prompts and the auto mode of Claude Code still hold: do not go around them.";

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64)
}

/// A terminal id or a session id as a file name: letters, digits and `-` only.
fn plain_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 100 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn folder(project: &Project) -> PathBuf {
    project.reports.join("run-settings").join("sudo")
}

fn mark_file(project: &Project, pane: &str) -> PathBuf {
    folder(project).join(format!("{pane}.typed"))
}

fn switch_file(project: &Project, session: &str) -> PathBuf {
    folder(project).join(format!("{session}.on"))
}

/// Writes a file of the folder under another name first, then moves it: a reader never sees a half file.
fn put(project: &Project, path: &Path, text: &str) -> Result<(), String> {
    let show = |error: std::io::Error| format!("{}: {error}", path.display());
    fs::create_dir_all(folder(project)).map_err(show)?;
    // As the worker script does: git takes no file of the folder.
    let ignore = project.reports.join("run-settings").join(".gitignore");
    if !ignore.exists() {
        fs::write(&ignore, "*\n").map_err(show)?;
    }
    let new = path.with_extension("new");
    fs::write(&new, text).map_err(show)?;
    fs::rename(&new, path).map_err(show)
}

/// Whether the first word of a message is `sudo` (`sudoAfter` in `src/typing.ts` has the same rule).
fn starts_with_sudo(prompt: &str) -> bool {
    let prompt = prompt.trim_start();
    let Some(word) = prompt.get(..4) else { return false };
    word.eq_ignore_ascii_case("sudo") && prompt[4..].chars().next().is_none_or(|next| next.is_whitespace() || next == ',' || next == ':')
}

/// The call `sudo_typed` of a window: the user sent a line that starts with sudo in the terminal `pane`,
/// whose folder is `cwd`. A folder without the pipeline gets no file.
pub fn sudo_typed(cwd: String, id: String) -> Result<(), String> {
    if !plain_id(&id) {
        return Err(format!("invalid terminal id: {id}"));
    }
    let project = Project::find(&cwd)?;
    if !project.script().is_file() {
        return Ok(());
    }
    put(&project, &mark_file(&project, &id), &now_ms().to_string())
}

/// Uses the mark of a terminal: true when it is there and not too old. The mark is gone then.
fn take_mark(project: &Project, pane: &str, wait: Duration) -> bool {
    let path = mark_file(project, pane);
    let until = Instant::now() + wait;
    loop {
        if let Ok(text) = fs::read_to_string(&path) {
            // The one that removes the file uses the mark: two hooks at the same time free one chat.
            let mine = fs::remove_file(&path).is_ok();
            let now = now_ms();
            return mine && text.trim().parse::<u64>().is_ok_and(|at| at <= now && now - at <= MARK_MS);
        }
        if Instant::now() >= until {
            return false;
        }
        std::thread::sleep(MARK_POLL);
    }
}

/// The answer of `dispatch-host --sudo-hook` to a hook of Claude Code: `input` is the JSON of the hook,
/// `pane` the terminal (`DISPATCH_PANE`), `folder` the project of the chat (`CLAUDE_PROJECT_DIR`), `worker`
/// says that a worker runs (`DISPATCH_WORKER`). None: the hook prints nothing.
/// `UserPromptSubmit` sets the switch for a typed sudo; `SessionStart` removes it for a resume and says
/// again after a compaction that it is on.
pub fn hook(input: &str, pane: Option<&str>, folder: Option<&str>, worker: bool, wait: Duration) -> Option<String> {
    if worker {
        return None;
    }
    let input: Value = serde_json::from_str(input.trim_start_matches('\u{feff}')).ok()?;
    let text = |key: &str| input.get(key).and_then(Value::as_str).unwrap_or_default();
    let (event, session) = (text("hook_event_name"), text("session_id"));
    if !plain_id(session) {
        return None;
    }
    let pane = pane.filter(|pane| plain_id(pane));
    let find = || Project::find(folder.unwrap_or_else(|| text("cwd"))).ok();
    let context = |event: &str| json!({ "hookEventName": event, "additionalContext": RULES_OFF });
    match event {
        "UserPromptSubmit" if starts_with_sudo(text("prompt")) => {
            let project = find()?;
            let on = switch_file(&project, session);
            if on.is_file() {
                // A free chat: the mark of this line must not wait for a later message.
                if let Some(pane) = pane {
                    take_mark(&project, pane, Duration::ZERO);
                }
                return None;
            }
            let typed = pane.is_some_and(|pane| take_mark(&project, pane, wait));
            if !typed || put(&project, &on, &format!("{}\n", now_ms())).is_err() {
                return Some(json!({ "systemMessage": NOTICE_OFF }).to_string());
            }
            Some(json!({ "systemMessage": NOTICE_ON, "hookSpecificOutput": context(event) }).to_string())
        }
        "SessionStart" => {
            let project = find()?;
            let on = switch_file(&project, session);
            match text("source") {
                "resume" => {
                    let _ = fs::remove_file(&on);
                    // A line from before the start of this chat is no message to it.
                    if let Some(pane) = pane {
                        let _ = fs::remove_file(mark_file(&project, pane));
                    }
                    None
                }
                "compact" if on.is_file() => Some(json!({ "hookSpecificOutput": context(event) }).to_string()),
                _ => None,
            }
        }
        _ => None,
    }
}

/// The program of the hooks: `dispatch-host` beside this program, else the installed one (the places of
/// `Host-Program` of the worker script). None: this computer has none.
fn hook_program() -> Option<PathBuf> {
    // A test program has no dispatch-host beside it, and its result must not depend on an installed one.
    if cfg!(test) {
        return std::env::current_exe().ok();
    }
    let installed = std::env::var_os("LOCALAPPDATA").map(|dir| Path::new(&dir).join("Dispatch").join("dispatch-host.exe"));
    crate::core::hostrun::host_program()
        .ok()
        .into_iter()
        .chain(installed)
        .chain([PathBuf::from("/Applications/Dispatch.app/Contents/MacOS/dispatch-host")])
        .find(|path| path.is_file())
}

const HOOK_FLAG: &str = "--sudo-hook";
/// The hooks of a project: the event and its matcher. `UserPromptSubmit` takes no matcher.
const HOOKS: [(&str, Option<&str>); 2] = [("UserPromptSubmit", None), ("SessionStart", Some("resume|compact"))];

/// Whether an entry of `hooks.<event>` holds the hook of Dispatch.
fn is_ours(entry: &Value) -> bool {
    let hooks = entry.get("hooks").and_then(Value::as_array);
    hooks.is_some_and(|hooks| hooks.iter().any(|hook| hook.get("args").is_some_and(|args| *args == json!([HOOK_FLAG]))))
}

/// Whether an entry is the one that Apply writes, with a program that exists: another build of Dispatch
/// does not open the step again.
fn is_current(entry: &Value, matcher: Option<&str>) -> bool {
    let program = entry.pointer("/hooks/0/command").and_then(Value::as_str).unwrap_or_default();
    is_ours(entry) && entry.get("matcher").and_then(Value::as_str) == matcher && Path::new(program).is_file()
}

/// The lines of the step "Allow rules" on the hooks that the local settings lack. Empty: nothing to do.
pub(crate) fn missing_hooks(settings: &Map<String, Value>) -> Vec<String> {
    let Some(program) = hook_program() else { return Vec::new() };
    let entries = |event: &str| settings.get("hooks").and_then(|hooks| hooks.get(event)).and_then(Value::as_array);
    HOOKS
        .iter()
        .filter(|(event, matcher)| {
            let ours: Vec<&Value> = entries(event).into_iter().flatten().filter(|entry| is_ours(entry)).collect();
            !matches!(ours[..], [one] if is_current(one, *matcher))
        })
        .map(|(event, _)| hook_line(event, &program))
        .collect()
}

/// The lines of the two hooks for the step that is done.
pub(crate) fn hook_lines() -> Vec<String> {
    match hook_program() {
        Some(program) => HOOKS.iter().map(|(event, _)| hook_line(event, &program)).collect(),
        None => vec!["no sudo in a chat: the program dispatch-host of Dispatch was not found on this computer".to_string()],
    }
}

fn hook_line(event: &str, program: &Path) -> String {
    format!("hook {event}: {} {HOOK_FLAG}", program.display())
}

/// Puts the two hooks after the hooks of the user, in place of an older entry of Dispatch.
pub(crate) fn add_hooks(settings: &mut Map<String, Value>, path: &Path) -> Result<(), String> {
    let Some(program) = hook_program() else { return Ok(()) };
    if missing_hooks(settings).is_empty() {
        return Ok(());
    }
    let hooks = settings.entry("hooks").or_insert_with(|| json!({}));
    let hooks = hooks.as_object_mut().ok_or_else(|| format!("\"hooks\" in {} is not an object", path.display()))?;
    for (event, matcher) in HOOKS {
        let list = hooks.entry(event).or_insert_with(|| json!([]));
        let list = list.as_array_mut().ok_or_else(|| format!("\"hooks.{event}\" in {} is not a list", path.display()))?;
        list.retain(|entry| !is_ours(entry));
        // The exec form (args) starts the program without a shell, so its path needs no quotes.
        let mut entry = json!({ "hooks": [{ "type": "command", "command": program.to_string_lossy(), "args": [HOOK_FLAG], "timeout": 10 }] });
        if let Some(matcher) = matcher {
            entry["matcher"] = json!(matcher);
        }
        list.push(entry);
    }
    Ok(())
}

/// A chat that the user freed with sudo: the only way to `approve`, `merge` and `ticket`. `of` is its
/// only maker, so none of them runs without the look at the switch.
#[derive(Debug)]
pub struct Free {
    cwd: String,
}

impl Free {
    /// `session` is the session id of the caller (`CLAUDE_CODE_SESSION_ID`).
    pub fn of(cwd: String, session: Option<&str>, worker: bool) -> Result<Free, String> {
        if worker {
            return Err("a worker approves, merges and changes no ticket, also with sudo".to_string());
        }
        let project = Project::find(&cwd)?;
        if session.is_some_and(|session| plain_id(session) && switch_file(&project, session).is_file()) {
            return Ok(Free { cwd });
        }
        Err("only a chat in which the user typed a message that starts with sudo can do this".to_string())
    }

    /// Approves a plan and starts its work run at once, as the Approve click does.
    pub fn approve(&self, id: String, answers: &str) -> Result<String, String> {
        pipeline::chat_approve_now(self.cwd.clone(), id, answers)
    }

    /// Merges the branch of a task, as the Merge button does.
    pub fn merge(&self, id: String) -> Result<String, String> {
        pipeline::task_merge(self.cwd.clone(), id)
    }

    /// Changes, moves or deletes a ticket through the calls of the board, which hold the lock of the
    /// file and refuse a ticket whose task runs. `change` is one JSON object with the key `do`.
    pub fn ticket(&self, id: String, change: &str) -> Result<String, String> {
        check_ticket(&id)?;
        let change: Value = serde_json::from_str(change).map_err(|error| format!("the change is not correct JSON: {error}"))?;
        let Value::Object(change) = change else { return Err("the change is not a JSON object".to_string()) };
        let project = Project::find(&self.cwd)?;
        let before = tickets::find(&tickets::read(&project), &id)?;
        match change.get("do").and_then(Value::as_str) {
            Some("edit") => {
                only_keys(&change, "a key of edit", &["do", "title", "summary", "kind", "level", "fields"])?;
                let fields = change.get("fields").map(|fields| with_fields(&before.fields, fields)).transpose()?;
                let after = tickets::ticket_edit(self.cwd.clone(), id.clone(), text_of(&change, "title")?, text_of(&change, "summary")?, text_of(&change, "kind")?, text_of(&change, "level")?, fields)?;
                let changed = [
                    ("title", before.title != after.title),
                    ("summary", before.summary != after.summary),
                    ("kind", before.kind != after.kind),
                    ("level", before.level != after.level),
                    ("fields", before.fields != after.fields),
                ];
                let changed: Vec<&str> = changed.iter().filter(|(_, changed)| *changed).map(|(name, _)| *name).collect();
                Ok(if changed.is_empty() { format!("ticket {id}: nothing changed") } else { format!("ticket {id}: changed {}", changed.join(", ")) })
            }
            Some("move") => {
                only_keys(&change, "a key of move", &["do", "column", "note"])?;
                let name = text_of(&change, "column")?.ok_or("move needs the key column")?;
                let column = COLUMNS
                    .iter()
                    .find(|(shown, status)| shown.eq_ignore_ascii_case(name.trim()) || status.eq_ignore_ascii_case(name.trim()))
                    .ok_or_else(|| format!("no column {name}; a ticket moves into: {}", COLUMNS.map(|(shown, _)| shown).join(", ")))?;
                tickets::ticket_move(self.cwd.clone(), id.clone(), column.1.to_string(), Vec::new(), text_of(&change, "note")?)?;
                Ok(if before.status == column.1 { format!("ticket {id}: it is in {}", column.0) } else { format!("ticket {id}: moved to {}", column.0) })
            }
            Some("delete") => {
                only_keys(&change, "a key of delete", &["do"])?;
                let left = tickets::ticket_delete(self.cwd.clone(), id.clone())?;
                debug_assert!(left.iter().all(|ticket| ticket.id != id));
                Ok(format!("ticket {id}: deleted"))
            }
            _ => Err("the key do needs one of: edit, move, delete".to_string()),
        }
    }
}

/// The columns that take a ticket: the name on the board and the status in the file.
const COLUMNS: [(&str, &str); 4] = [("Backlog", tickets::BACKLOG), ("Scheduled", tickets::NEW), ("Done", tickets::DONE), ("Canceled", tickets::CANCELED)];

fn only_keys(object: &Map<String, Value>, what: &str, known: &[&str]) -> Result<(), String> {
    match object.keys().find(|key| !known.contains(&key.as_str())) {
        Some(key) => Err(format!("{key} is not {what}; permitted: {}", known.join(", "))),
        None => Ok(()),
    }
}

fn text_of(object: &Map<String, Value>, key: &str) -> Result<Option<String>, String> {
    match object.get(key) {
        None => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(format!("the value of {key} is not a text")),
    }
}

/// The fields of a ticket with the given ones over them: `ticket_edit` replaces all fields, and a chat
/// that names one must not empty the others.
fn with_fields(now: &TicketFields, given: &Value) -> Result<TicketFields, String> {
    let Value::Object(given) = given else { return Err("the value of fields is not an object".to_string()) };
    let mut all = serde_json::to_value(now).map_err(|error| error.to_string())?;
    let known: Vec<String> = all.as_object().into_iter().flat_map(|all| all.keys().cloned()).collect();
    only_keys(given, "a key of fields", &known.iter().map(String::as_str).collect::<Vec<_>>())?;
    for (key, value) in given {
        all[key.as_str()] = value.clone();
    }
    serde_json::from_value(all).map_err(|error| format!("a value of fields is not correct: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CHAT: &str = "11111111-aaaa-4bbb-8ccc-000000000001";
    const PANE: &str = "pane-1";

    /// A scratch project in the temp folder with a worker script, and its folder.
    fn scratch(name: &str) -> (Project, String) {
        let base = std::env::temp_dir().join(format!("dispatch-sudo-{name}-{}", SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        let root = base.join("proj");
        fs::create_dir_all(root.join(".dispatch")).unwrap();
        let project = Project::scratch(root.clone(), root.join(".dispatch"));
        fs::write(project.script(), "").unwrap();
        (project, root.to_string_lossy().into_owned())
    }

    fn clean(cwd: &str) {
        let _ = fs::remove_dir_all(Path::new(cwd).parent().unwrap());
    }

    fn prompt(cwd: &str, session: &str, text: &str) -> String {
        json!({ "hook_event_name": "UserPromptSubmit", "session_id": session, "cwd": cwd, "prompt": text }).to_string()
    }

    fn start(cwd: &str, session: &str, source: &str) -> String {
        json!({ "hook_event_name": "SessionStart", "session_id": session, "cwd": cwd, "source": source }).to_string()
    }

    /// One prompt through the hook without a wait for the mark.
    fn send(cwd: &str, session: &str, text: &str) -> Option<Value> {
        hook(&prompt(cwd, session, text), Some(PANE), None, false, Duration::ZERO).map(|text| serde_json::from_str(&text).unwrap())
    }

    fn free(cwd: &str, session: &str) -> bool {
        Free::of(cwd.to_string(), Some(session), false).is_ok()
    }

    #[test]
    fn the_first_word_decides() {
        for text in ["sudo", "sudo approve it", "  Sudo\nmerge", "sudo: merge", "sudo, merge"] {
            assert!(starts_with_sudo(text), "{text:?}");
        }
        for text in ["", "sud", "sudoku", "sudo-like", "please sudo", "südö x", "sudo.conf is wrong"] {
            assert!(!starts_with_sudo(text), "{text:?}");
        }
    }

    #[test]
    fn a_typed_sudo_frees_one_chat_and_uses_its_mark() {
        let (project, cwd) = scratch("typed");
        assert!(!free(&cwd, CHAT));
        sudo_typed(cwd.clone(), PANE.into()).unwrap();
        // Another prompt gives no output and uses no mark.
        assert_eq!(send(&cwd, CHAT, "sudoku please"), None);
        assert!(!free(&cwd, CHAT));
        let said = send(&cwd, CHAT, "sudo merge t-1").unwrap();
        assert!(said["systemMessage"].as_str().unwrap().contains("sudo is on"), "{said}");
        assert_eq!(said["hookSpecificOutput"]["hookEventName"], "UserPromptSubmit");
        assert!(said["hookSpecificOutput"]["additionalContext"].as_str().unwrap().contains("ticket <ticket-id> <file>"));
        assert!(free(&cwd, CHAT));
        assert!(!mark_file(&project, PANE).exists());
        // Another chat is not free, and the used mark frees none.
        let other = "11111111-aaaa-4bbb-8ccc-000000000002";
        assert!(send(&cwd, other, "sudo merge t-1").unwrap()["systemMessage"].as_str().unwrap().contains("sudo is not on"));
        assert!(!free(&cwd, other) && Free::of(cwd.clone(), None, false).is_err());
        // A second typed sudo in the free chat leaves no mark for a later message.
        sudo_typed(cwd.clone(), PANE.into()).unwrap();
        assert_eq!(send(&cwd, CHAT, "sudo again"), None);
        assert!(!mark_file(&project, PANE).exists() && free(&cwd, CHAT));
        assert_eq!(fs::read_to_string(project.reports.join("run-settings/.gitignore")).unwrap(), "*\n");
        clean(&cwd);
    }

    #[test]
    fn a_sudo_prompt_without_a_typed_line_frees_nothing() {
        let (project, cwd) = scratch("no-mark");
        // A text of Dispatch, of another chat or of a timer: no mark.
        assert!(send(&cwd, CHAT, "sudo merge t-1").unwrap().get("hookSpecificOutput").is_none());
        // The mark of another terminal, and a chat outside a terminal of Dispatch.
        sudo_typed(cwd.clone(), "pane-2".into()).unwrap();
        send(&cwd, CHAT, "sudo merge t-1");
        hook(&prompt(&cwd, CHAT, "sudo merge t-1"), None, None, false, Duration::ZERO);
        // A mark that is too old, and one from the future.
        for at in [now_ms() - MARK_MS - 1_000, now_ms() + 60_000] {
            put(&project, &mark_file(&project, PANE), &at.to_string()).unwrap();
            send(&cwd, CHAT, "sudo merge t-1");
        }
        // Ids that are no file names.
        assert!(sudo_typed(cwd.clone(), "../x".into()).is_err());
        assert_eq!(send(&cwd, "../x", "sudo merge t-1"), None);
        assert!(!free(&cwd, CHAT) && !free(&cwd, "../x"));
        // A folder without the pipeline gets no file.
        fs::remove_file(project.script()).unwrap();
        fs::remove_dir_all(project.reports.join("run-settings")).unwrap();
        sudo_typed(cwd.clone(), PANE.into()).unwrap();
        assert!(!project.reports.join("run-settings").exists());
        clean(&cwd);
    }

    #[test]
    fn the_hook_waits_for_a_mark_that_comes_after_the_enter() {
        let (_, cwd) = scratch("late-mark");
        let late = cwd.clone();
        let window = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            sudo_typed(late, PANE.into()).unwrap();
        });
        // A long wait: the test must not fail on a busy computer.
        hook(&prompt(&cwd, CHAT, "sudo go"), Some(PANE), None, false, Duration::from_secs(30)).unwrap();
        window.join().unwrap();
        assert!(free(&cwd, CHAT));
        clean(&cwd);
    }

    #[test]
    fn a_worker_is_never_free_also_with_sudo_in_its_prompt() {
        let (project, cwd) = scratch("worker");
        sudo_typed(cwd.clone(), PANE.into()).unwrap();
        assert_eq!(hook(&prompt(&cwd, CHAT, "sudo merge t-1"), Some(PANE), None, true, Duration::ZERO), None);
        assert!(!switch_file(&project, CHAT).exists() && mark_file(&project, PANE).exists());
        send(&cwd, CHAT, "sudo merge t-1");
        sudo_typed(cwd.clone(), PANE.into()).unwrap();
        assert!(free(&cwd, CHAT));
        assert!(Free::of(cwd.clone(), Some(CHAT), true).unwrap_err().contains("a worker"));
        clean(&cwd);
    }

    #[test]
    fn a_resume_ends_sudo_and_a_compaction_keeps_it() {
        let (project, cwd) = scratch("ends");
        let said = |source: &str| hook(&start(&cwd, CHAT, source), Some(PANE), None, false, Duration::ZERO);
        assert_eq!(said("compact"), None, "a chat without sudo");
        sudo_typed(cwd.clone(), PANE.into()).unwrap();
        send(&cwd, CHAT, "sudo go");
        let text = said("compact").unwrap();
        assert!(text.contains("SessionStart") && text.contains("The user typed sudo") && free(&cwd, CHAT), "{text}");
        sudo_typed(cwd.clone(), PANE.into()).unwrap();
        assert_eq!(said("resume"), None);
        assert!(!free(&cwd, CHAT) && !mark_file(&project, PANE).exists());
        clean(&cwd);
    }

    #[test]
    fn the_project_folder_of_the_chat_wins_over_its_current_folder() {
        let (project, cwd) = scratch("folder");
        let sub = project.root.join("src");
        fs::create_dir_all(&sub).unwrap();
        sudo_typed(cwd.clone(), PANE.into()).unwrap();
        hook(&prompt(&sub.to_string_lossy(), CHAT, "sudo go"), Some(PANE), Some(&cwd), false, Duration::ZERO).unwrap();
        assert!(free(&cwd, CHAT));
        clean(&cwd);
    }

    #[test]
    fn the_hooks_come_after_those_of_the_user_and_an_old_entry_goes() {
        let user = json!({ "hooks": [{ "type": "command", "command": "mine.exe" }] });
        let old = json!({ "hooks": [{ "type": "command", "command": "C:/gone/dispatch-host.exe", "args": [HOOK_FLAG] }] });
        let mut settings = json!({ "model": "opus", "hooks": { "UserPromptSubmit": [user, old], "Stop": [user] } }).as_object().unwrap().clone();
        assert_eq!(missing_hooks(&settings).len(), 2, "the program of the old entry is gone");
        add_hooks(&mut settings, Path::new("s.json")).unwrap();
        assert!(missing_hooks(&settings).is_empty());
        let hooks = &settings["hooks"];
        let prompts = hooks["UserPromptSubmit"].as_array().unwrap();
        assert_eq!((prompts.len(), &prompts[0]), (2, &user));
        assert!(prompts[1].get("matcher").is_none() && prompts[1]["hooks"][0]["args"] == json!([HOOK_FLAG]));
        assert_eq!(hooks["SessionStart"][0]["matcher"], "resume|compact");
        assert_eq!((&hooks["Stop"], &settings["model"]), (&json!([user]), &json!("opus")));
        let once = settings.clone();
        add_hooks(&mut settings, Path::new("s.json")).unwrap();
        assert_eq!(settings, once);
        // Settings of another form stay as they are.
        let mut wrong = json!({ "hooks": [] }).as_object().unwrap().clone();
        assert!(add_hooks(&mut wrong, Path::new("s.json")).unwrap_err().contains("not an object"));
    }

    /// A project with three tickets, and its freed chat.
    fn with_tickets(name: &str) -> (Project, String, Free) {
        let (project, cwd) = scratch(name);
        let line = |id: &str, status: &str| json!({ "op": "open", "id": id, "ts": "2026-12-01T10:00:00Z", "title": format!("Title {id}"), "summary": "Goal äö", "type": "feature", "level": "medium", "status": status, "fields": { "why": "old why", "keep": "old keep" } }).to_string();
        fs::write(project.tickets_file(), format!("{}\n{}\n{}\n", line("t-1", "backlog"), line("t-2", "backlog"), line("t-3", "backlog"))).unwrap();
        fs::create_dir_all(folder(&project)).unwrap();
        fs::write(switch_file(&project, CHAT), "").unwrap();
        let chat = Free::of(cwd.clone(), Some(CHAT), false).unwrap();
        (project, cwd, chat)
    }

    #[test]
    fn a_free_chat_edits_moves_and_deletes_a_ticket_and_keeps_each_other_line() {
        let (project, cwd, chat) = with_tickets("tickets");
        let list = || fs::read_to_string(project.tickets_file()).unwrap();
        let get = |id: &str| tickets::find(&tickets::read(&project), id);
        let first = list();
        assert_eq!(get("t-1").unwrap().fields.why, "old why", "the setup of the test");

        let said = chat.ticket("t-1".into(), r#"{"do": "edit", "title": "Neuer Titel ü", "fields": {"why": "new why"}}"#).unwrap();
        assert_eq!(said, "ticket t-1: changed title, fields");
        let ticket = get("t-1").unwrap();
        assert_eq!((ticket.title.as_str(), ticket.summary.as_str()), ("Neuer Titel ü", "Goal äö"));
        assert_eq!((ticket.fields.why.as_str(), ticket.fields.keep.as_str()), ("new why", "old keep"), "a field that the change does not name stays");
        assert_eq!(chat.ticket("t-1".into(), r#"{"do": "edit", "title": "Neuer Titel ü"}"#).unwrap(), "ticket t-1: nothing changed");

        assert_eq!(chat.ticket("t-2".into(), r#"{"do": "move", "column": "Scheduled"}"#).unwrap(), "ticket t-2: moved to Scheduled");
        assert_eq!(get("t-2").unwrap().status, tickets::NEW);
        assert_eq!(chat.ticket("t-2".into(), r#"{"do": "move", "column": "Canceled", "note": "a duplicate"}"#).unwrap(), "ticket t-2: moved to Canceled");
        assert_eq!(get("t-2").unwrap().note, "a duplicate");
        assert_eq!(chat.ticket("t-3".into(), r#"{"do": "delete"}"#).unwrap(), "ticket t-3: deleted");
        assert!(get("t-3").is_err());
        assert!(list().starts_with(&first), "each line of before stays byte for byte");

        let before = list();
        for (change, why) in [
            (r#"{"do": "rename"}"#, "edit, move, delete"),
            (r#"{"title": "x"}"#, "edit, move, delete"),
            (r#"{"do": "edit", "status": "done"}"#, "status is not a key of edit; permitted: do, title, summary, kind, level, fields"),
            (r#"{"do": "edit", "fields": {"reason": "x"}}"#, "reason is not a key of fields"),
            (r#"{"do": "edit", "title": 4}"#, "title is not a text"),
            (r#"{"do": "move"}"#, "needs the key column"),
            (r#"{"do": "move", "column": "Working"}"#, "Backlog, Scheduled, Done, Canceled"),
            (r#"{"do": "delete", "note": "x"}"#, "note is not a key of delete"),
            ("[]", "not a JSON object"),
            ("{", "not correct JSON"),
        ] {
            let refused = chat.ticket("t-1".into(), change).unwrap_err();
            assert!(refused.contains(why), "{change}: {refused}");
        }
        assert!(chat.ticket("t-9".into(), r#"{"do": "delete"}"#).unwrap_err().contains("no ticket t-9"));
        assert!(chat.ticket("--project".into(), r#"{"do": "delete"}"#).unwrap_err().contains("invalid ticket id"));
        assert_eq!(list(), before, "a refusal writes nothing");
        clean(&cwd);
    }

    #[test]
    fn a_ticket_whose_task_runs_is_refused_with_the_reason_of_the_board() {
        let (project, cwd, chat) = with_tickets("runs");
        chat.ticket("t-1".into(), r#"{"do": "move", "column": "Scheduled"}"#).unwrap();
        fs::write(project.reports.join("t-1.state"), "planning\n").unwrap();
        let refused = chat.ticket("t-1".into(), r#"{"do": "edit", "title": "x"}"#).unwrap_err();
        assert_eq!(refused, tickets::ticket_edit(cwd.clone(), "t-1".into(), Some("x".into()), None, None, None, None).unwrap_err());
        assert!(refused.contains("started; it can not change"), "{refused}");
        // In progress, as Dispatch writes it at the start of the task.
        let mut text = fs::read_to_string(project.tickets_file()).unwrap();
        text.push_str(&format!("{}\n", json!({ "op": "status", "ref": "t-1", "ts": "2026-12-01T11:00:00Z", "status": "in_progress", "task": "t-1" })));
        fs::write(project.tickets_file(), text).unwrap();
        let refused = chat.ticket("t-1".into(), r#"{"do": "delete"}"#).unwrap_err();
        assert_eq!(refused, "the ticket t-1 runs now; it can be deleted when its task ends");
        assert!(chat.ticket("t-1".into(), r#"{"do": "edit", "title": "x"}"#).unwrap_err().contains("not in Backlog or New"));
        clean(&cwd);
    }

    #[test]
    fn changes_of_two_threads_at_the_same_time_lose_no_line() {
        let (project, cwd, _) = with_tickets("threads");
        const EACH: usize = 40;
        std::thread::scope(|scope| {
            for id in ["t-1", "t-2"] {
                let cwd = cwd.clone();
                scope.spawn(move || {
                    let chat = Free::of(cwd, Some(CHAT), false).unwrap();
                    for n in 0..EACH {
                        chat.ticket(id.into(), &json!({ "do": "edit", "title": format!("{id} {n}") }).to_string()).unwrap();
                    }
                });
            }
        });
        let text = fs::read_to_string(project.tickets_file()).unwrap();
        assert_eq!(text.lines().count(), 3 + 2 * EACH);
        assert!(text.lines().all(|line| serde_json::from_str::<Value>(line).is_ok()), "no line is joined or cut");
        for id in ["t-1", "t-2"] {
            assert_eq!(tickets::find(&tickets::read(&project), id).unwrap().title, format!("{id} {}", EACH - 1));
        }
        clean(&cwd);
    }
}
