//! The sent bytes record (ticket the-host-counts-the-bytes-it-sends-to). It counts the frames and the
//! bytes that the host sends to each window, per kind: the reply of each command, the output of each
//! terminal, the task push and the other events.
//!
//! The switch is the file `sent-bytes.on` in the data folder. While it is off, a frame costs one
//! atomic read at the send site (`named`) and one atomic read and one clock read in the writer of the
//! connection (`written`); no lock and no file operation. The look for the switch file and the write of
//! `sent-bytes.txt` happen only in `written`, at most each `LOOK_EVERY` and `WRITE_EVERY`, and once
//! more when the switch file goes. A new switch file starts a new record.
//!
//! `named` counts a frame when it goes into the queue of a window and knows its kind. `written` counts
//! each frame that the writer of the connection sent. The window line of the table shows both: `bytes`
//! (written) and `named_bytes` (sum of its kinds). A gap means a send site without a count. The header
//! of the WebSocket frame (2 to 14 bytes) is not in the count; `frames` lets the reader add it.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

pub const SWITCH_FILE: &str = "sent-bytes.on";
pub const OUT_FILE: &str = "sent-bytes.txt";
/// The host looks for the switch file at most this often (milliseconds).
const LOOK_EVERY: u64 = 5_000;
/// The record writes its table at most this often while it is on (milliseconds).
const WRITE_EVERY: u64 = 5_000;
/// The longest window id and name that the record keeps.
const MAX_NAME: usize = 64;

pub const REPLY: &str = "reply";
pub const PTY_OUTPUT: &str = "pty-output";
pub const PTY_REPLAY: &str = "pty-replay";
pub const TASK_PUSH: &str = "task-push";
pub const PTY_EXIT: &str = "pty-exit";
pub const PTY_SIZE: &str = "pty-size";
pub const HELLO: &str = "hello";
pub const REFUSED: &str = "refused";

/// One name in the form of the table: no white space or control characters, at most `MAX_NAME`
/// characters, `-` when nothing is left.
fn clean(text: &str) -> String {
    let text: String = text.chars().filter(|c| !c.is_whitespace() && !c.is_control()).take(MAX_NAME).collect();
    if text.is_empty() {
        "-".to_string()
    } else {
        text
    }
}

/// The frames and bytes of one row.
#[derive(Default, Debug, Clone, PartialEq)]
struct Row {
    frames: u64,
    bytes: u64,
    max_frame: u64,
}

impl Row {
    fn add(&mut self, bytes: u64) {
        self.frames += 1;
        self.bytes += bytes;
        self.max_frame = self.max_frame.max(bytes);
    }
}

/// One record, from a switch on to its switch off. Pure: the caller gives the times.
#[derive(Debug)]
struct Record {
    started_unix_s: u64,
    start_ms: u64,
    last_ms: u64,
    /// Per window: the frames that the writer sent.
    written: BTreeMap<String, Row>,
    /// Per window, kind and name: the frames that the send sites named.
    rows: BTreeMap<(String, String, String), Row>,
}

impl Record {
    fn new(now_ms: u64, started_unix_s: u64) -> Self {
        Record { started_unix_s, start_ms: now_ms, last_ms: now_ms, written: BTreeMap::new(), rows: BTreeMap::new() }
    }

    fn named(&mut self, window: &str, kind: &str, name: &str, bytes: u64) {
        self.rows.entry((clean(window), kind.to_string(), clean(name))).or_default().add(bytes);
    }

    fn written(&mut self, window: &str, bytes: u64) {
        self.written.entry(clean(window)).or_default().add(bytes);
    }

    /// The table of the record, as `sent-bytes.txt` holds it. `state`: `on` or `ended`.
    fn table(&self, version: &str, pid: u32, state: &str) -> String {
        let seconds = self.last_ms.saturating_sub(self.start_ms) as f64 / 1000.0;
        let frames: u64 = self.written.values().map(|row| row.frames).sum();
        let bytes: u64 = self.written.values().map(|row| row.bytes).sum();
        let named_bytes: u64 = self.rows.values().map(|row| row.bytes).sum();
        let mut text = format!(
            "host_version: {version}\nprocess_id: {pid}\nstate: {state}\nstarted_unix_s: {}\nseconds: {seconds:.1}\nframes: {frames}\nbytes: {bytes}\nnamed_bytes: {named_bytes}\n\n## Kinds\n",
            self.started_unix_s
        );
        let mut kinds: BTreeMap<&str, Row> = BTreeMap::new();
        for ((_, kind, _), row) in &self.rows {
            let sum = kinds.entry(kind.as_str()).or_default();
            sum.frames += row.frames;
            sum.bytes += row.bytes;
            sum.max_frame = sum.max_frame.max(row.max_frame);
        }
        let mut kinds: Vec<(&str, Row)> = kinds.into_iter().collect();
        kinds.sort_by(|a, b| b.1.bytes.cmp(&a.1.bytes).then_with(|| a.0.cmp(b.0)));
        for (kind, row) in kinds {
            let per_s = if seconds > 0.0 { format!("{:.0}", row.bytes as f64 / seconds) } else { "-".to_string() };
            let share = if named_bytes > 0 { format!("{:.1}", row.bytes as f64 * 100.0 / named_bytes as f64) } else { "-".to_string() };
            text.push_str(&format!("kind={kind} frames={} bytes={} bytes_per_s={per_s} share={share}%\n", row.frames, row.bytes));
        }
        text.push_str("\n## Windows\n");
        let mut named_per_window: BTreeMap<&str, u64> = BTreeMap::new();
        for ((window, _, _), row) in &self.rows {
            *named_per_window.entry(window.as_str()).or_default() += row.bytes;
        }
        let windows: BTreeSet<&str> = self.written.keys().map(String::as_str).chain(named_per_window.keys().copied()).collect();
        let mut windows: Vec<(&str, Row, u64)> = windows
            .into_iter()
            .map(|window| (window, self.written.get(window).cloned().unwrap_or_default(), named_per_window.get(window).copied().unwrap_or(0)))
            .collect();
        windows.sort_by(|a, b| b.1.bytes.cmp(&a.1.bytes).then_with(|| a.0.cmp(b.0)));
        for (window, row, named) in windows {
            text.push_str(&format!("window={window} frames={} bytes={} named_bytes={named}\n", row.frames, row.bytes));
        }
        text.push_str("\n## Rows\n");
        let mut rows: Vec<(&(String, String, String), &Row)> = self.rows.iter().collect();
        rows.sort_by(|a, b| b.1.bytes.cmp(&a.1.bytes).then_with(|| a.0.cmp(b.0)));
        for ((window, kind, name), row) in rows {
            text.push_str(&format!("window={window} kind={kind} name={name} frames={} bytes={} max_frame={}\n", row.frames, row.bytes, row.max_frame));
        }
        text
    }
}

/// The state of the switch and the record. Pure: the caller does the look and the write.
#[derive(Debug, Default)]
struct Live {
    record: Option<Record>,
    next_look_ms: u64,
    last_write_ms: u64,
}

impl Live {
    fn look_due(&self, now_ms: u64) -> bool {
        now_ms >= self.next_look_ms
    }

    /// One event at a frame. `switch`: the result of the look, `None` when no look was due. Gives the
    /// table to write, if any. `frame`: the window and the bytes of the frame that the writer sent; the
    /// record counts it before it builds a table, so the table holds this frame.
    fn touch(&mut self, switch: Option<bool>, frame: Option<(&str, u64)>, now_ms: u64, unix_s: u64, version: &str, pid: u32) -> Option<String> {
        if switch.is_some() {
            self.next_look_ms = now_ms + LOOK_EVERY;
        }
        if let (Some(true), false) = (switch, self.record.is_some()) {
            self.record = Some(Record::new(now_ms, unix_s));
            self.last_write_ms = now_ms;
        }
        if let (Some(record), Some((window, bytes))) = (self.record.as_mut(), frame) {
            record.written(window, bytes);
        }
        match (switch, self.record.is_some()) {
            (Some(false), true) => {
                let mut record = self.record.take()?;
                record.last_ms = record.last_ms.max(now_ms);
                Some(record.table(version, pid, "ended"))
            }
            (_, true) if now_ms.saturating_sub(self.last_write_ms) >= WRITE_EVERY => {
                self.last_write_ms = now_ms;
                let record = self.record.as_mut()?;
                record.last_ms = record.last_ms.max(now_ms);
                Some(record.table(version, pid, "on"))
            }
            _ => None,
        }
    }
}

static LIVE: Mutex<Live> = Mutex::new(Live { record: None, next_look_ms: 0, last_write_ms: 0 });
/// The time of the next look while the switch is off; 0 while it is on, so each frame takes the lock.
static NEXT_LOOK: AtomicU64 = AtomicU64::new(0);
/// Whether a record runs: the send sites count only then.
static ON: AtomicBool = AtomicBool::new(false);
static CLOCK: OnceLock<Instant> = OnceLock::new();
static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

fn now_ms() -> u64 {
    CLOCK.get_or_init(Instant::now).elapsed().as_millis() as u64
}

/// Tells the record the data folder. Before this, the record counts nothing.
pub fn start(data_dir: PathBuf) {
    let _ = DATA_DIR.set(data_dir);
}

/// Counts one frame of a known kind for `window`, when the record is on. It runs while the caller holds
/// other locks, so it takes only the lock of the record, and does no look and no file operation.
pub fn named(window: &str, kind: &str, name: &str, bytes: usize) {
    if !ON.load(Ordering::Relaxed) {
        return;
    }
    let mut live = LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(record) = live.record.as_mut() {
        record.named(window, kind, name, bytes as u64);
    }
}

/// Counts one frame that the writer of the connection of `window` sent. This is the place of the look
/// for the switch file and of the write of the table; it runs in no other lock.
pub fn written(window: &str, bytes: usize) {
    let off_until = NEXT_LOOK.load(Ordering::Relaxed);
    if off_until != 0 && now_ms() < off_until {
        return;
    }
    let Some(data_dir) = DATA_DIR.get() else { return };
    let text = {
        let mut live = LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let now = now_ms();
        let switch = live.look_due(now).then(|| Path::new(data_dir).join(SWITCH_FILE).is_file());
        let unix_s = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_secs());
        let text = live.touch(switch, Some((window, bytes as u64)), now, unix_s, env!("CARGO_PKG_VERSION"), std::process::id());
        ON.store(live.record.is_some(), Ordering::Relaxed);
        NEXT_LOOK.store(if live.record.is_some() { 0 } else { live.next_look_ms.max(1) }, Ordering::Relaxed);
        text
    };
    if let Some(text) = text {
        if let Err(e) = std::fs::write(data_dir.join(OUT_FILE), text) {
            println!("the sent bytes record was not written: {e}");
        }
    }
}

/// The size of the running record for the memory record (ticket
/// measure-the-memory-of-the-host-and-name): its rows and its window lines.
pub fn kept_size() -> dispatch_lib::core::KeptSize {
    use dispatch_lib::core::size::text;
    use std::mem::size_of;
    let live = LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(record) = live.record.as_ref() else {
        return dispatch_lib::core::KeptSize { name: "sent_bytes", entries: 0, bytes: 0, note: "off".to_string() };
    };
    let rows: usize = record.rows.keys().map(|(window, kind, name)| text(window) + text(kind) + text(name) + 2 * size_of::<((String, String, String), Row)>()).sum();
    let written: usize = record.written.keys().map(|window| text(window) + 2 * size_of::<(String, Row)>()).sum();
    let note = format!("{} rows, {} windows", record.rows.len(), record.written.len());
    dispatch_lib::core::KeptSize { name: "sent_bytes", entries: record.rows.len() + record.written.len(), bytes: rows + written, note }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one_of_each() -> Record {
        let mut record = Record::new(0, 100);
        record.named("w1", REPLY, "task_list", 300);
        record.named("w1", REPLY, "task_list", 100);
        record.named("w1", PTY_OUTPUT, "t1", 5_000);
        record.named("w1", PTY_REPLAY, "t1", 200);
        record.named("w1", TASK_PUSH, "-", 80);
        record.named("w1", PTY_EXIT, "t1", 60);
        record.named("w1", PTY_SIZE, "t1", 50);
        record.named("w1", HELLO, "-", 120);
        record.named("w1", REFUSED, "-", 40);
        record
    }

    #[test]
    fn each_kind_has_its_own_row() {
        let record = one_of_each();
        assert_eq!(record.rows.len(), 8);
        let reply = &record.rows[&("w1".to_string(), "reply".to_string(), "task_list".to_string())];
        assert_eq!(*reply, Row { frames: 2, bytes: 400, max_frame: 300 });
        let output = &record.rows[&("w1".to_string(), "pty-output".to_string(), "t1".to_string())];
        assert_eq!(output.bytes, 5_000);
    }

    #[test]
    fn the_table_lists_the_largest_kind_first() {
        let mut record = one_of_each();
        record.written("w1", 5_950);
        record.last_ms = 10_000;
        let text = record.table("1.0.0", 7, "on");
        let kinds: Vec<&str> = text.split("## Kinds\n").nth(1).unwrap().lines().take_while(|line| !line.is_empty()).collect();
        assert!(kinds[0].starts_with("kind=pty-output frames=1 bytes=5000 "), "{kinds:?}");
        assert!(kinds[1].starts_with("kind=reply frames=2 bytes=400 "), "{kinds:?}");
        assert_eq!(kinds.len(), 8);
        assert!(text.contains("\nframes: 1\nbytes: 5950\nnamed_bytes: 5950\n"), "{text}");
    }

    #[test]
    fn the_table_has_this_exact_text() {
        let mut record = Record::new(1_000, 42);
        record.named("w1", REPLY, "task_list", 90);
        record.named("w1", HELLO, "-", 10);
        record.written("w1", 90);
        record.written("w1", 10);
        record.last_ms = 11_000;
        let expected = "host_version: 0.1.0\nprocess_id: 9\nstate: on\nstarted_unix_s: 42\nseconds: 10.0\nframes: 2\nbytes: 100\nnamed_bytes: 100\n\n\
## Kinds\n\
kind=reply frames=1 bytes=90 bytes_per_s=9 share=90.0%\n\
kind=hello frames=1 bytes=10 bytes_per_s=1 share=10.0%\n\
\n\
## Windows\n\
window=w1 frames=2 bytes=100 named_bytes=100\n\
\n\
## Rows\n\
window=w1 kind=reply name=task_list frames=1 bytes=90 max_frame=90\n\
window=w1 kind=hello name=- frames=1 bytes=10 max_frame=10\n";
        assert_eq!(record.table("0.1.0", 9, "on"), expected);
    }

    #[test]
    fn a_gap_between_written_and_named_shows_in_the_window_line() {
        let mut record = Record::new(0, 0);
        record.named("w1", REPLY, "x", 30);
        record.written("w1", 30);
        record.written("w1", 70);
        let text = record.table("v", 1, "on");
        assert!(text.contains("window=w1 frames=2 bytes=100 named_bytes=30\n"), "{text}");
    }

    #[test]
    fn a_long_name_is_cut_and_white_space_goes() {
        let mut record = Record::new(0, 0);
        let long = "t".repeat(200);
        record.named("w 1\n", PTY_OUTPUT, &long, 5);
        let key = record.rows.keys().next().unwrap();
        assert_eq!(key.0, "w1");
        assert_eq!(key.2.len(), MAX_NAME);
        record.named("w1", HELLO, "", 5);
        assert!(record.rows.contains_key(&("w1".to_string(), "hello".to_string(), "-".to_string())));
    }

    #[test]
    fn the_switch_starts_writes_and_ends_a_record() {
        let mut live = Live::default();
        // Off: a look finds no file and nothing starts.
        assert!(live.look_due(0));
        assert_eq!(live.touch(Some(false), None, 0, 1, "v", 1), None);
        assert!(!live.look_due(4_999));
        assert!(live.look_due(5_000));
        // The switch file appears: a record starts, no table yet.
        assert_eq!(live.touch(Some(true), None, 5_000, 1, "v", 1), None);
        live.record.as_mut().unwrap().named("w1", REPLY, "a", 10);
        // No write before WRITE_EVERY.
        assert_eq!(live.touch(None, None, 9_999, 1, "v", 1), None);
        let on = live.touch(None, None, 10_000, 1, "v", 1).unwrap();
        assert!(on.contains("state: on\n") && on.contains("seconds: 5.0\n"), "{on}");
        // The switch file goes: one last table with `state: ended`, and the record is gone.
        let ended = live.touch(Some(false), None, 11_000, 1, "v", 1).unwrap();
        assert!(ended.contains("state: ended\n") && ended.contains("window=w1 kind=reply name=a frames=1"), "{ended}");
        assert!(live.record.is_none());
        assert_eq!(live.touch(None, None, 30_000, 1, "v", 1), None);
    }

    #[test]
    fn the_table_holds_the_frame_that_triggers_it() {
        let mut live = Live::default();
        live.touch(Some(true), Some(("w1", 10)), 0, 1, "v", 1);
        let on = live.touch(None, Some(("w1", 25)), 5_000, 1, "v", 1).unwrap();
        assert!(on.contains("window=w1 frames=2 bytes=35 named_bytes=0\n"), "{on}");
    }

    #[test]
    fn a_new_switch_file_starts_a_record_without_old_rows() {
        let mut live = Live::default();
        live.touch(Some(true), None, 0, 1, "v", 1);
        live.record.as_mut().unwrap().named("w1", REPLY, "old", 10);
        live.touch(Some(false), None, 6_000, 1, "v", 1);
        live.touch(Some(true), None, 12_000, 2, "v", 1);
        assert!(live.record.as_ref().unwrap().rows.is_empty());
        assert_eq!(live.record.as_ref().unwrap().started_unix_s, 2);
    }

    #[test]
    fn named_without_a_running_record_changes_nothing() {
        // The flag is off in a test process and no data folder is set: the counts do nothing.
        named("w1", REPLY, "a", 10);
        written("w1", 10);
        assert!(LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).record.is_none());
        assert_eq!(kept_size().entries, 0);
    }
}
