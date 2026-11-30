//! The terminals: a pseudo console with a shell for each pane, its output as the event
//! `pty-output`, and its end as the event `pty-exit`. Also the preparation of the process at its
//! start, for the shells of the terminals.

use std::collections::HashMap;
#[cfg(not(windows))]
use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
#[cfg(not(windows))]
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde_json::{json, Value};

use crate::core::{err, info, Core, EventSink, PTY_EXIT, PTY_OUTPUT};

/// The cmd prompt reports the current folder with OSC 9;9 before the usual `path>` text.
#[cfg_attr(not(windows), allow(dead_code))]
const CMD_PROMPT: &str = "$E]9;9;$P$E\\$P$G";

/// Wraps the PowerShell prompt (the profile can define one) so that it reports the
/// current folder with OSC 9;9.
#[cfg_attr(not(windows), allow(dead_code))]
const POWERSHELL_INIT: &str = r#"
$global:__dispatch_prompt = $function:prompt
function global:prompt {
    $loc = $executionContext.SessionState.Path.CurrentLocation
    $osc = ''
    if ($loc.Provider.Name -eq 'FileSystem') {
        $osc = "$([char]27)]9;9;$($loc.ProviderPath)$([char]27)\"
    }
    $osc + (& $global:__dispatch_prompt)
}
"#;

pub(crate) struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    /// The process id of the shell.
    pub(crate) pid: Option<u32>,
}

/// The terminals by the id of their pane.
#[derive(Default)]
pub struct Sessions(pub(crate) Mutex<HashMap<String, Session>>);

/// The start files of zsh in the folder `zsh` of the app data folder. Each one reads the file of the
/// same name of the user: in the home folder, or in the folder that the user's `.zshenv` names as
/// `ZDOTDIR`. `.zshrc` gives zsh back that folder (for `.zlogin` and for the shells of programs),
/// reports the current folder with OSC 9;9 before each prompt, and runs the start command of the
/// terminal once.
#[cfg(not(windows))]
const ZSH_FILES: [(&str, &str); 3] = [
    (
        ".zshenv",
        r#"__dispatch_zdotdir=$ZDOTDIR
ZDOTDIR=$HOME
[[ -f "$HOME/.zshenv" ]] && source "$HOME/.zshenv"
__dispatch_user=${ZDOTDIR:-$HOME}
ZDOTDIR=$__dispatch_zdotdir
"#,
    ),
    (".zprofile", "[[ -f \"$__dispatch_user/.zprofile\" ]] && source \"$__dispatch_user/.zprofile\"\n"),
    (
        ".zshrc",
        r#"if [[ "$__dispatch_user" == "$HOME" ]]; then unset ZDOTDIR; else ZDOTDIR=$__dispatch_user; fi
[[ -f "$__dispatch_user/.zshrc" ]] && source "$__dispatch_user/.zshrc"
__dispatch_osc() { printf '\e]9;9;%s\e\\' "$PWD"; }
autoload -Uz add-zsh-hook
add-zsh-hook precmd __dispatch_osc
if [[ -n "$DISPATCH_START" ]]; then
  __dispatch_start=$DISPATCH_START
  unset DISPATCH_START
  eval "$__dispatch_start"
  unset __dispatch_start
fi
"#,
    ),
];

/// The login shell of the user for a terminal, with the start command of the terminal. zsh (the
/// default of macOS) gets the start files of `ZSH_FILES`; another shell runs the start command
/// first and then itself, and reports no folder.
#[cfg(not(windows))]
fn login_shell(core: &Core, start: &str) -> Result<CommandBuilder, String> {
    let shell = std::env::var("SHELL").ok().filter(|shell| !shell.is_empty()).unwrap_or_else(|| "/bin/zsh".to_string());
    let mut cmd = CommandBuilder::new(&shell);
    if Path::new(&shell).file_name().is_some_and(|name| name == "zsh") {
        let dir = core.data_dir()?.join("zsh");
        fs::create_dir_all(&dir).map_err(err)?;
        for (name, text) in ZSH_FILES {
            fs::write(dir.join(name), text).map_err(err)?;
        }
        cmd.arg("-l");
        cmd.env("ZDOTDIR", &dir);
        if !start.is_empty() {
            cmd.env("DISPATCH_START", start);
        }
    } else if start.is_empty() {
        cmd.arg("-l");
    } else {
        cmd.args(["-l", "-c", &format!("{start}; exec {shell} -l")]);
    }
    // An app from the Finder has no terminal type; the terminal of the app is xterm.js.
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    Ok(cmd)
}

/// An app that the Finder starts has only the system folders in its `PATH`. The login shell of
/// the user knows the folders of `claude`, `gh` and `git`; the app takes its `PATH` once at start.
/// The folder of the installer of Claude Code is added after it (`with_local_bin`).
#[cfg(not(windows))]
pub fn take_login_path() {
    let mut path = login_shell_path().or_else(|| std::env::var("PATH").ok()).unwrap_or_default();
    if let Some(home) = std::env::var_os("HOME") {
        path = with_local_bin(&path, Path::new(&home));
    }
    if !path.is_empty() {
        // SAFETY: no other thread runs at this time.
        unsafe { std::env::set_var("PATH", path) };
    }
}

/// The `PATH` of the login shell of the user, or `None` when the shell does not start or prints nothing.
#[cfg(not(windows))]
fn login_shell_path() -> Option<String> {
    let shell = std::env::var("SHELL").ok().filter(|shell| !shell.is_empty()).unwrap_or_else(|| "/bin/zsh".to_string());
    let output = std::process::Command::new(&shell)
        .args(["-l", "-c", "echo $PATH"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    // The last line: a profile can print text before it.
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines().map(str::trim).filter(|line| !line.is_empty()).last().map(str::to_string)
}

/// `path` with `<home>/.local/bin` at its end, when that folder exists and `path` does not name it.
/// The installer of Claude Code puts `claude` there and adds the folder to `PATH` in `~/.zshrc`,
/// which a login shell without `-i` does not read: without this the bar says "Claude Code not
/// found" (macos-claude-not-found). At the end, so the order of the login shell wins.
#[cfg(not(windows))]
fn with_local_bin(path: &str, home: &Path) -> String {
    let local_bin = home.join(".local").join("bin");
    if !local_bin.is_dir() || std::env::split_paths(path).any(|dir| dir == local_bin) {
        return path.to_string();
    }
    // An empty `path` splits into one empty folder, which would mean the current folder.
    let dirs: Vec<PathBuf> = if path.is_empty() { Vec::new() } else { std::env::split_paths(path).collect() };
    match std::env::join_paths(dirs.into_iter().chain([local_bin])) {
        Ok(joined) => joined.to_string_lossy().into_owned(),
        Err(_) => path.to_string(),
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn powershell_exe() -> &'static str {
    let has_pwsh = std::env::var_os("PATH")
        .is_some_and(|path| std::env::split_paths(&path).any(|dir| dir.join("pwsh.exe").is_file()));
    if has_pwsh {
        "pwsh.exe"
    } else {
        "powershell.exe"
    }
}

/// `-EncodedCommand` takes base64 of UTF-16LE text. It needs no quoting and no execution policy.
#[cfg_attr(not(windows), allow(dead_code))]
fn encode_powershell(script: &str) -> String {
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// Length of the prefix that does not end inside a multi-byte character.
fn utf8_cut(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        _ => bytes.len(),
    }
}

fn pump_output(mut reader: Box<dyn Read + Send>, sink: Arc<dyn EventSink>, id: String) {
    let mut buf = [0u8; 8192];
    let mut pending: Vec<u8> = Vec::new();
    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        pending.extend_from_slice(&buf[..n]);
        let cut = utf8_cut(&pending);
        if cut == 0 {
            continue;
        }
        // At the exit the output is only drained: closing a pseudo console on Windows 10 waits
        // until its last output is read, and an event needs the main thread, which closes it.
        if EXITING.load(Ordering::Relaxed) {
            pending.clear();
            continue;
        }
        let data = String::from_utf8_lossy(&pending[..cut]).into_owned();
        pending.drain(..cut);
        sink.emit(PTY_OUTPUT, json!({ "id": &id, "data": data }));
    }
}

/// The effort levels that Claude Code accepts.
const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// The `--model` and `--effort` options of Claude Code for a model and an effort.
/// An empty value or no value gives no option: Claude Code then uses the settings of the user.
pub(crate) fn session_flags(model: Option<&str>, effort: Option<&str>) -> Result<String, String> {
    let mut flags = String::new();
    if let Some(model) = model.filter(|model| !model.is_empty()) {
        if !model.chars().all(|c| c.is_ascii_alphanumeric() || "-._[]".contains(c)) {
            return Err(format!("invalid model: {model}"));
        }
        flags.push_str(&format!(" --model {model}"));
    }
    if let Some(effort) = effort.filter(|effort| !effort.is_empty()) {
        if !EFFORTS.contains(&effort) {
            return Err(format!("invalid effort: {effort}"));
        }
        flags.push_str(&format!(" --effort {effort}"));
    }
    Ok(flags)
}

pub fn pty_spawn(
    core: &Core,
    id: String,
    shell: String,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    resume: Option<String>,
    attach: Option<String>,
    run: Option<String>,
    triage: Option<bool>,
    named: Option<bool>,
    model: Option<String>,
    effort: Option<String>,
) -> Result<(), String> {
    // `resume` is the id of a Claude Code chat. The shell then starts Claude Code with that chat.
    // `attach` is the id of a background session. The shell then opens that session.
    // `run` is one of two fixed commands: a new session, or the agent view.
    let start = match (resume, attach) {
        (None, None) => match run.as_deref() {
            None => String::new(),
            Some(command @ ("claude" | "claude agents")) => command.to_string(),
            Some(other) => return Err(format!("unknown start command: {other}")),
        },
        (Some(id), _) | (None, Some(id))
            if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') =>
        {
            return Err(format!("invalid chat id: {id}"));
        }
        (Some(id), _) => format!("claude --resume {id}"),
        (None, Some(id)) => format!("claude attach {id}"),
    };
    // The other parameters are for a new session and for a chat that continues.
    let mut start = start;
    if start == "claude" || start.starts_with("claude --resume ") {
        // `named` gives a new session the name that the chat list shows for triage.
        let name = if start == "claude" && named == Some(true) { " --name Triage" } else { "" };
        start.push_str(&session_flags(model.as_deref(), effort.as_deref())?);
        start.push_str(name);
        // `triage` gives the session the triage role from a file of the project.
        if triage == Some(true) {
            start.push_str(" --append-system-prompt-file .claude/triage.md");
        }
    }
    // The agent view lists the background sessions of all projects. With the folder of the
    // terminal, it lists only the sessions that started in that folder or below it.
    if start == "claude agents" {
        if let Some(dir) = cwd.as_deref().filter(|dir| std::path::Path::new(dir).is_dir()) {
            let quoted = if shell == "cmd" { format!("\"{dir}\"") } else { format!("'{}'", dir.replace('\'', "''")) };
            start.push_str(&format!(" --cwd {quoted}"));
        }
    }
    // Outside Windows both shell names of the frontend start the login shell of the user.
    #[cfg(not(windows))]
    let mut cmd = match shell.as_str() {
        "cmd" | "powershell" => login_shell(core, &start)?,
        other => return Err(format!("unknown shell: {other}")),
    };
    #[cfg(windows)]
    let mut cmd = match shell.as_str() {
        "cmd" => {
            let mut cmd = CommandBuilder::new("cmd.exe");
            cmd.env("PROMPT", CMD_PROMPT);
            if !start.is_empty() {
                cmd.args(["/K", start.as_str()]);
            }
            cmd
        }
        "powershell" => {
            let mut cmd = CommandBuilder::new(powershell_exe());
            cmd.args(["-NoLogo", "-NoExit", "-EncodedCommand"]);
            cmd.arg(encode_powershell(&format!("{POWERSHELL_INIT}{start}")));
            cmd
        }
        other => return Err(format!("unknown shell: {other}")),
    };
    let dir = cwd
        .map(PathBuf::from)
        .filter(|path| path.is_dir())
        .or_else(|| core.home_dir().ok());
    if let Some(dir) = dir {
        cmd.cwd(dir);
    }
    // Command-line tools then write file links as OSC 8 hyperlinks. The terminal opens them.
    cmd.env("FORCE_HYPERLINK", "1");

    let pair = native_pty_system()
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(err)?;
    let mut child = pair.slave.spawn_command(cmd).map_err(err)?;
    drop(pair.slave);

    let reader = pair.master.try_clone_reader().map_err(err)?;
    let writer = pair.master.take_writer().map_err(err)?;
    let killer = child.clone_killer();
    let pid = child.process_id();
    core.sessions
        .0
        .lock()
        .unwrap()
        .insert(id.clone(), Session { master: pair.master, writer, killer, pid });

    let output_sink = core.sink.clone();
    let output_id = id.clone();
    std::thread::spawn(move || pump_output(reader, output_sink, output_id));

    // ConPTY gives no end-of-file while the pseudo console is open. Wait for the shell,
    // then drop the session. That closes the pseudo console and stops the output thread.
    let sessions = core.sessions.clone();
    let sink = core.sink.clone();
    std::thread::spawn(move || {
        let _ = child.wait();
        // A page that loads again starts a new shell under the same id, which ends this one.
        // The session of the new shell stays, and the page gets no exit for it.
        let replaced = {
            let mut sessions = sessions.0.lock().unwrap();
            let replaced = sessions.get(&id).is_some_and(|session| session.pid != pid);
            if !replaced {
                sessions.remove(&id);
            }
            replaced
        };
        if !replaced {
            sink.emit(PTY_EXIT, Value::String(id));
        }
    });
    Ok(())
}

pub fn pty_write(core: &Core, id: String, data: String) -> Result<(), String> {
    let mut sessions = core.sessions.0.lock().unwrap();
    let session = sessions.get_mut(&id).ok_or("no such terminal")?;
    session.writer.write_all(data.as_bytes()).map_err(err)?;
    session.writer.flush().map_err(err)
}

pub fn pty_resize(core: &Core, id: String, cols: u16, rows: u16) -> Result<(), String> {
    let sessions = core.sessions.0.lock().unwrap();
    let session = sessions.get(&id).ok_or("no such terminal")?;
    session
        .master
        .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(err)
}

pub fn pty_kill(core: &Core, id: String) {
    let session = core.sessions.0.lock().unwrap().remove(&id);
    if let Some(mut session) = session {
        let _ = session.killer.kill();
    }
}

/// The variables that a Claude session gave to this app. With them, Claude Code in a terminal
/// runs as a child session: it saves no transcript and shows no colors.
/// A variable that the user saved in Windows is not in the list.
pub fn session_variables() -> Vec<String> {
    let names: Vec<String> = std::env::vars_os().filter_map(|(name, _)| name.into_string().ok()).collect();
    // Only a Claude session sets these two variables.
    let from_session = |name: &String| {
        name.eq_ignore_ascii_case("CLAUDECODE") || name.eq_ignore_ascii_case("CLAUDE_CODE_CHILD_SESSION")
    };
    if !names.iter().any(from_session) {
        return Vec::new();
    }
    // Other systems have no saved variables of the user to keep.
    #[cfg(not(windows))]
    let saved: Vec<String> = Vec::new();
    #[cfg(windows)]
    let saved: Vec<String> = saved_variables();
    names
        .into_iter()
        .filter(|name| {
            let upper = name.to_ascii_uppercase();
            (upper.starts_with("CLAUDE") || upper == "NO_COLOR") && !saved.contains(&upper)
        })
        .collect()
}

/// The names of the variables that the user saved in Windows (registry), in upper case.
#[cfg(windows)]
fn saved_variables() -> Vec<String> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    [
        (HKEY_CURRENT_USER, "Environment"),
        (HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"),
    ]
    .into_iter()
    .filter_map(|(root, path)| winreg::RegKey::predef(root).open_subkey(path).ok())
    .flat_map(|key| key.enum_values().flatten().map(|(name, _)| name.to_ascii_uppercase()).collect::<Vec<_>>())
    .collect()
}

/// Ends every terminal of the app: its shell, then its pseudo console. Without this, the exit of
/// the app left each pseudo console's host (`conhost.exe --headless`) running with nothing in it,
/// and such a host can keep a CPU core busy (measured 2026-11-09: dozens of them at 2-6 % each).
pub fn close_terminals(core: &Core) {
    EXITING.store(true, Ordering::Relaxed);
    let mut sessions = std::mem::take(&mut *core.sessions.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()));
    // Every shell first: a close below that waits must not keep the other shells alive.
    for session in sessions.values_mut() {
        let _ = session.killer.kill();
    }
    // Dropping a master closes its pseudo console (ClosePseudoConsole), which ends its host. That
    // can wait for the host forever (measured 2026-11-09: two of three hosts, their shells already
    // ended), so the app waits at most `CLOSE_WAIT` and then ends the hosts that are still there.
    let (done, finished) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        drop(sessions);
        let _ = done.send(());
    });
    if finished.recv_timeout(CLOSE_WAIT).is_err() {
        info::end_own_console_hosts();
    }
}

/// The app exits: the readers of the terminals only drain their output.
static EXITING: AtomicBool = AtomicBool::new(false);
/// How long the exit waits for the pseudo consoles to close.
const CLOSE_WAIT: Duration = Duration::from_millis(1500);

#[cfg(all(test, not(windows)))]
mod tests {
    use super::*;

    /// A home folder in the temp folder, with `.local/bin` when `local_bin` is true.
    fn home(name: &str, local_bin: bool) -> PathBuf {
        let home = std::env::temp_dir().join(format!("dispatch-local-bin-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).unwrap();
        if local_bin {
            fs::create_dir_all(home.join(".local").join("bin")).unwrap();
        }
        home
    }

    #[test]
    fn the_folder_of_the_claude_installer_comes_after_the_login_path() {
        let home = home("added", true);
        let bin = home.join(".local").join("bin");
        assert_eq!(with_local_bin("/usr/bin:/bin", &home), format!("/usr/bin:/bin:{}", bin.display()));
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn a_path_that_names_the_folder_stays_as_it_is() {
        let home = home("named", true);
        let path = format!("/usr/bin:{}/", home.join(".local").join("bin").display());
        assert_eq!(with_local_bin(&path, &home), path);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn without_the_folder_the_path_stays_as_it_is() {
        let home = home("missing", false);
        assert_eq!(with_local_bin("/usr/bin:/bin", &home), "/usr/bin:/bin");
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn an_empty_path_gets_only_the_folder() {
        let home = home("empty", true);
        assert_eq!(with_local_bin("", &home), home.join(".local").join("bin").display().to_string());
        let _ = fs::remove_dir_all(&home);
    }
}
