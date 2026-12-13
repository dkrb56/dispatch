//! Each start of the `claude` program by the backend. Each function builds one argument list and
//! gives the raw result of the run; the caller reads the reply and keeps its own error texts. Each
//! flag of this file stands in `FLAGS` of the module.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

use crate::core::info::NoWindow;
use crate::core::rules_check::end_tree;

/// A command that starts Claude Code. `claude` is a command file on Windows, so `cmd` must start
/// it there; on other systems `claude` is a program on the `PATH`.
fn claude_command() -> Command {
    #[cfg(windows)]
    {
        let mut command = Command::new("cmd");
        command.args(["/C", "claude"]);
        command
    }
    #[cfg(not(windows))]
    {
        Command::new("claude")
    }
}

/// Runs `claude` with `args`, without input and without a window, and gives its output.
fn output(args: &[&str]) -> std::io::Result<Output> {
    claude_command().args(args).stdin(Stdio::null()).no_window().output()
}

/// `claude agents --json --all`: the background sessions of Claude Code, also the ended ones.
pub(crate) fn agents() -> std::io::Result<Output> {
    output(&["agents", "--json", "--all"])
}

/// `claude stop <id>`: ends one background session.
pub(crate) fn stop(id: &str) -> std::io::Result<Output> {
    output(&["stop", id])
}

/// `claude rm <id>`: takes one ended session out of the list of Claude Code.
pub(crate) fn remove(id: &str) -> std::io::Result<Output> {
    output(&["rm", id])
}

/// `claude logs <id>`: the output of one background session.
pub(crate) fn logs(id: &str) -> std::io::Result<Output> {
    output(&["logs", id])
}

/// The arguments of the read of the version of Claude Code.
pub(crate) const VERSION: &[&str] = &["--version"];

/// The arguments of the read of the login: JSON with the state and the email.
pub(crate) const AUTH_STATUS: &[&str] = &["auth", "status"];

/// The arguments of the read: `/usage` as a command in print mode, without a saved chat, without MCP
/// servers, without hooks (the settings file), and with the smallest model, in case Claude Code ever
/// sends the word to the model instead.
pub(crate) fn usage_args(settings: &str) -> [&str; 10] {
    ["-p", "/usage", "--no-session-persistence", "--strict-mcp-config", "--model", "haiku", "--output-format", "json", "--settings", settings]
}

/// Runs `claude` with the given arguments, in `dir`, without a window and without input. Gives the
/// exit code and the standard output, or None when the program does not start.
pub(crate) fn run(dir: Option<&Path>, args: &[&str]) -> Option<(i32, String)> {
    let mut command = claude_command();
    command.args(args).stdin(Stdio::null()).stderr(Stdio::null()).no_window();
    // The user folder: no setting of a project changes the answer.
    if let Some(dir) = dir {
        command.current_dir(dir);
    }
    let output = command.output().ok()?;
    Some((output.status.code().unwrap_or(-1), String::from_utf8_lossy(&output.stdout).into_owned()))
}

/// Runs `/context` for `session` in print mode in the folder `cwd`, as a fork of the session that
/// is not saved, with the hooks off by the file `settings`. `model` comes last when it is given.
/// The caller checks the session id and the model.
pub(crate) fn context(cwd: &str, session: &str, settings: &Path, model: Option<&str>) -> std::io::Result<Output> {
    let mut command = claude_command();
    command.args(["-p", "/context", "--resume", session]);
    command.args(["--fork-session", "--no-session-persistence", "--strict-mcp-config", "--output-format", "json"]);
    command.arg("--settings").arg(settings);
    if let Some(model) = model {
        command.args(["--model", model]);
    }
    command.current_dir(cwd).stdin(Stdio::null()).no_window().output()
}

/// Runs `claude -p` in `dir` with the prompt on its input, and gives its output. `args` are the
/// extra arguments (`--model`, `--effort`). After `limit` the run ends and the reply is an error.
pub(crate) fn print(dir: Option<&Path>, prompt: &str, args: &[String], settings: &str, limit: Duration) -> Result<String, String> {
    // The prompt goes through the input: a long text with quotes does not pass `cmd` (Windows)
    // safely as an argument.
    let mut command = claude_command();
    command.args(["-p", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config", "--tools", ""]);
    command.args(["--settings", settings]);
    command.args(args);
    if let Some(dir) = dir {
        command.current_dir(dir);
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .no_window()
        .spawn()
        .map_err(|e| format!("Claude Code did not start: {e}"))?;
    let mut input = child.stdin.take().ok_or("no input to Claude Code")?;
    let text = prompt.to_string();
    std::thread::spawn(move || {
        let _ = input.write_all(text.as_bytes());
    });
    let mut output = child.stdout.take().ok_or("no output of Claude Code")?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = output.read_to_end(&mut bytes);
        bytes
    });
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if start.elapsed() >= limit => {
                end_tree(child.id());
                let _ = child.wait();
                return Err(format!("The check took longer than {} minutes and was stopped.", limit.as_secs() / 60));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(200)),
            Err(e) => return Err(e.to_string()),
        }
    }
    let bytes = reader.join().map_err(|_| "the output of Claude Code was lost".to_string())?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    if text.trim().is_empty() {
        return Err("Claude Code gave no answer. Is it installed and signed in?".to_string());
    }
    Ok(text)
}
