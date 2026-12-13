//! The host on this computer (docs/remote-client.md, task 5): the app starts `dispatch-host` from
//! its own folder with its own data folder, stops it with its terminals, gives it a new key, writes
//! the entry that starts it at each Windows sign-in, and stops it for an update and starts it again
//! after. A running host writes `host.json` into the data folder with its process id and addresses;
//! that file and the process list tell whether it runs.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::core::info::{self, NoWindow};
use crate::core::endlog;
use crate::core::{err, phonepin, Core};

/// The default port of the host (the same as in `host/main.rs`).
pub const DEFAULT_PORT: u16 = 7470;
/// The file of a running host: its process id, port, addresses and version.
pub const HOST_FILE: &str = "host.json";
const KEY_FILE: &str = "host-key.txt";
/// The key of the phone page: it opens only the phone calls of the host (`host/phone.rs`).
pub const PHONE_KEY_FILE: &str = "phone-key.txt";
const LOG_FILE: &str = "host.log";
/// Written by the update when it stopped a host; the next start of the app starts it again.
const AFTER_UPDATE: &str = "host-after-update";
/// How long a start waits for the host to listen.
const START_WAIT: Duration = Duration::from_secs(15);
/// How long a stop waits for the host to end.
const STOP_WAIT: Duration = Duration::from_secs(5);
#[cfg(windows)]
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

/// The state of the host of this computer, for the Options screen.
#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct HostRun {
    running: bool,
    pid: Option<u32>,
    port: Option<u16>,
    addresses: Vec<String>,
    key: Option<String>,
    /// The key of the phone page; `None` until a host made one.
    phone_key: Option<String>,
    /// Whether a PIN of the phone page is set (`core/phonepin.rs`).
    phone_pin_set: bool,
    /// Whether the phone is locked after 5 wrong PINs, until Unlock the phone or a new PIN.
    phone_pin_locked: bool,
    version: Option<String>,
    /// Whether the sign-in entry exists; `None` on a system without that feature.
    autostart: Option<bool>,
    /// The last lines of the host log.
    log_tail: String,
}

#[derive(Deserialize, Debug)]
struct HostFile {
    pid: u32,
    port: u16,
    #[serde(default)]
    addresses: Vec<String>,
    #[serde(default)]
    version: String,
}

/// Writes `host.json` of a host that listens now. The host calls this after its bind.
pub fn write_host_file(dir: &Path, port: u16, addresses: &[String], version: &str) -> Result<(), String> {
    let started = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let text = json!({ "pid": std::process::id(), "port": port, "addresses": addresses, "version": version, "started": started });
    fs::write(dir.join(HOST_FILE), text.to_string()).map_err(err)
}

/// Removes `host.json`. The host calls this when it stops.
pub fn remove_host_file(dir: &Path) {
    let _ = fs::remove_file(dir.join(HOST_FILE));
}

fn read_host_file(dir: &Path) -> Option<HostFile> {
    serde_json::from_str(&fs::read_to_string(dir.join(HOST_FILE)).ok()?).ok()
}

/// The process id of a host that runs for this data folder.
pub fn running_host(dir: &Path) -> Option<u32> {
    read_host_file(dir).map(|file| file.pid).filter(|&pid| alive_host(pid))
}

/// Whether the process `pid` runs and is a `dispatch-host`.
pub fn alive_host(pid: u32) -> bool {
    processes().get(&pid).is_some_and(|(_, name)| is_host_name(name))
}

fn is_host_name(name: &str) -> bool {
    name.to_ascii_lowercase().starts_with("dispatch-host")
}

/// Each process id with its parent id and its program name.
#[cfg(windows)]
pub(crate) fn processes() -> HashMap<u32, (u32, String)> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    let mut list = HashMap::new();
    // SAFETY: `entry` has the size that the API needs, and the snapshot handle is closed.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return list;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snapshot, &mut entry);
        while more != 0 {
            let end = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
            list.insert(entry.th32ProcessID, (entry.th32ParentProcessID, name));
            more = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
    }
    list
}

/// Each process id with its parent id and its program name, from `ps`.
#[cfg(not(windows))]
pub(crate) fn processes() -> HashMap<u32, (u32, String)> {
    let Ok(output) = Command::new("ps").args(["-axo", "pid=,ppid=,comm="]).stdin(Stdio::null()).output() else {
        return HashMap::new();
    };
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let pid = parts.next()?.parse().ok()?;
            let parent = parts.next()?.parse().ok()?;
            let command = parts.collect::<Vec<_>>().join(" ");
            let name = Path::new(&command).file_name()?.to_string_lossy().to_string();
            Some((pid, (parent, name)))
        })
        .collect()
}

/// Ends the process `pid`. On other systems the host gets an interrupt, so its own handler ends
/// its terminals.
#[cfg(windows)]
fn end_process(pid: u32, _host: bool) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
    // SAFETY: the handle is checked and closed.
    unsafe {
        let process = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if !process.is_null() {
            TerminateProcess(process, 1);
            CloseHandle(process);
        }
    }
}

#[cfg(not(windows))]
fn end_process(pid: u32, host: bool) {
    let signal = if host { "-INT" } else { "-TERM" };
    let _ = Command::new("kill").args([signal, &pid.to_string()]).stdin(Stdio::null()).stderr(Stdio::null()).status();
}

/// The program of the host: `dispatch-host` next to this program.
pub(crate) fn host_program() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(err)?;
    let dir = exe.parent().ok_or("the folder of Dispatch is not known")?;
    let program = dir.join(format!("dispatch-host{}", std::env::consts::EXE_SUFFIX));
    if program.is_file() { Ok(program) } else { Err(format!("{} is missing", program.display())) }
}

/// The last lines of the host log.
fn log_tail(dir: &Path) -> String {
    let text = fs::read_to_string(dir.join(LOG_FILE)).unwrap_or_default();
    tail(&text, 20, 2000)
}

fn tail(text: &str, lines: usize, max: usize) -> String {
    let all: Vec<&str> = text.lines().collect();
    let joined = all[all.len().saturating_sub(lines)..].join("\n");
    match joined.char_indices().rev().nth(max.saturating_sub(1)) {
        Some((start, _)) if joined.len() > max => joined[start..].to_string(),
        _ => joined,
    }
}

/// The key in the file `name` of the data folder: 64 hex characters, else `None`.
fn read_key_file(dir: &Path, name: &str) -> Option<String> {
    let key = fs::read_to_string(dir.join(name)).ok()?.trim().to_string();
    (key.len() == 64 && key.chars().all(|c| c.is_ascii_hexdigit())).then_some(key)
}

fn read_key(dir: &Path) -> Option<String> {
    read_key_file(dir, KEY_FILE)
}

/// Writes a new phone key: 32 random bytes as 64 hex characters. A running host reads the file at
/// each hello and each phone call, so the old key ends without a restart.
fn new_phone_key_in(dir: &Path) -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("no random bytes for the key: {e}"))?;
    let key: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    let path = dir.join(PHONE_KEY_FILE);
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, &key).map_err(err)?;
    fs::rename(&tmp, &path).map_err(err)?;
    Ok(key)
}

/// The phone key of the data folder; a host makes it at its start when there is none.
pub fn ensure_phone_key(dir: &Path) -> Result<String, String> {
    match read_key_file(dir, PHONE_KEY_FILE) {
        Some(key) => Ok(key),
        None => new_phone_key_in(dir),
    }
}

/// Whether `key` is the phone key now. Compares in time that does not depend on the first differing
/// byte, as `Clients::key_matches`.
pub fn phone_key_ok(dir: &Path, key: &str) -> bool {
    let Some(known) = read_key_file(dir, PHONE_KEY_FILE) else { return false };
    let (a, b) = (known.as_bytes(), key.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |diff, (x, y)| diff | (x ^ y)) == 0
}

/// The command of the sign-in entry: this program starts the host and ends.
fn run_command(exe: &Path, dir: &Path, port: u16) -> String {
    format!("\"{}\" --start-host --data-dir \"{}\" --port {}", exe.display(), dir.display(), port)
}

/// The name of the sign-in entry: the identifier, which is the name of the data folder.
#[cfg_attr(not(windows), allow(dead_code))]
fn run_name(dir: &Path) -> Result<String, String> {
    dir.file_name().map(|name| name.to_string_lossy().to_string()).ok_or("the data folder has no name".into())
}

#[cfg(windows)]
fn autostart_on(dir: &Path) -> Option<bool> {
    use winreg::enums::HKEY_CURRENT_USER;
    let name = run_name(dir).ok()?;
    let key = winreg::RegKey::predef(HKEY_CURRENT_USER).open_subkey(RUN_KEY).ok();
    Some(key.is_some_and(|key| key.get_value::<String, _>(&name).is_ok()))
}

#[cfg(not(windows))]
fn autostart_on(_dir: &Path) -> Option<bool> {
    None
}

/// The state of the host of the data folder `dir`.
fn status_in(dir: &Path) -> HostRun {
    let file = read_host_file(dir).filter(|file| alive_host(file.pid));
    let (phone_pin_set, phone_pin_locked) = phonepin::status(dir);
    HostRun {
        running: file.is_some(),
        pid: file.as_ref().map(|file| file.pid),
        port: file.as_ref().map(|file| file.port),
        addresses: file.as_ref().map(|file| file.addresses.clone()).unwrap_or_default(),
        version: file.as_ref().map(|file| file.version.clone()),
        key: read_key(dir),
        phone_key: read_key_file(dir, PHONE_KEY_FILE),
        phone_pin_set,
        phone_pin_locked,
        autostart: autostart_on(dir),
        log_tail: log_tail(dir),
    }
}

/// Who starts the host. The header line of each start in the host log names it.
#[derive(Clone, Copy)]
enum StartBy {
    SignIn,
    Window,
    Update,
}

impl StartBy {
    fn name(self) -> &'static str {
        match self {
            StartBy::SignIn => "sign-in",
            StartBy::Window => "window",
            StartBy::Update => "update",
        }
    }
}

/// Opens the host log for one more start and writes its header line. The log keeps the lines of
/// the earlier starts, so a failed sign-in start stays readable after a later start; above
/// `LOG_MAX` it starts new. A run before without an end line gets a `--- before` line first
/// (`endlog::open`); `start_in` already refused a host that still runs.
fn open_log(dir: &Path, by: StartBy) -> Result<fs::File, String> {
    endlog::open(dir, LOG_FILE, endlog::HOST_ALIVE, &format!("by {}", by.name()), None, &|_| false)
}

/// Starts the host of the data folder `dir` on `port`. With `wait` this waits until the host
/// listens and gives the end of its log when it stopped first.
fn start_in(dir: &Path, port: u16, by: StartBy, wait: bool) -> Result<u32, String> {
    if let Some(pid) = running_host(dir) {
        return Err(format!("a host already runs (process {pid})"));
    }
    let program = host_program()?;
    fs::create_dir_all(dir).map_err(err)?;
    let log = open_log(dir, by)?;
    let mut command = Command::new(&program);
    command.arg("--data-dir").arg(dir).args(["--port", &port.to_string()]);
    command.stdin(Stdio::null()).stdout(log.try_clone().map_err(err)?).stderr(log).no_window();
    let mut child = command.spawn().map_err(|e| format!("could not start {}: {e}", program.display()))?;
    let pid = child.id();
    if !wait {
        return Ok(pid);
    }
    let end = Instant::now() + START_WAIT;
    loop {
        if read_host_file(dir).is_some_and(|file| file.pid == pid) {
            return Ok(pid);
        }
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!("the host stopped ({status}): {}", log_tail(dir)));
        }
        if Instant::now() > end {
            return Err(format!("the host did not listen within {} s: {}", START_WAIT.as_secs(), log_tail(dir)));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Stops the host of the data folder `dir` and every process it started. Gives its port when one ran.
/// The host log gets the end line with `cause`: on Windows the host ends by `TerminateProcess`, so
/// it cannot write that line itself.
fn stop_in(dir: &Path, cause: &str) -> Result<Option<u16>, String> {
    let Some(file) = read_host_file(dir) else { return Ok(None) };
    if !alive_host(file.pid) {
        remove_host_file(dir);
        return Ok(None);
    }
    let before = processes();
    let parents: HashMap<u32, u32> = before.iter().map(|(&pid, (parent, _))| (pid, *parent)).collect();
    let children: Vec<(u32, String)> = before
        .iter()
        .filter(|&(&pid, _)| pid != file.pid && info::is_descendant(&parents, pid, file.pid))
        .map(|(&pid, (_, name))| (pid, name.clone()))
        .collect();
    end_process(file.pid, true);
    let end = Instant::now() + STOP_WAIT;
    while alive_host(file.pid) {
        if Instant::now() > end {
            return Err(format!("the host (process {}) did not end", file.pid));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = endlog::append(dir, LOG_FILE, &endlog::end_line(endlog::now(), &format!("the window: {cause}")));
    // The shells and their console hosts outlive a host that was ended from outside.
    let now = processes();
    for (pid, name) in children {
        if now.get(&pid).is_some_and(|(_, current)| *current == name) {
            end_process(pid, false);
        }
    }
    remove_host_file(dir);
    Ok(Some(file.port))
}

/// The state of the host of this computer.
pub fn host_run_status(core: &Core) -> HostRun {
    match core.app_data_dir() {
        Ok(dir) => status_in(&dir),
        Err(_) => HostRun::default(),
    }
}

/// Starts the host on `port` (default 7470) and waits until it listens.
pub fn host_run_start(core: &Core, port: Option<u16>) -> Result<HostRun, String> {
    let dir = core.app_data_dir()?;
    start_in(&dir, port.unwrap_or(DEFAULT_PORT), StartBy::Window, true)?;
    Ok(status_in(&dir))
}

/// Stops the host and its terminals.
pub fn host_run_stop(core: &Core) -> Result<HostRun, String> {
    let dir = core.app_data_dir()?;
    stop_in(&dir, "Stop")?;
    Ok(status_in(&dir))
}

/// Stops the host, removes its key and starts it again with a new key (user decision 3). The host
/// keeps its port; `port` counts when no host ran.
pub fn host_run_new_key(core: &Core, port: Option<u16>) -> Result<HostRun, String> {
    let dir = core.app_data_dir()?;
    let ran = stop_in(&dir, "new key")?;
    match fs::remove_file(dir.join(KEY_FILE)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(err(e)),
        _ => {}
    }
    start_in(&dir, ran.or(port).unwrap_or(DEFAULT_PORT), StartBy::Window, true)?;
    Ok(status_in(&dir))
}

/// Gives the phone page a new key. The host keeps running with its terminals; the old key fails at
/// its next call.
pub fn host_run_new_phone_key(core: &Core) -> Result<HostRun, String> {
    let dir = core.app_data_dir()?;
    new_phone_key_in(&dir)?;
    Ok(status_in(&dir))
}

/// Sets the PIN of the phone page (ticket a-pin-unlocks-the-phone-page). The host reads the file at
/// each phone call, so the phone needs the new PIN at once, and the lock ends.
pub fn host_run_set_phone_pin(core: &Core, pin: &str) -> Result<HostRun, String> {
    let dir = core.app_data_dir()?;
    phonepin::set(&dir, pin)?;
    Ok(status_in(&dir))
}

/// Unlocks the phone after 5 wrong PINs; the PIN stays.
pub fn host_run_unlock_phone(core: &Core) -> Result<HostRun, String> {
    let dir = core.app_data_dir()?;
    phonepin::unlock(&dir)?;
    Ok(status_in(&dir))
}

/// Writes or removes the entry that starts the host at each Windows sign-in (user decision 1).
#[cfg(windows)]
pub fn host_run_autostart(core: &Core, on: bool, port: Option<u16>) -> Result<HostRun, String> {
    use winreg::enums::HKEY_CURRENT_USER;
    let dir = core.app_data_dir()?;
    let name = run_name(&dir)?;
    let (key, _) = winreg::RegKey::predef(HKEY_CURRENT_USER).create_subkey(RUN_KEY).map_err(err)?;
    if on {
        let exe = std::env::current_exe().map_err(err)?;
        key.set_value(&name, &run_command(&exe, &dir, port.unwrap_or(DEFAULT_PORT))).map_err(err)?;
    } else {
        match key.delete_value(&name) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(err(e)),
            _ => {}
        }
    }
    Ok(status_in(&dir))
}

#[cfg(not(windows))]
pub fn host_run_autostart(_core: &Core, _on: bool, _port: Option<u16>) -> Result<HostRun, String> {
    Err("start at sign-in is a Windows feature".into())
}

/// `dispatch --start-host --data-dir <folder> --port <port>`: the start of the sign-in entry. It
/// starts the host, which listens on 127.0.0.1 at once and adds the Tailscale address when Tailscale
/// has one, and gives the exit code of this program.
pub fn start_from_args(args: &[String]) -> i32 {
    let mut dir = None;
    let mut port = DEFAULT_PORT;
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match (arg.as_str(), args.next()) {
            ("--data-dir", Some(value)) => dir = Some(PathBuf::from(value)),
            ("--port", Some(value)) => match value.parse() {
                Ok(value) => port = value,
                Err(_) => return 2,
            },
            _ => return 2,
        }
    }
    let Some(dir) = dir else { return 2 };
    match start_in(&dir, port, StartBy::SignIn, false) {
        Ok(_) => 0,
        Err(_) => 1,
    }
}

/// Before the installer runs: a host of this computer stops, because the installer cannot replace
/// a running program, and a marker keeps its port for the next start of the app.
pub fn stop_for_update(core: &Core) -> Result<(), String> {
    let dir = core.app_data_dir()?;
    let Some(file) = read_host_file(&dir).filter(|file| alive_host(file.pid)) else { return Ok(()) };
    fs::write(dir.join(AFTER_UPDATE), file.port.to_string()).map_err(err)?;
    stop_in(&dir, "update").map(|_| ())
}

/// At the start of the app: the host that the update stopped starts again.
pub fn resume_after_update(core: &Core) -> Result<(), String> {
    let dir = core.app_data_dir()?;
    let marker = dir.join(AFTER_UPDATE);
    let Ok(text) = fs::read_to_string(&marker) else { return Ok(()) };
    let port = text.trim().parse().unwrap_or(DEFAULT_PORT);
    fs::remove_file(&marker).map_err(err)?;
    start_in(&dir, port, StartBy::Update, false).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::io::Write;

    use crate::core::endlog::LOG_MAX;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("dispatch-hostrun-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_new_phone_key_ends_the_old_one() {
        let dir = scratch("phone-key");
        assert!(!phone_key_ok(&dir, ""), "no file: no key counts");
        let old = ensure_phone_key(&dir).unwrap();
        assert_eq!(old.len(), 64);
        assert_eq!(ensure_phone_key(&dir).unwrap(), old, "the key stays over a restart of the host");
        assert!(phone_key_ok(&dir, &old));
        assert!(!phone_key_ok(&dir, &old[..63]) && !phone_key_ok(&dir, ""));
        assert_eq!(status_in(&dir).phone_key.as_deref(), Some(old.as_str()));
        let new = new_phone_key_in(&dir).unwrap();
        assert_ne!(new, old);
        assert!(phone_key_ok(&dir, &new));
        assert!(!phone_key_ok(&dir, &old), "the old key fails at its next use");
        assert!(!dir.join("phone-key.tmp").exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_sign_in_command() {
        let command = run_command(Path::new("C:/apps/Dispatch/dispatch.exe"), Path::new("C:/data/com.example.app"), 7471);
        assert_eq!(command, "\"C:/apps/Dispatch/dispatch.exe\" --start-host --data-dir \"C:/data/com.example.app\" --port 7471");
        assert_eq!(run_name(Path::new("C:/data/com.example.app")).unwrap(), "com.example.app");
    }

    #[test]
    fn a_host_file_of_an_ended_process_is_not_running() {
        let dir = scratch("dead");
        // This test process runs, but it is not a dispatch-host.
        write_host_file(&dir, 7471, &["127.0.0.1:7471".into()], "0.0.0").unwrap();
        assert_eq!(read_host_file(&dir).unwrap().pid, std::process::id());
        assert!(running_host(&dir).is_none());
        let status = status_in(&dir);
        assert!(!status.running && status.pid.is_none());
        assert_eq!(stop_in(&dir, "Stop").unwrap(), None);
        assert!(!dir.join(HOST_FILE).exists(), "the stale file is gone");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn each_start_keeps_the_log_of_the_earlier_starts() {
        let dir = scratch("log");
        drop(open_log(&dir, StartBy::SignIn).unwrap());
        fs::OpenOptions::new().append(true).open(dir.join(LOG_FILE)).unwrap().write_all(b"no address
").unwrap();
        drop(open_log(&dir, StartBy::Window).unwrap());
        let text = fs::read_to_string(dir.join(LOG_FILE)).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 4, "{text}");
        assert!(lines[0].starts_with("--- start ") && lines[0].ends_with(" by sign-in"), "{text}");
        assert_eq!(lines[1], "no address");
        // The first host wrote no end line: the next start says so.
        assert!(lines[2].starts_with("--- before ") && lines[2].contains(" ended without an end line; last alive "), "{text}");
        assert!(lines[3].ends_with(" by window"), "{text}");
        // An end line of a stop: the next start writes no before line.
        endlog::append(&dir, LOG_FILE, &endlog::end_line(endlog::now(), "the window: Stop")).unwrap();
        drop(open_log(&dir, StartBy::Window).unwrap());
        let text = fs::read_to_string(dir.join(LOG_FILE)).unwrap();
        assert_eq!(text.lines().count(), 6, "{text}");
        assert!(!text.lines().nth(5).unwrap().starts_with("--- before "), "{text}");
        // A log above the limit starts new.
        fs::write(dir.join(LOG_FILE), vec![b'x'; LOG_MAX as usize + 1]).unwrap();
        drop(open_log(&dir, StartBy::Update).unwrap());
        let text = fs::read_to_string(dir.join(LOG_FILE)).unwrap();
        assert!(text.starts_with("--- start ") && text.trim_end().ends_with(" by update") && text.lines().count() == 1, "{text}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_tail_of_a_log() {
        let text: String = (1..=30).map(|n| format!("line {n}\n")).collect();
        let last = tail(&text, 3, 1000);
        assert_eq!(last, "line 28\nline 29\nline 30");
        assert_eq!(tail(&text, 3, 7), "line 30");
        assert_eq!(tail("", 3, 10), "");
    }

    #[test]
    fn the_start_arguments() {
        assert_eq!(start_from_args(&["--port".into(), "x".into()]), 2);
        assert_eq!(start_from_args(&["--port".into(), "7471".into()]), 2, "no data folder");
        assert_eq!(start_from_args(&["--other".into()]), 2);
    }
}
