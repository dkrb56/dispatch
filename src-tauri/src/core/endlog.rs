//! The end lines of the window (`app.log`) and of the host (`host.log`): each start writes a start
//! line, each end that the process sees writes `--- end <time> by <cause>`, and the next start
//! writes `--- before <time>: ...` for a run that ended without an end line (a forced end, a crash,
//! a Windows shutdown), with the last time that the run was alive. Each running process writes that
//! time into a small file (`app.alive`, `host.alive`) once a minute.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::core::{err, tickets};

/// The log of the window, next to the host log in the same data folder.
pub const APP_LOG: &str = "app.log";
/// The last time that the window was alive: `<millis> <process id>`.
pub const APP_ALIVE: &str = "app.alive";
/// The last time that the host was alive: `<millis> <process id>`.
pub const HOST_ALIVE: &str = "host.alive";
/// Above this size a log starts new at the next start; else each start appends.
pub const LOG_MAX: u64 = 256 * 1024;
/// How often a running process writes its alive file.
const ALIVE_EVERY: Duration = Duration::from_secs(60);

/// The time now in milliseconds since 1970.
pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64)
}

/// The line of an end that the process sees.
pub fn end_line(at: u64, cause: &str) -> String {
    format!("--- end {} by {}", tickets::iso(at), one_line(cause))
}

/// The line that the update writes before the installer closes the app.
pub fn update_line(at: u64, version: &str) -> String {
    format!("--- update {} to {}: the installer closes the app", tickets::iso(at), version)
}

/// The line of a panic. In a release build the process ends after it.
pub fn panic_line(at: u64, text: &str) -> String {
    format!("--- panic {}: {}", tickets::iso(at), one_line(text))
}

/// The start line of the window: its version and its process id.
pub fn window_start(version: &str, pid: u32) -> String {
    format!("of the window, version {version}, process {pid}")
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The time of a log line `--- <word> <time> ...`, as written by `tickets::iso`.
fn line_time(line: &str) -> Option<&str> {
    line.strip_prefix("--- ")?.split(' ').nth(1).map(|time| time.trim_end_matches(':'))
}

/// The value after `, <name> ` in a start line, up to the next comma.
fn field<'a>(line: &'a str, name: &str) -> Option<&'a str> {
    let start = line.find(&format!(", {name} "))? + name.len() + 3;
    Some(line[start..].split(',').next().unwrap_or("").trim())
}

/// The alive file: the time in milliseconds and the process id.
fn parse_alive(text: &str) -> Option<(u64, u32)> {
    let mut parts = text.split_whitespace();
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

/// What the next start knows about the run before.
pub struct Before<'a> {
    /// The time of this start.
    pub now: u64,
    /// The alive file: its time and its process id.
    pub alive: Option<(u64, u32)>,
    /// The version of this start, for the window.
    pub version: Option<&'a str>,
    /// When Windows started (now minus the time since the start of Windows).
    pub boot: Option<u64>,
    /// Whether the process `pid` still runs as the same program.
    pub still_runs: &'a dyn Fn(u32) -> bool,
}

/// The verdict of the run before.
#[derive(Debug, PartialEq)]
pub struct Verdict {
    /// The `--- before` line.
    pub line: String,
    /// The run before wrote its end line: the line is needed only when the log starts new.
    pub known: bool,
}

/// The verdict of the run before from the text of its log: `None` when the log has no start line.
pub fn verdict(text: &str, before: &Before) -> Option<Verdict> {
    let lines: Vec<&str> = text.lines().collect();
    let start_at = lines.iter().rposition(|line| line.starts_with("--- start "))?;
    let start = lines[start_at];
    let after = &lines[start_at + 1..];
    let head = format!("--- before {}:", tickets::iso(before.now));
    if let Some(end) = after.iter().rev().find(|line| line.starts_with("--- end ")) {
        return Some(Verdict { line: format!("{head} the last run ended: {}", &end[4..]), known: true });
    }
    let started = line_time(start).unwrap_or("?");
    let start_pid = field(start, "process").and_then(|pid| pid.parse::<u32>().ok());
    // The alive file of this run: written after its start, by its process.
    let alive = before.alive.filter(|&(at, pid)| {
        tickets::iso(at).as_str() >= started && start_pid.is_none_or(|start_pid| start_pid == pid)
    });
    let pid = start_pid.or(alive.map(|(_, pid)| pid));
    if let Some(pid) = pid.filter(|&pid| pid != std::process::id() && (before.still_runs)(pid)) {
        return Some(Verdict { line: format!("{head} another window still runs (process {pid})"), known: true });
    }
    let version = field(start, "version");
    let mut run = match pid {
        Some(pid) => format!("the run of process {pid}"),
        None => "the run".to_string(),
    };
    run.push_str(&format!(" (started {started}"));
    if let Some(version) = version {
        run.push_str(&format!(", version {version}"));
    }
    run.push(')');
    let cause = if let Some(update) = after.iter().rev().find(|line| line.starts_with("--- update ")) {
        format!("ended by the update ({})", &update[4..])
    } else if let Some(panic) = after.iter().rev().find(|line| line.starts_with("--- panic ")) {
        format!("ended after a program error ({})", &panic[4..])
    } else {
        "ended without an end line".to_string()
    };
    let mut line = format!("{head} {run} {cause}; last alive ");
    match alive {
        Some((at, _)) => line.push_str(&tickets::iso(at)),
        None => line.push_str("unknown"),
    }
    if let (Some(old), Some(new)) = (version, before.version) {
        if old != new {
            line.push_str(&format!("; the version changed from {old} to {new}"));
        }
    }
    let last = alive.map(|(at, _)| tickets::iso(at)).unwrap_or_else(|| started.to_string());
    if let Some(boot) = before.boot.filter(|&boot| tickets::iso(boot) > last) {
        line.push_str(&format!("; Windows started {}", tickets::iso(boot)));
    }
    Some(Verdict { line, known: false })
}

/// When Windows started.
#[cfg(windows)]
fn boot_time(now: u64) -> Option<u64> {
    // SAFETY: a plain call without arguments.
    let up = unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount64() };
    now.checked_sub(up)
}

#[cfg(not(windows))]
fn boot_time(_now: u64) -> Option<u64> {
    None
}

/// Opens the log `log` of the data folder `dir` for one more start: the verdict of the run before
/// when it ended without an end line or when the log starts new above `LOG_MAX`, then the line
/// `--- start <time> <start>`.
pub fn open(dir: &Path, log: &str, alive: &str, start: &str, version: Option<&str>, still_runs: &dyn Fn(u32) -> bool) -> Result<fs::File, String> {
    let path = dir.join(log);
    let bytes = fs::read(&path).unwrap_or_default();
    let big = bytes.len() as u64 > LOG_MAX;
    let now = now();
    let alive = fs::read_to_string(dir.join(alive)).ok().and_then(|text| parse_alive(&text));
    let before = Before { now, alive, version, boot: boot_time(now), still_runs };
    let verdict = verdict(&String::from_utf8_lossy(&bytes), &before);
    let mut file = fs::OpenOptions::new().create(true).write(true).append(!big).truncate(big).open(&path).map_err(err)?;
    if let Some(verdict) = verdict.filter(|verdict| !verdict.known || big) {
        writeln!(file, "{}", verdict.line).map_err(err)?;
    }
    writeln!(file, "--- start {} {}", tickets::iso(now), start).map_err(err)?;
    Ok(file)
}

/// Appends one line to the log `log` of the data folder `dir`.
pub fn append(dir: &Path, log: &str, line: &str) -> Result<(), String> {
    let mut file = fs::OpenOptions::new().create(true).append(true).open(dir.join(log)).map_err(err)?;
    writeln!(file, "{line}").map_err(err)
}

/// Writes the alive file `name` of the data folder `dir` now and then once a minute.
pub fn start_alive(dir: PathBuf, name: &'static str) {
    let pid = std::process::id();
    let _ = std::thread::Builder::new().name("alive".into()).spawn(move || loop {
        let _ = fs::write(dir.join(name), format!("{} {pid}", now()));
        std::thread::sleep(ALIVE_EVERY);
    });
}

/// Writes a panic line, into the log file `log` or else to stderr, then runs the earlier hook.
pub fn set_panic_hook(log: Option<PathBuf>) {
    let earlier = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let place = info.location().map(|place| format!(" at {}:{}", place.file(), place.line())).unwrap_or_default();
        let text = info
            .payload()
            .downcast_ref::<&str>()
            .map(|text| text.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "a panic".into());
        let line = panic_line(now(), &format!("{text}{place}"));
        match &log {
            Some(path) => {
                if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(path) {
                    let _ = writeln!(file, "{line}");
                }
            }
            None => eprintln!("{line}"),
        }
        earlier(info);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    const START: u64 = 1_765_484_820_000; // 2025-12-11T20:27:00.000Z
    const MINUTE: u64 = 60_000;

    fn never(_: u32) -> bool {
        false
    }

    fn before(alive: Option<(u64, u32)>) -> Before<'static> {
        Before { now: START + 60 * MINUTE, alive, version: Some("0.2.15"), boot: None, still_runs: &never }
    }

    fn window_log(lines: &[String]) -> String {
        let mut text = format!("--- start {} {}\n", tickets::iso(START), window_start("0.2.15", 4242));
        for line in lines {
            text.push_str(line);
            text.push('\n');
        }
        text
    }

    #[test]
    fn the_line_formats() {
        assert_eq!(end_line(START, "the user: window closed"), "--- end 2025-12-11T20:27:00.000Z by the user: window closed");
        assert_eq!(end_line(START, "an error: a\nb"), "--- end 2025-12-11T20:27:00.000Z by an error: a b");
        assert_eq!(update_line(START, "0.2.16"), "--- update 2025-12-11T20:27:00.000Z to 0.2.16: the installer closes the app");
        assert_eq!(panic_line(START, "boom\n at x"), "--- panic 2025-12-11T20:27:00.000Z: boom at x");
        let start = format!("--- start {} {}", tickets::iso(START), window_start("0.2.15", 4242));
        assert_eq!(start, "--- start 2025-12-11T20:27:00.000Z of the window, version 0.2.15, process 4242");
        assert_eq!(field(&start, "version"), Some("0.2.15"));
        assert_eq!(field(&start, "process"), Some("4242"));
        assert_eq!(line_time(&start), Some("2025-12-11T20:27:00.000Z"));
        assert_eq!(parse_alive("1765484820000 4242"), Some((START, 4242)));
        assert_eq!(parse_alive("x"), None);
    }

    #[test]
    fn an_end_line_is_a_known_end() {
        let text = window_log(&[end_line(START + MINUTE, "a restart")]);
        let verdict = verdict(&text, &before(None)).unwrap();
        assert!(verdict.known);
        assert_eq!(verdict.line, "--- before 2025-12-11T21:27:00.000Z: the last run ended: end 2025-12-11T20:28:00.000Z by a restart");
        assert_eq!(super::verdict("", &before(None)), None, "no start line: no verdict");
    }

    #[test]
    fn no_end_line_names_the_last_alive_time() {
        let text = window_log(&["some text".into()]);
        let verdict = verdict(&text, &before(Some((START + 14 * MINUTE, 4242)))).unwrap();
        assert!(!verdict.known);
        assert_eq!(
            verdict.line,
            "--- before 2025-12-11T21:27:00.000Z: the run of process 4242 (started 2025-12-11T20:27:00.000Z, version 0.2.15) ended without an end line; last alive 2025-12-11T20:41:00.000Z"
        );
        // The alive file of another process or of an older run does not count.
        let other = super::verdict(&text, &before(Some((START + MINUTE, 7)))).unwrap();
        assert!(other.line.ends_with("; last alive unknown"), "{}", other.line);
        let older = super::verdict(&text, &before(Some((START - MINUTE, 4242)))).unwrap();
        assert!(older.line.ends_with("; last alive unknown"), "{}", older.line);
    }

    #[test]
    fn the_update_and_the_panic_name_the_cause() {
        let text = window_log(&[update_line(START + MINUTE, "0.2.16")]);
        let verdict = verdict(&text, &before(Some((START + MINUTE, 4242)))).unwrap();
        assert!(!verdict.known);
        assert!(
            verdict.line.contains("ended by the update (update 2025-12-11T20:28:00.000Z to 0.2.16: the installer closes the app); last alive 2025-12-11T20:28:00.000Z"),
            "{}",
            verdict.line
        );
        let text = window_log(&[panic_line(START + MINUTE, "boom")]);
        let verdict = super::verdict(&text, &before(None)).unwrap();
        assert!(verdict.line.contains("ended after a program error (panic 2025-12-11T20:28:00.000Z: boom)"), "{}", verdict.line);
    }

    #[test]
    fn a_new_version_a_windows_start_and_a_running_window() {
        let text = window_log(&[]);
        let mut next = before(Some((START + MINUTE, 4242)));
        next.version = Some("0.2.16");
        next.boot = Some(START + 5 * MINUTE);
        let line = verdict(&text, &next).unwrap().line;
        assert!(line.ends_with("; last alive 2025-12-11T20:28:00.000Z; the version changed from 0.2.15 to 0.2.16; Windows started 2025-12-11T20:32:00.000Z"), "{line}");
        // Windows started before the last alive time: no Windows start in the line.
        next.boot = Some(START - MINUTE);
        assert!(!verdict(&text, &next).unwrap().line.contains("Windows started"));
        let runs = |pid: u32| pid == 4242;
        next.still_runs = &runs;
        let verdict = verdict(&text, &next).unwrap();
        assert_eq!(verdict.line, "--- before 2025-12-11T21:27:00.000Z: another window still runs (process 4242)");
        assert!(verdict.known);
    }

    #[test]
    fn a_host_start_without_a_process_id() {
        let text = format!("--- start {} by window\nlistening\n", tickets::iso(START));
        let line = verdict(&text, &before(Some((START + 2 * MINUTE, 99)))).unwrap().line;
        assert!(line.contains(": the run of process 99 (started 2025-12-11T20:27:00.000Z) ended without an end line; last alive 2025-12-11T20:29:00.000Z"), "{line}");
        let line = verdict(&text, &before(None)).unwrap().line;
        assert!(line.contains(": the run (started 2025-12-11T20:27:00.000Z) ended without an end line; last alive unknown"), "{line}");
    }

    #[test]
    fn the_size_rule_keeps_the_cause_of_the_last_end() {
        let dir = std::env::temp_dir().join(format!("dispatch-endlog-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let start = window_start("0.2.15", 1);
        // Below the limit a known end writes no before line.
        drop(open(&dir, APP_LOG, APP_ALIVE, &start, Some("0.2.15"), &never).unwrap());
        append(&dir, APP_LOG, &end_line(now(), "the user: window closed")).unwrap();
        drop(open(&dir, APP_LOG, APP_ALIVE, &start, Some("0.2.15"), &never).unwrap());
        let text = fs::read_to_string(dir.join(APP_LOG)).unwrap();
        assert_eq!(text.lines().count(), 3, "{text}");
        assert!(!text.contains("--- before"), "{text}");
        // Above the limit the log starts new, and its first line keeps the last end.
        let mut big = text.clone();
        big.push_str(&"x".repeat(LOG_MAX as usize));
        big.push('\n');
        big.push_str(&end_line(now(), "a restart"));
        fs::write(dir.join(APP_LOG), big).unwrap();
        drop(open(&dir, APP_LOG, APP_ALIVE, &start, Some("0.2.15"), &never).unwrap());
        let text = fs::read_to_string(dir.join(APP_LOG)).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2, "{text}");
        assert!(lines[0].starts_with("--- before ") && lines[0].contains("the last run ended: end ") && lines[0].ends_with(" by a restart"), "{text}");
        assert!(lines[1].starts_with("--- start ") && lines[1].ends_with(&start), "{text}");
        fs::remove_dir_all(&dir).unwrap();
    }
}
