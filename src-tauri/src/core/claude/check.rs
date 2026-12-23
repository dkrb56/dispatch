//! The compatibility check of Claude Code (ticket compatibility-test-for-a-new-claude-code): one
//! command runs the worker pipeline of Dispatch against the installed Claude Code on a small test
//! project and prints one line per step: `PASS`, `FAIL` with its reason, or `SKIP` after a failed
//! step. A flag or command that Claude Code no longer knows gives a FAIL line that names it and its
//! use from `FLAGS` or `COMMANDS`. The result goes into `claude-check.txt` of the data folder.
//!
//! The steps use the real worker script (the verbs plan, approve, reply, stop, resume and status) and
//! the real readers of the transcripts. The runs take Haiku with low effort (user decision 2), and the
//! cleanup stops and removes each session of the test folder (user decision 3). The runner of the
//! script and of `claude` is a parameter, so the tests use a made-up runner.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::{cli, files, flow, COMMANDS, FLAGS};
use crate::core::info::NoWindow;
use crate::core::pipeline::{self, Project, POWERSHELL, RULES};

/// The ticket of the test project.
const TICKET: &str = "compat-1";
/// The record of the last check in the data folder.
pub const RECORD: &str = "claude-check.txt";
/// The mark of a folder that the check made: only such a folder, or an empty one, is emptied.
const MARK: &str = ".claude-check";
/// The steps, in their order. Each step needs the step before it.
const STEPS: [&str; 8] = ["version", "test project", "plan run", "work run", "reply", "resume", "transcript read", "cleanup"];
/// The longest wait for one run (notes of the plan: 10 minutes, then the check stops the job).
const WAIT_LIMIT: Duration = Duration::from_secs(600);
/// The text of the reply step. No quote: the script changes quotes.
const REPLY: &str = "Compatibility check reply: add the line reply-ok at the end of your report, then end your turn.";
/// The sentence that the verb resume of the worker script sends.
const RESUME: &str = "The user stopped this run in Dispatch and now resumes it. Go on where you stopped.";

/// The brief of the test ticket: one small file, so the runs stay short.
const BRIEF: &str = "# compat-1: Compatibility check of Claude Code

## The user's words
Add a file hello.txt with the single line hello.

## Constraints
This is a test of Dispatch on a throw-away project. Keep the plan short: one file, no decisions, no parts. The work run commits hello.txt with the ticket id compat-1 in the message and writes its report.
";

/// The calls of the check to the outside: the worker script, `claude` and the clock.
pub(crate) trait Runner {
    /// Runs the worker script in the task folder `reports` with a verb and its arguments: its output,
    /// or an error text that holds what the script and claude printed.
    fn script(&self, reports: &Path, args: &[&str]) -> Result<String, String>;
    /// `claude --version`: the exit code and the output, or None when it did not start.
    fn version(&self) -> Option<(i32, String)>;
    /// `claude agents --json --all`: the JSON text, or the error.
    fn agents(&self) -> Result<String, String>;
    /// `claude stop <id>`, then `claude rm <id>`: the error of the removal.
    fn end(&self, id: &str) -> Result<(), String>;
    /// The folder of the transcripts.
    fn projects(&self) -> Option<PathBuf>;
    /// Waits between two looks at a run.
    fn pause(&self);
}

/// The real runner: the worker script through PowerShell, and `cli` for `claude`.
struct Real;

impl Runner for Real {
    fn script(&self, reports: &Path, args: &[&str]) -> Result<String, String> {
        // As `pipeline::run_script`, but the error keeps the standard output too: claude can print its
        // refusal (a folder that is not trusted) there, and the script writes claude's lines out.
        let output = Command::new(POWERSHELL)
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
            .arg(reports.join("worker.ps1"))
            .args(args)
            .env_remove("CLAUDECODE")
            .env_remove("DISPATCH_WORKER")
            .stdin(Stdio::null())
            .no_window()
            .output()
            .map_err(|error| format!("{POWERSHELL} did not start: {error}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if output.status.success() {
            Ok(stdout)
        } else {
            Err(format!("{stderr}\n{stdout}\nthe worker script ended with {}", output.status).trim().to_string())
        }
    }

    fn version(&self) -> Option<(i32, String)> {
        cli::run(None, cli::VERSION)
    }

    fn agents(&self) -> Result<String, String> {
        let output = cli::agents().map_err(|error| format!("claude agents did not start: {error}"))?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        } else {
            Err(format!("{}\n{}", String::from_utf8_lossy(&output.stderr).trim(), String::from_utf8_lossy(&output.stdout).trim()))
        }
    }

    fn end(&self, id: &str) -> Result<(), String> {
        // A finished session keeps its process and holds its folder: stop frees it; its failure on an
        // ended session does not count.
        let _ = cli::stop(id);
        let output = cli::remove(id).map_err(|error| format!("claude rm did not start: {error}"))?;
        if output.status.success() {
            Ok(())
        } else {
            Err(format!("claude rm {id}: {}{}", String::from_utf8_lossy(&output.stderr).trim(), String::from_utf8_lossy(&output.stdout).trim()))
        }
    }

    fn projects(&self) -> Option<PathBuf> {
        files::home_projects_dir()
    }

    fn pause(&self) {
        std::thread::sleep(Duration::from_secs(5));
    }
}

/// Runs the check with the installed Claude Code in `folder`, writes each line to `out` as it comes
/// and the record into `data_dir`. True when every step passed.
pub fn check_claude(folder: &Path, data_dir: &Path, out: &mut dyn FnMut(&str)) -> bool {
    // An absolute folder: the start folders of the worker list are compared with it.
    let folder = std::path::absolute(folder).unwrap_or_else(|_| folder.to_path_buf());
    run(&Real, &folder, data_dir, out)
}

/// The state of one check: the folder, the project after its step, the version and the job ids that
/// the check has seen.
struct Check<'a> {
    runner: &'a dyn Runner,
    folder: PathBuf,
    project: Option<Project>,
    version: String,
    seen: Vec<String>,
}

/// The check with a given runner. See `check_claude`.
pub(crate) fn run(runner: &dyn Runner, folder: &Path, data_dir: &Path, out: &mut dyn FnMut(&str)) -> bool {
    let mut check = Check { runner, folder: folder.to_path_buf(), project: None, version: String::new(), seen: Vec::new() };
    let mut lines = Vec::new();
    let mut failed: Option<&str> = None;
    let mut passed = 0;
    for step in STEPS {
        let line = match failed {
            // The cleanup also runs after a failed step: a run that failed or timed out may hold the folder.
            Some(first) if step != "cleanup" || check.project.is_none() => format!("SKIP {step}: needs {first}"),
            _ => match check.step(step) {
                Ok(detail) => {
                    passed += 1;
                    format!("PASS {step}: {detail}")
                }
                Err(reason) => {
                    failed = failed.or(Some(step));
                    format!("FAIL {step}: {reason}")
                }
            },
        };
        out(&line);
        lines.push(line);
    }
    let version = if check.version.is_empty() { "unknown".to_string() } else { check.version.clone() };
    let result = match failed {
        None => format!("RESULT PASS {passed}/{} — Claude Code {version}", STEPS.len()),
        Some(first) => format!("RESULT FAIL {passed}/{} passed, first failure: {first} — Claude Code {version}", STEPS.len()),
    };
    out(&result);
    lines.push(result);
    let record = record_text(&version, failed.is_none(), &crate::core::tickets::iso(now_millis()), &lines);
    if let Err(error) = fs::create_dir_all(data_dir).and_then(|_| fs::write(data_dir.join(RECORD), record)) {
        out(&format!("the record {} was not written: {error}", data_dir.join(RECORD).display()));
    }
    failed.is_none()
}

/// The text of the record: version, result and time, an empty line, then the step lines.
fn record_text(version: &str, passed: bool, at: &str, lines: &[String]) -> String {
    format!("version: {version}\nresult: {}\nat: {at}\n\n{}\n", if passed { "pass" } else { "fail" }, lines.join("\n"))
}

/// The last check as the bar shows it (ticket the-bar-offers-the-compatibility-test).
#[derive(serde::Serialize, Debug, PartialEq)]
pub struct LastCheck {
    /// The version of Claude Code that the check ran with (`unknown` when it did not start).
    pub version: String,
    /// `pass` or `fail`.
    pub result: String,
    pub at: String,
    /// The `RESULT` line of the record.
    pub summary: String,
}

/// One value of the record: no control characters, at most 200 characters.
fn plain(text: &str) -> String {
    text.chars().filter(|c| !c.is_control()).take(200).collect()
}

/// The last check from the text of a record, or `None` when it has no version, no result or no `RESULT` line.
fn read_record(text: &str) -> Option<LastCheck> {
    let text = text.replace("\r\n", "\n");
    let (head, body) = text.split_once("\n\n")?;
    let field = |name: &str| head.lines().find_map(|line| line.strip_prefix(name)?.strip_prefix(':')).map(|value| plain(value.trim()));
    let version = field("version").filter(|value| !value.is_empty())?;
    let result = field("result").filter(|value| value == "pass" || value == "fail")?;
    let at = field("at").unwrap_or_default();
    let summary = plain(body.lines().rev().map(str::trim).find(|line| line.starts_with("RESULT "))?);
    Some(LastCheck { version, result, at, summary })
}

/// The last check in the data folder, or `None` without a record or with a broken one.
pub fn last_check(data_dir: &Path) -> Option<LastCheck> {
    read_record(&fs::read_to_string(data_dir.join(RECORD)).ok()?)
}

/// The line that runs the check in a Commands terminal: PowerShell on Windows, the login shell elsewhere.
pub fn test_line(program: &Path, data_dir: &Path) -> String {
    let (program, data_dir) = (program.display().to_string(), data_dir.display().to_string());
    if cfg!(windows) {
        let quote = |text: &str| format!("'{}'", text.replace('\'', "''"));
        format!("& {} --check-claude --data-dir {}", quote(&program), quote(&data_dir))
    } else {
        let quote = |text: &str| format!("'{}'", text.replace('\'', "'\\''"));
        format!("{} --check-claude --data-dir {}", quote(&program), quote(&data_dir))
    }
}

fn now_millis() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64)
}

/// The text in single quotes after `start` in `text`.
fn quoted_after<'t>(text: &'t str, start: &str) -> Option<&'t str> {
    let rest = &text[text.find(start)? + start.len()..];
    Some(&rest[..rest.find('\'')?])
}

/// The reason of a FAIL line from the error text of a call. A flag or command that Claude Code does
/// not know names its use in Dispatch; a folder that is not trusted names what the user does once.
fn reason_of(error: &str, folder: &Path) -> String {
    for (start, list, kind) in [("unknown option '", FLAGS, "flag"), ("unknown command '", COMMANDS, "command")] {
        if let Some(word) = quoted_after(error, start) {
            return match list.iter().find(|(known, _)| *known == word) {
                Some((_, use_)) => format!("Claude Code does not know the {kind} {word} (it says \"{start}{word}'\"). Dispatch needs {word} here: {use_}"),
                None => format!("Claude Code does not know the {kind} {word} (it says \"{start}{word}'\"); the list of Dispatch does not name it"),
            };
        }
    }
    if error.contains("not trusted") {
        return format!("Claude Code does not trust the folder {}. Open Claude Code once in that folder, accept the trust question, then run the check again", folder.display());
    }
    let text = error.lines().map(str::trim).filter(|line| !line.is_empty()).collect::<Vec<_>>().join(" | ");
    if text.chars().count() > 400 {
        format!("{}…", text.chars().take(400).collect::<String>())
    } else {
        text
    }
}

/// The version from `claude --version`: the first word of the first line that is not empty.
fn version_of(text: &str) -> Option<String> {
    let word = text.lines().map(str::trim).find(|line| !line.is_empty())?.split_whitespace().next()?;
    word.starts_with(|c: char| c.is_ascii_digit()).then(|| word.to_string())
}

/// A path for a compare: lower case, `\` as the separator, no separator at the end.
fn path_key(path: &str) -> String {
    path.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

/// True when `cwd` is `folder` or a folder in it.
fn in_folder(cwd: &str, folder: &Path) -> bool {
    let (cwd, folder) = (path_key(cwd), path_key(&folder.to_string_lossy()));
    cwd == folder || cwd.starts_with(&format!("{folder}\\"))
}

/// Runs git in `dir`: its output, or the error.
fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let output = Command::new("git").args(args).current_dir(dir).stdin(Stdio::null()).no_window().output().map_err(|error| format!("git did not start: {error}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(format!("git {}: {}", args.join(" "), String::from_utf8_lossy(&output.stderr).trim()))
    }
}

/// Removes `path`; a read-only file (git objects) becomes writable first.
fn remove_all(path: &Path) -> std::io::Result<()> {
    let removed = if path.is_dir() { fs::remove_dir_all(path) } else { fs::remove_file(path) };
    if removed.is_ok() {
        return Ok(());
    }
    make_writable(path);
    if path.is_dir() { fs::remove_dir_all(path) } else { fs::remove_file(path) }
}

fn make_writable(path: &Path) {
    if let Ok(meta) = fs::symlink_metadata(path) {
        let mut permissions = meta.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(false);
        let _ = fs::set_permissions(path, permissions);
        if meta.is_dir() {
            for entry in fs::read_dir(path).into_iter().flatten().flatten() {
                make_writable(&entry.path());
            }
        }
    }
}

/// The modification time of a file, or None.
fn modified(path: &Path) -> Option<std::time::SystemTime> {
    fs::metadata(path).and_then(|meta| meta.modified()).ok()
}

impl Check<'_> {
    fn step(&mut self, step: &str) -> Result<String, String> {
        match step {
            "version" => self.version(),
            "test project" => self.test_project(),
            "plan run" => self.plan_run(),
            "work run" => self.work_run(),
            "reply" => self.reply(),
            "resume" => self.resume(),
            "transcript read" => self.transcript_read(),
            _ => self.cleanup(),
        }
    }

    fn project(&self) -> Result<&Project, String> {
        self.project.as_ref().ok_or_else(|| "no test project".to_string())
    }

    /// Runs a verb of the worker script; an error becomes the reason of the FAIL line.
    fn verb(&self, args: &[&str]) -> Result<String, String> {
        let reports = self.project()?.reports.clone();
        self.runner.script(&reports, args).map_err(|error| reason_of(&error, &self.folder))
    }

    /// The entries of the worker list whose start folder is the test folder.
    fn workers(&self) -> Result<Vec<Value>, String> {
        let text = self.runner.agents().map_err(|error| reason_of(&error, &self.folder))?;
        let list: Vec<Value> = serde_json::from_str(text.trim()).map_err(|error| format!("the worker list is no JSON list: {error}"))?;
        Ok(list.into_iter().filter(|worker| worker.get("cwd").and_then(Value::as_str).is_some_and(|cwd| in_folder(cwd, &self.folder))).collect())
    }

    /// The entries of the worker list of the test ticket, the oldest first.
    fn task_workers(&self) -> Result<Vec<Value>, String> {
        let names = [TICKET.to_string(), format!("{TICKET} [plan]"), format!("{TICKET} [work]")];
        let mut list: Vec<Value> = self.workers()?.into_iter().filter(|worker| worker.get("name").and_then(Value::as_str).is_some_and(|name| names.iter().any(|known| known == name))).collect();
        list.sort_by_key(|worker| worker.get("startedAt").and_then(Value::as_u64).unwrap_or(0));
        Ok(list)
    }

    /// The newest worker of the test ticket that the check has not seen, and marks the ids as seen.
    fn new_worker(&mut self) -> Result<Value, String> {
        let list = self.task_workers()?;
        let fresh = list.iter().rev().find(|worker| worker.get("id").and_then(Value::as_str).is_some_and(|id| !self.seen.iter().any(|known| known == id))).cloned();
        for worker in &list {
            if let Some(id) = worker.get("id").and_then(Value::as_str) {
                if !self.seen.iter().any(|known| known == id) {
                    self.seen.push(id.to_string());
                }
            }
        }
        fresh.ok_or_else(|| "no new session of the test ticket in the worker list".to_string())
    }

    /// Waits until the newest run of the test ticket ended, with the verb status: the worker state.
    /// A run at a permission prompt fails; after `WAIT_LIMIT` the check stops the run and fails.
    fn wait(&self) -> Result<String, String> {
        let start = Instant::now();
        loop {
            let status = self.verb(&["status"])?;
            let worker = status
                .lines()
                .map(|line| line.split('\t').collect::<Vec<_>>())
                .find(|parts| parts.first() == Some(&TICKET))
                .and_then(|parts| parts.get(2).map(|state| state.trim().to_string()))
                .unwrap_or_default();
            match worker.as_str() {
                "done" | "idle" | "failed" | "stopped" => return Ok(worker),
                "blocked" => return Err("the run waits at a permission prompt".to_string()),
                _ => {}
            }
            if start.elapsed() >= WAIT_LIMIT {
                if let Some(id) = self.task_workers()?.last().and_then(|worker| worker.get("id").and_then(Value::as_str)).map(str::to_string) {
                    let _ = self.verb(&["stop", TICKET]);
                    return Err(format!("the run did not end in {} minutes (state {worker:?}); the check stopped session {id}", WAIT_LIMIT.as_secs() / 60));
                }
                return Err(format!("the run did not end in {} minutes (state {worker:?})", WAIT_LIMIT.as_secs() / 60));
            }
            self.runner.pause();
        }
    }

    /// True when the transcript of `session` holds `text`.
    fn transcript_holds(&self, session: &str, text: &str) -> bool {
        let Some(projects) = self.runner.projects() else { return false };
        fs::read_dir(projects)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path().join(format!("{session}.jsonl")))
            .any(|file| fs::read_to_string(file).is_ok_and(|content| content.contains(text)))
    }

    fn version(&mut self) -> Result<String, String> {
        match self.runner.version() {
            None => Err("claude did not start: is Claude Code installed and on the PATH?".to_string()),
            Some((0, text)) => {
                self.version = version_of(&text).ok_or_else(|| format!("no version in the answer {:?}", text.trim()))?;
                Ok(format!("Claude Code {}", self.version))
            }
            Some((code, text)) => Err(format!("claude --version ended with code {code}: {}", text.trim())),
        }
    }

    /// Empties the folder, makes it a git repository, runs Setup Apply with every rule, and commits
    /// the brief and the models of the test ticket.
    fn test_project(&mut self) -> Result<String, String> {
        let folder = self.folder.clone();
        let entries: Vec<PathBuf> = fs::read_dir(&folder).map(|list| list.flatten().map(|entry| entry.path()).collect()).unwrap_or_default();
        if !entries.is_empty() && !folder.join(MARK).is_file() {
            return Err(format!("the folder {} holds files and no mark {MARK} of an earlier check; name an empty folder, or empty this one once", folder.display()));
        }
        // The sessions of an earlier check hold the folder: they go first.
        let mut ended = 0;
        for worker in self.workers()? {
            if let Some(id) = worker.get("id").and_then(Value::as_str) {
                self.runner.end(id)?;
                ended += 1;
            }
        }
        for entry in &entries {
            remove_all(entry).map_err(|error| format!("cannot remove {}: {error}", entry.display()))?;
        }
        fs::create_dir_all(&folder).map_err(|error| format!("cannot make {}: {error}", folder.display()))?;
        fs::write(folder.join(MARK), "This folder belongs to the Claude Code check of Dispatch; each check empties it.\n").map_err(|error| error.to_string())?;
        fs::write(folder.join("README.md"), "# Test project of the Claude Code check\n").map_err(|error| error.to_string())?;
        git(&folder, &["init", "-q"])?;
        for (key, value) in [("user.name", "Dispatch check"), ("user.email", "check@example.invalid"), ("commit.gpgsign", "false")] {
            git(&folder, &["config", key, value])?;
        }
        let project = Project::find(&folder.to_string_lossy())?;
        if path_key(&project.root.to_string_lossy()) != path_key(&folder.to_string_lossy()) {
            return Err(format!("the project of {} is {}, not the folder itself", folder.display(), project.root.display()));
        }
        let rules: Vec<usize> = (0..RULES.len()).collect();
        pipeline::apply(&project, &rules)?;
        let brief = project.briefs().join(format!("{TICKET}.md"));
        fs::write(&brief, BRIEF).map_err(|error| format!("cannot write {}: {error}", brief.display()))?;
        fs::write(project.reports.join(format!("{TICKET}.models")), "plan haiku low\nwork haiku low\n").map_err(|error| error.to_string())?;
        git(&folder, &["add", "-A"])?;
        git(&folder, &["commit", "-q", "-m", "Test project of the Claude Code check"])?;
        self.project = Some(project);
        Ok(format!("{} with Setup applied and the brief of {TICKET}; {ended} old sessions removed", folder.display()))
    }

    fn plan_run(&mut self) -> Result<String, String> {
        self.verb(&["plan", TICKET])?;
        let worker = self.new_worker()?;
        let state = self.wait()?;
        let plan = self.project()?.plans().join(format!("{TICKET}.md"));
        if !plan.is_file() {
            return Err(format!("the plan run ended ({state}) without the plan {}", plan.display()));
        }
        Ok(format!("plan written by session {}", worker.get("id").and_then(Value::as_str).unwrap_or("?")))
    }

    fn work_run(&mut self) -> Result<String, String> {
        self.verb(&["approve", TICKET])?;
        let worker = self.new_worker()?;
        let state = self.wait()?;
        let report = self.project()?.reports.join(format!("{TICKET}.md"));
        let text = fs::read_to_string(&report).map_err(|_| format!("the work run ended ({state}) without the report {}", report.display()))?;
        let header = pipeline::report_state(&text, pipeline::facts_beside(&report).as_deref());
        if header.as_deref() != Some("done") {
            return Err(format!("the report says state {:?}, not done", header.unwrap_or_default()));
        }
        let log = git(&self.folder, &["log", "--all", "--format=%s"])?;
        if !log.lines().any(|line| line.contains(TICKET)) {
            return Err(format!("no commit with {TICKET} in its message"));
        }
        Ok(format!("report done and a commit by session {}", worker.get("id").and_then(Value::as_str).unwrap_or("?")))
    }

    fn reply(&mut self) -> Result<String, String> {
        let report = self.project()?.reports.join(format!("{TICKET}.md"));
        let before = modified(&report);
        self.verb(&["reply", TICKET, REPLY])?;
        let worker = self.new_worker()?;
        self.wait()?;
        if modified(&report) <= before {
            return Err("the report did not change after the reply".to_string());
        }
        let session = worker.get("sessionId").and_then(Value::as_str).unwrap_or_default();
        if !self.transcript_holds(session, REPLY) {
            return Err(format!("the transcript of session {session} does not hold the reply"));
        }
        Ok(format!("new session {} holds the reply, the report changed", worker.get("id").and_then(Value::as_str).unwrap_or("?")))
    }

    fn resume(&mut self) -> Result<String, String> {
        self.verb(&["stop", TICKET])?;
        self.verb(&["resume", TICKET])?;
        let worker = self.new_worker()?;
        let state = self.wait()?;
        if worker.get("name").and_then(Value::as_str) != Some(&format!("{TICKET} [work]")) {
            return Err(format!("the resumed session has the name {:?}", worker.get("name")));
        }
        let session = worker.get("sessionId").and_then(Value::as_str).unwrap_or_default();
        if !self.transcript_holds(session, RESUME) {
            return Err(format!("the transcript of session {session} does not hold the resume sentence"));
        }
        Ok(format!("new session {} ended ({state}) and holds the resume sentence", worker.get("id").and_then(Value::as_str).unwrap_or("?")))
    }

    /// The readers of Dispatch on the sessions of the task: tokens of both runs, the commit of the
    /// work run, and the fields of the worker list.
    fn transcript_read(&mut self) -> Result<String, String> {
        let project = self.project()?;
        let runs = pipeline::read_session_runs(&project.session_file(TICKET));
        let projects = self.runner.projects().ok_or("no home folder for the transcripts")?;
        let usage = flow::run_token_usage(&projects, &runs);
        let tokens = |run: &str| -> u64 { usage.iter().filter(|entry| entry.run == run).flat_map(|entry| &entry.models).map(|model| model.input + model.cache_write + model.cache_read + model.output).sum() };
        let (plan, work) = (tokens("plan"), tokens("work"));
        if plan == 0 || work == 0 {
            return Err(format!("the token read gives plan {plan} and work {work} tokens from {} sessions", runs.len()));
        }
        let evidence = flow::evidence_of(&projects, &runs);
        if !evidence.iter().any(|entry| entry.stage == "WORK" && entry.command.contains("git commit")) {
            return Err(format!("the command read finds no git commit of the work run in {} commands", evidence.len()));
        }
        let workers = self.task_workers()?;
        for worker in &workers {
            // Claude Code writes `status` only for a session that runs (measured 2026-12-13: 10 of 1678 entries).
            let running = matches!(worker.get("state").and_then(Value::as_str), Some("working" | "blocked"));
            let missing: Vec<&str> = ["id", "name", "cwd", "sessionId", "startedAt", "state", "status"].into_iter().filter(|field| (*field != "status" || running) && worker.get(field).is_none()).collect();
            if !missing.is_empty() {
                return Err(format!("a worker list entry lacks {}: {worker}", missing.join(", ")));
            }
        }
        Ok(format!("plan {plan} and work {work} tokens, {} commands, {} worker entries", evidence.len(), workers.len()))
    }

    /// Stops and removes each session of the test folder (user decision 3).
    fn cleanup(&mut self) -> Result<String, String> {
        let mut errors = Vec::new();
        let mut ended = 0;
        for worker in self.workers()? {
            if let Some(id) = worker.get("id").and_then(Value::as_str) {
                match self.runner.end(id) {
                    Ok(()) => ended += 1,
                    Err(error) => errors.push(error),
                }
            }
        }
        let left: Vec<String> = self.workers()?.iter().filter_map(|worker| worker.get("id").and_then(Value::as_str).map(str::to_string)).collect();
        if !left.is_empty() {
            return Err(format!("sessions still listed: {}. {}", left.join(", "), errors.join("; ")));
        }
        Ok(format!("{ended} sessions stopped and removed"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// A made-up runner: the verb plan fails with `plan_error`; every other call answers.
    struct FakeRunner {
        version: Option<(i32, String)>,
        plan_error: String,
        calls: RefCell<Vec<String>>,
    }

    impl Runner for FakeRunner {
        fn script(&self, _reports: &Path, args: &[&str]) -> Result<String, String> {
            self.calls.borrow_mut().push(format!("script {}", args.join(" ")));
            if args.first() == Some(&"plan") {
                return Err(self.plan_error.clone());
            }
            Ok(String::new())
        }
        fn version(&self) -> Option<(i32, String)> {
            self.calls.borrow_mut().push("version".to_string());
            self.version.clone()
        }
        fn agents(&self) -> Result<String, String> {
            self.calls.borrow_mut().push("agents".to_string());
            Ok("[]".to_string())
        }
        fn end(&self, id: &str) -> Result<(), String> {
            self.calls.borrow_mut().push(format!("end {id}"));
            Ok(())
        }
        fn projects(&self) -> Option<PathBuf> {
            None
        }
        fn pause(&self) {}
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("dispatch-check-{name}-{}-{}", std::process::id(), now_millis()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn run_with(runner: &FakeRunner, folder: &Path, name: &str) -> (bool, Vec<String>, String) {
        let data = scratch(&format!("{name}-data"));
        let mut printed = Vec::new();
        let passed = run(runner, folder, &data, &mut |line| printed.push(line.to_string()));
        let record = fs::read_to_string(data.join(RECORD)).unwrap();
        let _ = fs::remove_dir_all(&data);
        (passed, printed, record)
    }

    #[test]
    fn a_refused_flag_fails_the_plan_run_and_skips_the_steps_after_it() {
        let runner = FakeRunner {
            version: Some((0, "2.1.337 (Claude Code)\n".to_string())),
            // The text that Claude Code 2.1.337 printed for `claude --no-such-flag` (measured 2026-12-13).
            plan_error: "error: unknown option '--bg'\nthe worker script ended with exit code: 1".to_string(),
            calls: RefCell::new(Vec::new()),
        };
        let folder = scratch("flag-project");
        let (passed, printed, record) = run_with(&runner, &folder, "flag");
        assert!(!passed);
        assert!(printed[0].starts_with("PASS version: Claude Code 2.1.337"), "{printed:?}");
        assert!(printed[1].starts_with("PASS test project:"), "{printed:?}");
        let use_of_bg = FLAGS.iter().find(|(flag, _)| *flag == "--bg").unwrap().1;
        assert!(printed[2].starts_with("FAIL plan run: Claude Code does not know the flag --bg"), "{printed:?}");
        assert!(printed[2].contains(use_of_bg), "{printed:?}");
        for (line, step) in printed[3..7].iter().zip(["work run", "reply", "resume", "transcript read"]) {
            assert_eq!(line, &format!("SKIP {step}: needs plan run"));
        }
        assert!(printed[7].starts_with("PASS cleanup:"), "{printed:?}");
        assert!(printed[8].starts_with("RESULT FAIL 3/8 passed, first failure: plan run — Claude Code 2.1.337"), "{printed:?}");
        // The record: version, result, time, an empty line, then every line.
        let mut lines = record.lines();
        assert_eq!(lines.next(), Some("version: 2.1.337"));
        assert_eq!(lines.next(), Some("result: fail"));
        assert!(lines.next().is_some_and(|line| line.starts_with("at: 20") && line.ends_with('Z')), "{record}");
        assert_eq!(lines.next(), Some(""));
        assert_eq!(lines.collect::<Vec<_>>(), printed.iter().map(String::as_str).collect::<Vec<_>>());
        // The test project: Setup applied, the models of the ticket, the mark, and one commit.
        let project = Project::find(&folder.to_string_lossy()).unwrap();
        assert!(project.briefs().join("compat-1.md").is_file());
        assert_eq!(fs::read_to_string(project.reports.join("compat-1.models")).unwrap(), "plan haiku low\nwork haiku low\n");
        assert!(folder.join(MARK).is_file() && project.reports.join("worker.ps1").is_file());
        assert_eq!(git(&folder, &["status", "--porcelain"]).unwrap(), "");
        assert!(runner.calls.borrow().contains(&"script plan compat-1".to_string()));
        // A second check empties the marked folder and starts again.
        fs::write(folder.join("left.txt"), "left by the first check").unwrap();
        let (_, again, _) = run_with(&FakeRunner { calls: RefCell::new(Vec::new()), ..runner }, &folder, "flag-again");
        assert!(!folder.join("left.txt").exists());
        assert!(again[1].starts_with("PASS test project:"), "{again:?}");
        let _ = remove_all(&folder);
    }

    #[test]
    fn a_missing_claude_skips_every_step() {
        let runner = FakeRunner { version: None, plan_error: String::new(), calls: RefCell::new(Vec::new()) };
        let (passed, printed, record) = run_with(&runner, &scratch("missing-project"), "missing");
        assert!(!passed);
        assert!(printed[0].starts_with("FAIL version: claude did not start"), "{printed:?}");
        for (line, step) in printed[1..8].iter().zip(&STEPS[1..]) {
            assert_eq!(line, &format!("SKIP {step}: needs version"));
        }
        assert_eq!(printed[8], "RESULT FAIL 0/8 passed, first failure: version — Claude Code unknown");
        assert!(record.starts_with("version: unknown\nresult: fail\nat: "), "{record}");
        assert_eq!(*runner.calls.borrow(), vec!["version".to_string()]);
    }

    #[test]
    fn a_folder_with_files_and_no_mark_is_not_emptied() {
        let runner = FakeRunner { version: Some((0, "2.1.337 (Claude Code)".to_string())), plan_error: String::new(), calls: RefCell::new(Vec::new()) };
        let folder = scratch("foreign");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("keep.txt"), "mine").unwrap();
        let data = scratch("foreign-data");
        let mut printed = Vec::new();
        assert!(!run(&runner, &folder, &data, &mut |line| printed.push(line.to_string())));
        assert!(printed[1].starts_with("FAIL test project: the folder") && printed[1].contains("no mark"), "{printed:?}");
        assert_eq!(fs::read_to_string(folder.join("keep.txt")).unwrap(), "mine");
        let _ = fs::remove_dir_all(&folder);
        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn the_reasons_name_the_flag_the_command_and_the_trust() {
        let folder = Path::new("D:\\check\\project");
        let reason = reason_of("error: unknown option '--name'", folder);
        assert!(reason.contains("the flag --name") && reason.contains(FLAGS.iter().find(|(flag, _)| *flag == "--name").unwrap().1), "{reason}");
        let reason = reason_of("error: unknown option '--made-up'", folder);
        assert!(reason.contains("the flag --made-up") && reason.contains("does not name it"), "{reason}");
        let reason = reason_of("refused: claude agents failed\nerror: unknown command 'agents'", folder);
        assert!(reason.contains("the command agents") && reason.contains(COMMANDS.iter().find(|(word, _)| *word == "agents").unwrap().1), "{reason}");
        let reason = reason_of("Error: the folder D:\\check\\project is not trusted", folder);
        assert!(reason.contains("does not trust the folder D:\\check\\project") && reason.contains("accept the trust question"), "{reason}");
        assert_eq!(reason_of("refused: no brief\n\nthe worker script ended with exit code: 2", folder), "refused: no brief | the worker script ended with exit code: 2");
    }

    #[test]
    fn the_record_reader_gives_version_result_time_and_the_result_line() {
        let lines = vec!["PASS version: 9.9.9".to_string(), "RESULT PASS 8/8 — Claude Code 9.9.9".to_string()];
        let last = read_record(&record_text("9.9.9", true, "2026-12-13T19:30:00Z", &lines)).unwrap();
        assert_eq!(last, LastCheck { version: "9.9.9".into(), result: "pass".into(), at: "2026-12-13T19:30:00Z".into(), summary: "RESULT PASS 8/8 — Claude Code 9.9.9".into() });
        let lines = vec!["FAIL version: claude did not start".to_string(), "RESULT FAIL 0/8 passed, first failure: version — Claude Code unknown".to_string()];
        let last = read_record(&record_text("unknown", false, "2026-12-13T19:31:00Z", &lines)).unwrap();
        assert_eq!((last.version.as_str(), last.result.as_str()), ("unknown", "fail"));
        // An empty or broken file gives nothing.
        for broken in ["", "version: 9.9.9", "version: 9.9.9\nresult: maybe\nat: x\n\nRESULT PASS\n", "version: 9.9.9\nresult: pass\nat: x\n\nPASS version: 9.9.9\n"] {
            assert_eq!(read_record(broken), None, "{broken:?}");
        }
        // Reading from the data folder.
        let data = scratch("last-data");
        assert_eq!(last_check(&data), None);
        fs::create_dir_all(&data).unwrap();
        fs::write(data.join(RECORD), record_text("9.9.9", true, "t", &lines[1..])).unwrap();
        assert_eq!(last_check(&data).unwrap().version, "9.9.9");
        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn the_test_line_quotes_a_path_with_a_space_and_a_quote() {
        let line = test_line(Path::new("C:\\Program Files\\Dis'patch\\dispatch-host.exe"), Path::new("C:\\Users\\o'neil\\data dir"));
        if cfg!(windows) {
            assert_eq!(line, "& 'C:\\Program Files\\Dis''patch\\dispatch-host.exe' --check-claude --data-dir 'C:\\Users\\o''neil\\data dir'");
        } else {
            assert_eq!(line, "'C:\\Program Files\\Dis'\\''patch\\dispatch-host.exe' --check-claude --data-dir 'C:\\Users\\o'\\''neil\\data dir'");
        }
    }

    #[test]
    fn the_resume_sentence_is_that_of_the_worker_script() {
        assert!(pipeline::WORKER_SCRIPT.contains(&format!("$text = '{RESUME}'")));
    }

    #[test]
    fn a_folder_compare_ignores_case_and_separators() {
        let folder = Path::new("D:\\Check\\Project\\");
        assert!(in_folder("d:/check/project", folder));
        assert!(in_folder("D:\\Check\\Project\\.dispatch\\work\\1", folder));
        assert!(!in_folder("D:\\Check\\Project-2", folder));
        assert_eq!(version_of("\n2.1.337 (Claude Code)\n"), Some("2.1.337".to_string()));
        assert_eq!(version_of("'claude' is not recognized"), None);
    }
}
