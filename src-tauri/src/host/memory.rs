//! The memory record (ticket measure-the-memory-of-the-host-and-name). It tells how much memory the
//! host uses, whether it grows, and which kept list holds the most.
//!
//! The switch is the file `memory.on` in the data folder. A timer thread looks for it each
//! `LOOK_EVERY`; while it is off, a look costs one file question and nothing else. While it is on,
//! the record writes `memory.txt` into the data folder at each look: the memory of the process from
//! Windows, the heap in use from the counting allocator of the host, the size of each kept list
//! (biggest first), and one sample line each `SAMPLE_EVERY_MS` since the switch. When the switch
//! file goes, the record writes once more with `state: ended`. A new switch file starts a new
//! record; a new host process starts a new file.

use std::alloc::{GlobalAlloc, Layout, System};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use dispatch_lib::core::KeptSize;

pub const SWITCH_FILE: &str = "memory.on";
pub const OUT_FILE: &str = "memory.txt";
/// The timer looks for the switch file this often, and writes the table this often while it is on
/// (user decision 3).
const LOOK_EVERY: Duration = Duration::from_secs(60);
/// The record keeps one sample line this often (user decision 2), in milliseconds.
const SAMPLE_EVERY_MS: u64 = 10 * 60 * 1000;
/// The record keeps at most this many sample lines; the first one always stays.
const MAX_SAMPLES: usize = 1_000;
const MB: f64 = 1024.0 * 1024.0;

/// The heap bytes that the host holds now, and the most it held since its start (user decision 1).
static IN_USE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

/// The allocator of the host: the allocator of the system, with a count of the bytes in use. The
/// count costs one atomic add per request, and one more read for the peak.
pub struct Counting;

fn grown(bytes: usize) {
    let now = IN_USE.fetch_add(bytes, Ordering::Relaxed) + bytes;
    if now > PEAK.load(Ordering::Relaxed) {
        PEAK.fetch_max(now, Ordering::Relaxed);
    }
}

fn shrunk(bytes: usize) {
    IN_USE.fetch_sub(bytes, Ordering::Relaxed);
}

// SAFETY: each call goes to `System` with the same arguments; the count changes only after a
// request that the system allocator gave.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let block = unsafe { System.alloc(layout) };
        if !block.is_null() {
            grown(layout.size());
        }
        block
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let block = unsafe { System.alloc_zeroed(layout) };
        if !block.is_null() {
            grown(layout.size());
        }
        block
    }

    unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
        unsafe { System.dealloc(block, layout) };
        shrunk(layout.size());
    }

    unsafe fn realloc(&self, block: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let moved = unsafe { System.realloc(block, layout, new_size) };
        if !moved.is_null() {
            if new_size > layout.size() {
                grown(new_size - layout.size());
            } else {
                shrunk(layout.size() - new_size);
            }
        }
        moved
    }
}

/// The memory numbers of one moment, in bytes.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Numbers {
    private: u64,
    working_set: u64,
    peak_working_set: u64,
    heap: u64,
    heap_peak: u64,
}

/// The private bytes, the working set and the peak working set of the process from Windows.
#[cfg(windows)]
fn process_memory() -> (u64, u64, u64) {
    use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX};
    use windows_sys::Win32::System::Threading::GetCurrentProcess;
    // SAFETY: the struct is plain data; zero is a valid value of each field.
    let mut counters: PROCESS_MEMORY_COUNTERS_EX = unsafe { std::mem::zeroed() };
    counters.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
    // SAFETY: the handle of the own process needs no close; the struct lives for the call and `cb`
    // gives its size, so Windows fills the extended form.
    let done = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut counters as *mut PROCESS_MEMORY_COUNTERS_EX as *mut PROCESS_MEMORY_COUNTERS, counters.cb) };
    if done == 0 {
        return (0, 0, 0);
    }
    (counters.PrivateUsage as u64, counters.WorkingSetSize as u64, counters.PeakWorkingSetSize as u64)
}

/// Outside Windows the counters of the process give zero; the heap still counts.
#[cfg(not(windows))]
fn process_memory() -> (u64, u64, u64) {
    (0, 0, 0)
}

fn numbers_now() -> Numbers {
    let (private, working_set, peak_working_set) = process_memory();
    Numbers { private, working_set, peak_working_set, heap: IN_USE.load(Ordering::Relaxed) as u64, heap_peak: PEAK.load(Ordering::Relaxed) as u64 }
}

/// The kept lists of the core and of the host, one lock at a time.
fn lists_now() -> Vec<KeptSize> {
    let mut lists = dispatch_lib::core::kept_sizes();
    lists.push(crate::load::kept_size());
    lists.push(crate::sent::kept_size());
    lists
}

fn mb(bytes: u64) -> String {
    format!("{:.1}", bytes as f64 / MB)
}

/// One record, from a switch on to its switch off. Pure: the caller gives the numbers and times.
#[derive(Debug)]
struct Record {
    switched_on_unix_s: u64,
    switched_on_ms: u64,
    next_sample_ms: u64,
    samples: Vec<String>,
}

impl Record {
    fn new(now_ms: u64, unix_s: u64) -> Self {
        Record { switched_on_unix_s: unix_s, switched_on_ms: now_ms, next_sample_ms: now_ms, samples: Vec::new() }
    }

    /// Keeps a sample line when one is due. Over `MAX_SAMPLES` the oldest after the first goes.
    fn sample(&mut self, now_ms: u64, numbers: &Numbers, lists_sum: u64) {
        if now_ms < self.next_sample_ms {
            return;
        }
        let minutes = now_ms.saturating_sub(self.switched_on_ms) / 60_000;
        self.samples.push(format!(
            "minute={minutes} seconds_since_start={} private_mb={} working_set_mb={} heap_mb={} lists_mb={}",
            now_ms / 1000,
            mb(numbers.private),
            mb(numbers.working_set),
            mb(numbers.heap),
            mb(lists_sum)
        ));
        if self.samples.len() > MAX_SAMPLES {
            self.samples.remove(1);
        }
        while self.next_sample_ms <= now_ms {
            self.next_sample_ms += SAMPLE_EVERY_MS;
        }
    }
}

/// The facts of the host process that each table names.
#[derive(Debug, Clone)]
struct Process {
    version: String,
    pid: u32,
    started_unix_s: u64,
}

/// The text of `memory.txt`. `state`: `on` or `ended`. The lists come biggest first.
fn table(process: &Process, record: &Record, state: &str, now_ms: u64, numbers: &Numbers, lists: &[KeptSize]) -> String {
    let mut sorted: Vec<&KeptSize> = lists.iter().collect();
    sorted.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.name.cmp(b.name)));
    let lists_sum: u64 = lists.iter().map(|list| list.bytes as u64).sum();
    let mut text = format!(
        "host_version: {}\nprocess_id: {}\nstate: {state}\nhost_started_unix_s: {}\nswitched_on_unix_s: {}\nseconds_since_start: {}\nprivate_bytes: {}\nworking_set_bytes: {}\npeak_working_set_bytes: {}\nheap_bytes: {}\nheap_peak_bytes: {}\nlists_sum_bytes: {lists_sum}\nrest_heap_bytes: {}\n\n## Lists\n",
        process.version,
        process.pid,
        process.started_unix_s,
        record.switched_on_unix_s,
        now_ms / 1000,
        numbers.private,
        numbers.working_set,
        numbers.peak_working_set,
        numbers.heap,
        numbers.heap_peak,
        numbers.heap.saturating_sub(lists_sum),
    );
    for list in sorted {
        text.push_str(&format!("list={} entries={} bytes={} mb={}", list.name, list.entries, list.bytes, mb(list.bytes as u64)));
        if !list.note.is_empty() {
            text.push_str(&format!(" note={}", list.note));
        }
        text.push('\n');
    }
    text.push_str("\n## Samples\n");
    for line in &record.samples {
        text.push_str(line);
        text.push('\n');
    }
    text
}

/// The state of the switch and the record. Pure: the caller does the look, the measure and the write.
#[derive(Debug)]
struct Live {
    process: Process,
    record: Option<Record>,
}

impl Live {
    /// One look of the timer. `switch`: the switch file is there. `measure` gives the numbers and the
    /// lists; it runs only while a record is on or ends. Gives the table to write, if any.
    fn tick(&mut self, switch: bool, now_ms: u64, unix_s: u64, measure: impl FnOnce() -> (Numbers, Vec<KeptSize>)) -> Option<String> {
        if !switch && self.record.is_none() {
            return None;
        }
        let (numbers, lists) = measure();
        let lists_sum: u64 = lists.iter().map(|list| list.bytes as u64).sum();
        if !switch {
            let record = self.record.take()?;
            return Some(table(&self.process, &record, "ended", now_ms, &numbers, &lists));
        }
        let record = self.record.get_or_insert_with(|| Record::new(now_ms, unix_s));
        record.sample(now_ms, &numbers, lists_sum);
        Some(table(&self.process, record, "on", now_ms, &numbers, &lists))
    }
}

fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_secs())
}

fn write(data_dir: &Path, text: &str) {
    if let Err(e) = std::fs::write(data_dir.join(OUT_FILE), text) {
        println!("the memory record was not written: {e}");
    }
}

/// Starts the timer thread of the memory record. It looks at once, then each `LOOK_EVERY` from the
/// start, so the looks do not drift.
pub fn start(data_dir: PathBuf) {
    let clock = Instant::now();
    let process = Process { version: env!("CARGO_PKG_VERSION").to_string(), pid: std::process::id(), started_unix_s: unix_now() };
    let spawned = std::thread::Builder::new().name("memory-record".to_string()).spawn(move || {
        let mut live = Live { process, record: None };
        let mut looks: u32 = 0;
        loop {
            let switch = data_dir.join(SWITCH_FILE).is_file();
            let now_ms = clock.elapsed().as_millis() as u64;
            if let Some(text) = live.tick(switch, now_ms, unix_now(), || (numbers_now(), lists_now())) {
                write(&data_dir, &text);
            }
            looks = looks.saturating_add(1);
            std::thread::sleep((clock + LOOK_EVERY * looks).saturating_duration_since(Instant::now()));
        }
    });
    if let Err(e) = spawned {
        println!("the memory record has no thread: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: u64 = 60_000;

    fn process() -> Process {
        Process { version: "0.2.15".to_string(), pid: 42, started_unix_s: 1_000 }
    }

    fn numbers(private_mb: u64) -> Numbers {
        Numbers { private: private_mb * 1024 * 1024, working_set: 3 * 1024 * 1024, peak_working_set: 4 * 1024 * 1024, heap: 2 * 1024 * 1024, heap_peak: 5 * 1024 * 1024 }
    }

    fn lists() -> Vec<KeptSize> {
        vec![
            KeptSize { name: "small", entries: 1, bytes: 100, note: String::new() },
            KeptSize { name: "big", entries: 7, bytes: 1024 * 1024, note: "a note".to_string() },
        ]
    }

    #[test]
    fn the_memory_table_text() {
        let mut record = Record::new(0, 2_000);
        record.sample(0, &numbers(10), 1024 * 1024 + 100);
        let text = table(&process(), &record, "on", 90_000, &numbers(10), &lists());
        let expected = "host_version: 0.2.15\nprocess_id: 42\nstate: on\nhost_started_unix_s: 1000\nswitched_on_unix_s: 2000\nseconds_since_start: 90\n\
private_bytes: 10485760\nworking_set_bytes: 3145728\npeak_working_set_bytes: 4194304\nheap_bytes: 2097152\nheap_peak_bytes: 5242880\n\
lists_sum_bytes: 1048676\nrest_heap_bytes: 1048476\n\n## Lists\n\
list=big entries=7 bytes=1048576 mb=1.0 note=a note\n\
list=small entries=1 bytes=100 mb=0.0\n\n## Samples\n\
minute=0 seconds_since_start=0 private_mb=10.0 working_set_mb=3.0 heap_mb=2.0 lists_mb=1.0\n";
        assert_eq!(text, expected);
    }

    #[test]
    fn the_memory_switch_on_off_and_on_again() {
        let mut live = Live { process: process(), record: None };
        let mut measured = 0;
        // Off: no measure and no table.
        assert_eq!(live.tick(false, 0, 1_000, || unreachable!()), None);
        let on = live.tick(true, MINUTE, 1_060, || {
            measured += 1;
            (numbers(10), lists())
        });
        assert!(on.unwrap().contains("state: on\n"));
        assert_eq!(measured, 1);
        let ended = live.tick(false, 2 * MINUTE, 1_120, || (numbers(11), lists())).unwrap();
        assert!(ended.contains("state: ended\nhost_started_unix_s: 1000\nswitched_on_unix_s: 1060\n"), "{ended}");
        assert!(live.record.is_none());
        assert_eq!(live.tick(false, 3 * MINUTE, 1_180, || unreachable!()), None);
        // A new switch file: a new record with its own switch time and a new first sample.
        let again = live.tick(true, 4 * MINUTE, 1_240, || (numbers(12), lists())).unwrap();
        assert!(again.contains("switched_on_unix_s: 1240\n"), "{again}");
        assert_eq!(again.matches("minute=").count(), 1);
        assert!(again.contains("seconds_since_start=240 private_mb=12.0"), "{again}");
    }

    #[test]
    fn the_memory_record_keeps_a_sample_each_ten_minutes() {
        let mut live = Live { process: process(), record: None };
        let mut text = String::new();
        // One look a minute, a little late each time, for 21 minutes.
        for minute in 0..=21 {
            text = live.tick(true, minute * MINUTE + minute * 7, 0, || (numbers(10 + minute), lists())).unwrap();
        }
        let samples: Vec<&str> = text.lines().filter(|line| line.starts_with("minute=")).collect();
        assert_eq!(samples.len(), 3, "{text}");
        assert!(samples[0].starts_with("minute=0 ") && samples[0].contains("private_mb=10.0"));
        assert!(samples[1].starts_with("minute=10 ") && samples[1].contains("private_mb=20.0"));
        assert!(samples[2].starts_with("minute=20 ") && samples[2].contains("private_mb=30.0"));
    }

    #[test]
    fn the_memory_record_keeps_at_most_a_thousand_samples_and_the_first() {
        let mut record = Record::new(0, 0);
        for at in 0..1_005u64 {
            record.sample(at * SAMPLE_EVERY_MS, &numbers(at), 0);
        }
        assert_eq!(record.samples.len(), MAX_SAMPLES);
        assert!(record.samples[0].starts_with("minute=0 "));
        // The oldest after the first went: 1 to 5.
        assert!(record.samples[1].starts_with("minute=60 "), "{}", record.samples[1]);
        assert!(record.samples[MAX_SAMPLES - 1].starts_with(&format!("minute={} ", 1_004 * 10)));
    }
}
