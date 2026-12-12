//! The call load record (ticket find-and-remove-the-load-bursts-of-the-2). Windows counts the file
//! operations of a process only, so the host itself gives them to its calls: at each start and each
//! end of a call it reads the counters of the process and adds the difference since the last event to
//! one row. The row is the command when one command was in flight, the sorted names joined with `+`
//! when several were, and `(no call)` when none was.
//!
//! The switch is the file `call-load.on` in the data folder. The host looks for it at most once each
//! `LOOK_EVERY`, at a call; while it is off, a call costs one atomic read and no file operation. While
//! it is on, the record writes `call-load.txt` into the data folder each `WRITE_EVERY` (at a call), and
//! once more when the switch file goes. A new switch file starts a new record. The operations of the
//! look and of the write itself fall into the row of that time.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

pub const SWITCH_FILE: &str = "call-load.on";
pub const OUT_FILE: &str = "call-load.txt";
/// The host looks for the switch file at most this often (milliseconds).
const LOOK_EVERY: u64 = 5_000;
/// The record writes its table at most this often while it is on (milliseconds).
const WRITE_EVERY: u64 = 5_000;
const NO_CALL: &str = "(no call)";

/// The other operations and the reads of the process so far.
pub type Ops = (u64, u64);

/// One row: the intervals of one set of commands in flight.
#[derive(Default, Debug, Clone, PartialEq)]
struct Row {
    intervals: u64,
    ops: u64,
    reads: u64,
    ms: u64,
    max_ops: u64,
}

/// One record, from a switch on to its switch off. Pure: the caller gives the counters and the times.
#[derive(Debug)]
struct Record {
    started_unix_s: u64,
    start_ms: u64,
    start_ops: Ops,
    last_ms: u64,
    last_ops: Ops,
    in_flight: Vec<String>,
    rows: BTreeMap<String, Row>,
    calls: BTreeMap<String, u64>,
}

impl Record {
    fn new(ops: Ops, now_ms: u64, started_unix_s: u64) -> Self {
        Record { started_unix_s, start_ms: now_ms, start_ops: ops, last_ms: now_ms, last_ops: ops, in_flight: Vec::new(), rows: BTreeMap::new(), calls: BTreeMap::new() }
    }

    /// The key of the commands in flight now.
    fn key(&self) -> String {
        if self.in_flight.is_empty() {
            return NO_CALL.to_string();
        }
        let mut names = self.in_flight.clone();
        names.sort();
        names.join("+")
    }

    /// Gives the operations since the last event to the row of the commands in flight.
    fn event(&mut self, ops: Ops, now_ms: u64) {
        let other = ops.0.saturating_sub(self.last_ops.0);
        let reads = ops.1.saturating_sub(self.last_ops.1);
        let ms = now_ms.saturating_sub(self.last_ms);
        let row = self.rows.entry(self.key()).or_default();
        row.intervals += 1;
        row.ops += other;
        row.reads += reads;
        row.ms += ms;
        row.max_ops = row.max_ops.max(other);
        self.last_ops = (self.last_ops.0.max(ops.0), self.last_ops.1.max(ops.1));
        self.last_ms = self.last_ms.max(now_ms);
    }

    fn start(&mut self, command: &str, ops: Ops, now_ms: u64) {
        self.event(ops, now_ms);
        self.in_flight.push(command.to_string());
        *self.calls.entry(command.to_string()).or_default() += 1;
    }

    fn end(&mut self, command: &str, ops: Ops, now_ms: u64) {
        self.event(ops, now_ms);
        if let Some(at) = self.in_flight.iter().position(|name| name == command) {
            self.in_flight.remove(at);
        }
    }

    /// The table of the record, as `call-load.txt` holds it. `state`: `on` or `ended`.
    fn table(&self, version: &str, pid: u32, state: &str) -> String {
        let mut rows: Vec<(&String, &Row)> = self.rows.iter().collect();
        rows.sort_by(|a, b| b.1.ops.cmp(&a.1.ops).then_with(|| a.0.cmp(b.0)));
        let sum_ops: u64 = self.rows.values().map(|row| row.ops).sum();
        let sum_reads: u64 = self.rows.values().map(|row| row.reads).sum();
        let mut text = format!(
            "host_version: {version}\nprocess_id: {pid}\nstate: {state}\nstarted_unix_s: {}\nseconds: {:.1}\nprocess_ops: {}\nprocess_reads: {}\nrows_sum_ops: {sum_ops}\nrows_sum_reads: {sum_reads}\n\n## Rows\n",
            self.started_unix_s,
            self.last_ms.saturating_sub(self.start_ms) as f64 / 1000.0,
            self.last_ops.0 - self.start_ops.0,
            self.last_ops.1 - self.start_ops.1,
        );
        for (key, row) in rows {
            let calls = self.calls.get(key).copied().unwrap_or(0);
            let per_call = if calls > 0 { (row.ops / calls).to_string() } else { "-".to_string() };
            text.push_str(&format!(
                "row={key} calls={calls} ops={} ops_per_call={per_call} reads={} ms={} intervals={} max_interval_ops={}\n",
                row.ops, row.reads, row.ms, row.intervals, row.max_ops
            ));
        }
        text
    }
}

/// The state of the switch and the record. Pure: the caller does the look, the counters and the write.
#[derive(Debug, Default)]
struct Live {
    record: Option<Record>,
    /// Counts the records, so an end of a call that started in another record changes nothing.
    generation: u64,
    next_look_ms: u64,
    last_write_ms: u64,
}

impl Live {
    fn look_due(&self, now_ms: u64) -> bool {
        now_ms >= self.next_look_ms
    }

    /// One event at a call. `switch`: the result of the look, `None` when no look was due. Gives the
    /// table to write, if any.
    fn touch(&mut self, switch: Option<bool>, ops: Ops, now_ms: u64, unix_s: u64, version: &str, pid: u32) -> Option<String> {
        if switch.is_some() {
            self.next_look_ms = now_ms + LOOK_EVERY;
        }
        match (switch, self.record.is_some()) {
            (Some(true), false) => {
                self.generation += 1;
                self.record = Some(Record::new(ops, now_ms, unix_s));
                self.last_write_ms = now_ms;
                None
            }
            (Some(false), true) => {
                let mut record = self.record.take()?;
                record.event(ops, now_ms);
                Some(record.table(version, pid, "ended"))
            }
            (_, true) if now_ms.saturating_sub(self.last_write_ms) >= WRITE_EVERY => {
                self.last_write_ms = now_ms;
                let record = self.record.as_mut()?;
                record.event(ops, now_ms);
                Some(record.table(version, pid, "on"))
            }
            _ => None,
        }
    }
}

static LIVE: Mutex<Live> = Mutex::new(Live { record: None, generation: 0, next_look_ms: 0, last_write_ms: 0 });
/// The time of the next look while the switch is off; 0 while it is on, so each call takes the lock.
static NEXT_LOOK: AtomicU64 = AtomicU64::new(0);
static CLOCK: OnceLock<Instant> = OnceLock::new();

/// The size of the running record for the memory record (ticket
/// measure-the-memory-of-the-host-and-name): its rows, its call counts and the names in flight.
pub fn kept_size() -> dispatch_lib::core::KeptSize {
    use dispatch_lib::core::size::{list, text};
    use std::mem::size_of;
    let live = LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(record) = live.record.as_ref() else {
        return dispatch_lib::core::KeptSize { name: "call_load", entries: 0, bytes: 0, note: "off".to_string() };
    };
    let rows: usize = record.rows.keys().map(|key| text(key) + 2 * size_of::<(String, Row)>()).sum();
    let calls: usize = record.calls.keys().map(|key| text(key) + 2 * size_of::<(String, u64)>()).sum();
    let bytes = rows + calls + list(&record.in_flight) + record.in_flight.iter().map(text).sum::<usize>();
    dispatch_lib::core::KeptSize { name: "call_load", entries: record.rows.len() + record.calls.len(), bytes, note: format!("{} rows, {} commands", record.rows.len(), record.calls.len()) }
}

fn now_ms() -> u64 {
    CLOCK.get_or_init(Instant::now).elapsed().as_millis() as u64
}

#[cfg(windows)]
fn io_operations() -> Ops {
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessIoCounters, IO_COUNTERS};
    let mut counters = IO_COUNTERS { ReadOperationCount: 0, WriteOperationCount: 0, OtherOperationCount: 0, ReadTransferCount: 0, WriteTransferCount: 0, OtherTransferCount: 0 };
    // SAFETY: the handle of the own process needs no close, and the struct lives for the call.
    unsafe { GetProcessIoCounters(GetCurrentProcess(), &mut counters) };
    (counters.OtherOperationCount, counters.ReadOperationCount)
}

/// Outside Windows the counters give zero; the calls and the milliseconds still count.
#[cfg(not(windows))]
fn io_operations() -> Ops {
    (0, 0)
}

/// The end of a call in the record: it comes when the guard drops, also after a panic of the call.
pub struct CallGuard<'a> {
    data_dir: &'a Path,
    command: &'a str,
    generation: Option<u64>,
}

impl Drop for CallGuard<'_> {
    fn drop(&mut self) {
        if let Some(generation) = self.generation {
            at_call(self.data_dir, self.command, Some(generation));
        }
    }
}

/// Tells the record the start of a call; the end comes when the guard drops.
pub fn call<'a>(data_dir: &'a Path, command: &'a str) -> CallGuard<'a> {
    let off_until = NEXT_LOOK.load(Ordering::Relaxed);
    if off_until != 0 && now_ms() < off_until {
        return CallGuard { data_dir, command, generation: None };
    }
    let generation = at_call(data_dir, command, None);
    CallGuard { data_dir, command, generation }
}

/// One event of a call: `end` is `None` at a start, else the generation of the start. Gives the
/// generation of the record at a start that the record saw.
fn at_call(data_dir: &Path, command: &str, end: Option<u64>) -> Option<u64> {
    let mut live = LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let now = now_ms();
    let switch = live.look_due(now).then(|| data_dir.join(SWITCH_FILE).is_file());
    let unix_s = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_secs());
    let version = env!("CARGO_PKG_VERSION");
    let ops = io_operations();
    let text = live.touch(switch, ops, now, unix_s, version, std::process::id());
    let generation = live.generation;
    let seen = match (live.record.as_mut(), end) {
        (Some(record), None) => {
            record.start(command, ops, now);
            Some(generation)
        }
        (Some(record), Some(started)) if started == generation => {
            record.end(command, ops, now);
            None
        }
        _ => None,
    };
    NEXT_LOOK.store(if live.record.is_some() { 0 } else { live.next_look_ms.max(1) }, Ordering::Relaxed);
    if let Some(text) = text {
        if let Err(e) = std::fs::write(data_dir.join(OUT_FILE), text) {
            println!("the call load record was not written: {e}");
        }
    }
    seen
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(record: &Record, key: &str) -> Row {
        record.rows.get(key).cloned().unwrap_or_default()
    }

    #[test]
    fn one_call_alone() {
        let mut record = Record::new((100, 10), 0, 0);
        record.start("worker_list", (110, 10), 5);
        record.end("worker_list", (160, 12), 25);
        assert_eq!(row(&record, "worker_list"), Row { intervals: 1, ops: 50, reads: 2, ms: 20, max_ops: 50 });
        assert_eq!(row(&record, NO_CALL), Row { intervals: 1, ops: 10, reads: 0, ms: 5, max_ops: 10 });
        assert_eq!(record.calls.get("worker_list"), Some(&1));
    }

    #[test]
    fn two_calls_at_once() {
        let mut record = Record::new((0, 0), 0, 0);
        record.start("worker_list", (0, 0), 0);
        record.start("chat_list", (10, 1), 10);
        record.end("worker_list", (40, 2), 20);
        record.end("chat_list", (45, 2), 30);
        assert_eq!(row(&record, "worker_list").ops, 10);
        assert_eq!(row(&record, "chat_list+worker_list"), Row { intervals: 1, ops: 30, reads: 1, ms: 10, max_ops: 30 });
        assert_eq!(row(&record, "chat_list").ops, 5);
        // The same command twice is one name per call.
        record.start("chat_list", (45, 2), 30);
        record.start("chat_list", (45, 2), 31);
        record.end("chat_list", (49, 2), 32);
        assert_eq!(row(&record, "chat_list+chat_list").ops, 4);
        assert_eq!(record.calls.get("chat_list"), Some(&3));
    }

    #[test]
    fn an_interval_with_no_call() {
        let mut record = Record::new((0, 0), 0, 0);
        record.start("a", (0, 0), 0);
        record.end("a", (5, 0), 1);
        record.start("a", (25, 3), 9);
        assert_eq!(row(&record, NO_CALL), Row { intervals: 2, ops: 20, reads: 3, ms: 8, max_ops: 20 });
        assert!(record.in_flight == ["a"]);
    }

    #[test]
    fn the_switch_on_and_off() {
        let mut live = Live::default();
        assert!(live.look_due(0));
        // Off: the look finds no file, the next look waits.
        assert_eq!(live.touch(Some(false), (0, 0), 0, 0, "v", 1), None);
        assert!(live.record.is_none() && !live.look_due(4_999) && live.look_due(5_000));
        // On: a new record, no write yet.
        assert_eq!(live.touch(Some(true), (100, 0), 5_000, 7, "v", 1), None);
        assert_eq!(live.generation, 1);
        live.record.as_mut().unwrap().start("a", (110, 0), 6_000);
        // No look due, but a write is.
        let text = live.touch(None, (150, 0), 10_000, 7, "v", 1).unwrap();
        assert!(text.contains("state: on\n") && text.contains("process_ops: 50\n"), "{text}");
        // Off: the last table, then no record.
        let text = live.touch(Some(false), (170, 0), 10_000, 7, "v", 1).unwrap();
        assert!(text.contains("state: ended\n") && text.contains("process_ops: 70\n"), "{text}");
        assert!(live.record.is_none());
        // A new switch file starts a new record with nothing of the old one.
        live.touch(Some(true), (500, 0), 15_000, 9, "v", 1);
        assert_eq!(live.generation, 2);
        assert!(live.record.as_ref().unwrap().rows.is_empty());
    }

    #[test]
    fn the_text_of_the_table() {
        let mut record = Record::new((1_000, 50), 2_000, 1_765_000_000);
        record.start("worker_list", (1_000, 50), 2_000);
        record.end("worker_list", (101_000, 60), 4_500);
        record.start("chat_list", (101_000, 60), 4_600);
        record.end("chat_list", (101_300, 61), 4_700);
        let text = record.table("0.2.14", 42, "on");
        let expected = "host_version: 0.2.14\nprocess_id: 42\nstate: on\nstarted_unix_s: 1765000000\nseconds: 2.7\nprocess_ops: 100300\nprocess_reads: 11\nrows_sum_ops: 100300\nrows_sum_reads: 11\n\n## Rows\n\
row=worker_list calls=1 ops=100000 ops_per_call=100000 reads=10 ms=2500 intervals=1 max_interval_ops=100000\n\
row=chat_list calls=1 ops=300 ops_per_call=300 reads=1 ms=100 intervals=1 max_interval_ops=300\n\
row=(no call) calls=0 ops=0 ops_per_call=- reads=0 ms=100 intervals=2 max_interval_ops=0\n";
        assert_eq!(text, expected);
    }

    #[test]
    fn the_rows_hold_each_operation() {
        let mut record = Record::new((7, 3), 0, 0);
        let mut ops = (7, 3);
        let names = ["a", "b", "c"];
        for step in 0..60u64 {
            ops = (ops.0 + step * 13 % 7 + 1, ops.1 + step % 3);
            let name = names[(step % 3) as usize];
            if step % 2 == 0 {
                record.start(name, ops, step);
            } else {
                record.end(names[((step + 1) % 3) as usize], ops, step);
            }
        }
        record.event((ops.0 + 5, ops.1), 61);
        let text = record.table("v", 1, "on");
        let sum: u64 = record.rows.values().map(|row| row.ops).sum();
        assert_eq!(sum, ops.0 + 5 - 7);
        assert!(text.contains(&format!("process_ops: {sum}\n")) && text.contains(&format!("rows_sum_ops: {sum}\n")), "{text}");
    }
}
