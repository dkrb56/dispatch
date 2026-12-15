//! The push of the task lists to the windows (ticket the-host-tells-the-window-what-changed).
//!
//! A window names the project folders that it shows (`watch`). The push thread reads the task list
//! of each watched folder when a change mark of the watch wakes it, and each 5 seconds for the
//! facts that give no signal (the chat files, `git status`, the clock). A read that gives another
//! list than the last pushed one sends the event `task-push` to each window that watches the
//! folder. The payload of the event:
//! - `windows`: the ids of the windows that get it; the host sends the event to these only, and
//!   takes the field out first.
//! - `cwd`: the folder as the window named it.
//! - `seq`: the number of this list of the folder, one more for each change.
//! - `base`: the `seq` that the changed tasks apply to; null for a full list or an error.
//! - `age`: the milliseconds since the read began; the window counts its read time from its clock.
//! - Then `list` (the full list, as `task_list` gives it), or `names` (each task name in order),
//!   `tasks` (only the tasks whose JSON changed) and `rest` (the list without `tasks`), or `error`
//!   (the text of a failed read).
//!
//! A window that starts to watch a folder, or asks with `full`, gets a full list for itself; the
//! other windows get nothing then.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use crate::core::pipeline::{self, TaskList};
use crate::core::shared::Shared;
use crate::core::{watch, EventSink, TASK_PUSH};

/// The read of the facts with no signal: the rate of the window poll before this push.
const TICK: Duration = Duration::from_secs(5);
/// After a wake the thread waits this long for more signals: a worker writes several files at once.
const BURST: Duration = Duration::from_millis(300);

/// What the windows got last of a folder.
enum Last {
    /// The list, its JSON text and the JSON text of each task by its name.
    List { list: Shared<TaskList>, text: Arc<str>, tasks: HashMap<String, String> },
    /// The text of a failed read.
    Error(String),
}

/// The push state of a watched folder.
#[derive(Default)]
struct Folder {
    seq: u64,
    last: Option<Last>,
}

#[derive(Default)]
struct Watches {
    /// The folders of each window.
    windows: HashMap<String, BTreeSet<String>>,
    /// Each folder that a window watches.
    folders: HashMap<String, Folder>,
}

impl Watches {
    /// The windows that watch `cwd`, in order.
    fn watchers(&self, cwd: &str) -> Vec<String> {
        let mut watchers: Vec<String> = self.windows.iter().filter(|(_, cwds)| cwds.contains(cwd)).map(|(window, _)| window.clone()).collect();
        watchers.sort();
        watchers
    }

    /// A folder that no window watches leaves the push.
    fn drop_unwatched(&mut self) {
        let watched: BTreeSet<String> = self.windows.values().flatten().cloned().collect();
        self.folders.retain(|cwd, _| watched.contains(cwd));
    }
}

/// The watches of the windows and the sink of their pushes.
pub struct Push {
    sink: Arc<dyn EventSink>,
    watches: Mutex<Watches>,
    /// One read and push at a time: the pushes of a folder go out in the order of their reads.
    turn: Mutex<()>,
}

impl Push {
    pub fn new(sink: Arc<dyn EventSink>) -> Arc<Push> {
        Arc::new(Push { sink, watches: Mutex::new(Watches::default()), turn: Mutex::new(()) })
    }

    fn watches(&self) -> MutexGuard<'_, Watches> {
        self.watches.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn turn(&self) -> MutexGuard<'_, ()> {
        self.turn.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The folders of `window` are `cwds` from now on. Each folder that is new for the window, or
    /// each folder with `full`, gives the window a full list.
    pub fn watch(&self, window: &str, cwds: Vec<String>, full: bool) {
        let _turn = self.turn();
        let fresh: Vec<String> = {
            let mut watches = self.watches();
            let set: BTreeSet<String> = cwds.into_iter().collect();
            let old = if set.is_empty() { watches.windows.remove(window) } else { watches.windows.insert(window.to_string(), set.clone()) };
            let old = old.unwrap_or_default();
            watches.drop_unwatched();
            for cwd in &set {
                watches.folders.entry(cwd.clone()).or_default();
            }
            set.into_iter().filter(|cwd| full || !old.contains(cwd)).collect()
        };
        for cwd in fresh {
            self.push_folder(&cwd, Some(window));
        }
    }

    /// The window is gone: it watches nothing.
    pub fn forget(&self, window: &str) {
        let mut watches = self.watches();
        watches.windows.remove(window);
        watches.drop_unwatched();
    }

    /// Reads each watched folder and pushes what changed.
    fn tick(&self) {
        let cwds: Vec<String> = self.watches().folders.keys().cloned().collect();
        for cwd in cwds {
            let _turn = self.turn();
            self.push_folder(&cwd, None);
        }
    }

    /// Reads the task list of `cwd`. A change goes to each window that watches the folder; the
    /// window `fresh` gets the full list, also with no change. The caller holds the turn.
    fn push_folder(&self, cwd: &str, fresh: Option<&str>) {
        let began = Instant::now();
        let read = pipeline::task_list_shared(cwd.to_string()).and_then(|list| list.text().map(|text| (list, text)));
        let mut watches = self.watches();
        let watchers = watches.watchers(cwd);
        if watchers.is_empty() {
            return;
        }
        let Some(folder) = watches.folders.get_mut(cwd) else { return };
        // The body for the other windows when the list changed.
        let mut change: Option<Map<String, Value>> = None;
        match read {
            Ok((list, text)) => {
                let same = match &folder.last {
                    Some(Last::List { list: last, text: last_text, .. }) => std::ptr::eq::<TaskList>(&**last, &*list) || **last_text == *text,
                    _ => false,
                };
                if same {
                    // An equal list from a new read: the next compare of pointers finds it.
                    if let Some(Last::List { list: last, text: last_text, .. }) = &mut folder.last {
                        *last = list;
                        *last_text = text;
                    }
                } else {
                    let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                    let tasks = task_texts(&value);
                    let mut body = Map::new();
                    match &folder.last {
                        Some(Last::List { tasks: old, .. }) => {
                            body.insert("base".into(), json!(folder.seq));
                            let names: Vec<&String> = tasks.iter().map(|(name, _)| name).collect();
                            let changed: Vec<Value> = value["tasks"]
                                .as_array()
                                .map(|all| all.iter().zip(&tasks).filter(|(_, (name, json))| old.get(name) != Some(json)).map(|(task, _)| task.clone()).collect())
                                .unwrap_or_default();
                            let mut rest = value.as_object().cloned().unwrap_or_default();
                            rest.remove("tasks");
                            body.insert("names".into(), json!(names));
                            body.insert("tasks".into(), Value::Array(changed));
                            body.insert("rest".into(), Value::Object(rest));
                        }
                        _ => {
                            body.insert("base".into(), Value::Null);
                            body.insert("list".into(), value);
                        }
                    }
                    folder.seq += 1;
                    folder.last = Some(Last::List { list, text, tasks: tasks.into_iter().collect() });
                    change = Some(body);
                }
            }
            Err(error) => {
                if !matches!(&folder.last, Some(Last::Error(last)) if *last == error) {
                    folder.seq += 1;
                    folder.last = Some(Last::Error(error.clone()));
                    let mut body = Map::new();
                    body.insert("base".into(), Value::Null);
                    body.insert("error".into(), Value::String(error));
                    change = Some(body);
                }
            }
        }
        let seq = folder.seq;
        let age = began.elapsed().as_millis() as u64;
        if let Some(body) = change {
            let others: Vec<&String> = watchers.iter().filter(|window| Some(window.as_str()) != fresh).collect();
            if !others.is_empty() {
                self.sink.emit(TASK_PUSH, payload(&others, cwd, seq, age, body));
            }
        }
        if let Some(window) = fresh {
            let mut body = Map::new();
            body.insert("base".into(), Value::Null);
            match &folder.last {
                Some(Last::List { text, .. }) => {
                    body.insert("list".into(), serde_json::from_str(text).unwrap_or(Value::Null));
                }
                Some(Last::Error(error)) => {
                    body.insert("error".into(), Value::String(error.clone()));
                }
                None => return,
            }
            self.sink.emit(TASK_PUSH, payload(&[window], cwd, seq, age, body));
        }
    }

    /// Starts the push thread. It ends when the last `Arc` of the push is gone.
    pub fn spawn(push: &Arc<Push>) {
        let weak: Weak<Push> = Arc::downgrade(push);
        let _ = std::thread::Builder::new().name("task-push".into()).spawn(move || {
            let mut seen = 0;
            loop {
                if watch::wait_push(&mut seen, TICK) {
                    std::thread::sleep(BURST);
                    watch::wait_push(&mut seen, Duration::ZERO);
                }
                let Some(push) = weak.upgrade() else { return };
                push.tick();
            }
        });
    }
}

/// The name and the JSON text of each task of a list, in order.
fn task_texts(list: &Value) -> Vec<(String, String)> {
    list["tasks"]
        .as_array()
        .map(|tasks| tasks.iter().map(|task| (task["name"].as_str().unwrap_or_default().to_string(), task.to_string())).collect())
        .unwrap_or_default()
}

/// The payload of a push: the windows, the folder, the numbers, then the body.
fn payload<W: AsRef<str>>(windows: &[W], cwd: &str, seq: u64, age: u64, body: Map<String, Value>) -> Value {
    let mut payload = Map::new();
    payload.insert("windows".into(), json!(windows.iter().map(AsRef::as_ref).collect::<Vec<&str>>()));
    payload.insert("cwd".into(), json!(cwd));
    payload.insert("seq".into(), json!(seq));
    payload.insert("age".into(), json!(age));
    payload.extend(body);
    Value::Object(payload)
}

/// The push of the process: the app and the host start one.
static PUSH: OnceLock<Arc<Push>> = OnceLock::new();

/// Starts the push of the process with its sink, once.
pub fn start(sink: Arc<dyn EventSink>) {
    let mut made = false;
    let push = PUSH.get_or_init(|| {
        made = true;
        Push::new(sink)
    });
    if made {
        Push::spawn(push);
    }
}

/// The call `task_watch` of a window: its folders from now on.
pub fn watch(window: &str, cwds: Vec<String>, full: bool) {
    if let Some(push) = PUSH.get() {
        push.watch(window, cwds, full);
    }
}

/// A window is gone.
pub fn forget(window: &str) {
    if let Some(push) = PUSH.get() {
        push.forget(window);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    /// The sink of a test: it keeps each event.
    #[derive(Default)]
    struct Recorded(Mutex<Vec<(String, Value)>>);

    impl EventSink for Recorded {
        fn emit(&self, event: &str, payload: Value) {
            self.0.lock().unwrap().push((event.to_string(), payload));
        }
    }

    impl Recorded {
        /// Takes the pushes that went to `window`.
        fn of(&self, window: &str) -> Vec<Value> {
            self.0
                .lock()
                .unwrap()
                .iter()
                .filter(|(event, payload)| event == TASK_PUSH && payload["windows"].as_array().is_some_and(|windows| windows.iter().any(|known| known == window)))
                .map(|(_, payload)| payload.clone())
                .collect()
        }

        fn clear(&self) {
            self.0.lock().unwrap().clear();
        }
    }

    /// A scratch project with the task `t-1`: a state file and a plan. It is in no git repository.
    fn project(name: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let temp = std::env::temp_dir();
        let temp = if cfg!(windows) { temp } else { fs::canonicalize(&temp).unwrap_or(temp) };
        let root = temp.join(format!("dispatch-push-{name}-{nanos}")).join("proj");
        let tasks = root.join(".dispatch");
        fs::create_dir_all(tasks.join("plans")).unwrap();
        fs::write(tasks.join("t-1.state"), "planning\n").unwrap();
        fs::write(tasks.join("plans").join("t-1.md"), "# Plan t-1: the first plan\n").unwrap();
        root
    }

    fn cwd(root: &Path) -> String {
        root.to_string_lossy().into_owned()
    }

    /// Asks for the task list until three requests in a row read nothing: the signals of the writes
    /// of the first reads have arrived.
    fn settle(root: &Path) {
        let start = Instant::now();
        let reads = || watch::counts(root).map_or(0, |counts| counts.reads + counts.small_reads);
        let mut quiet = 0;
        while quiet < 3 {
            let before = reads();
            pipeline::task_list_shared(cwd(root)).unwrap();
            quiet = if reads() == before { quiet + 1 } else { 0 };
            assert!(start.elapsed() < Duration::from_secs(30), "the project does not settle");
            std::thread::sleep(Duration::from_millis(150));
        }
    }

    fn clean(root: &Path) {
        watch::drop_project(root);
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    /// The task names of a full push.
    fn names(push: &Value) -> Vec<String> {
        push["list"]["tasks"].as_array().unwrap().iter().map(|task| task["name"].as_str().unwrap().to_string()).collect()
    }

    /// Two windows watch a project. A plan file written for a new task reaches each of them as one
    /// push with only that task, from the base of their full list.
    #[test]
    fn push_two_windows_each_get_a_new_task() {
        let root = project("two-windows");
        settle(&root);
        let sink = Arc::new(Recorded::default());
        let push = Push::new(sink.clone());
        Push::spawn(&push);
        push.watch("a", vec![cwd(&root)], false);
        push.watch("b", vec![cwd(&root)], false);
        let (a, b) = (sink.of("a"), sink.of("b"));
        assert_eq!(a.len(), 1, "{a:?}");
        assert_eq!(b.len(), 1, "{b:?}");
        assert!(a[0]["base"].is_null() && names(&a[0]) == ["t-1"], "{a:?}");
        assert_eq!(a[0]["seq"], b[0]["seq"]);
        let seq = a[0]["seq"].as_u64().unwrap();
        sink.clear();
        fs::write(root.join(".dispatch").join("plans").join("t-2.md"), "# Plan t-2: the second plan\n").unwrap();
        let start = Instant::now();
        let has_t2 = |pushes: &Vec<Value>| pushes.iter().filter(|push| push["tasks"].as_array().is_some_and(|tasks| tasks.iter().any(|task| task["name"] == "t-2"))).count();
        while has_t2(&sink.of("a")) == 0 {
            assert!(start.elapsed() < Duration::from_secs(10), "no push with t-2 in 10 s: {:?}", sink.of("a"));
            std::thread::sleep(Duration::from_millis(50));
        }
        // More reads of the burst change nothing more.
        std::thread::sleep(Duration::from_secs(1));
        for window in ["a", "b"] {
            let pushes = sink.of(window);
            assert_eq!(pushes.len(), 1, "one push for {window}: {pushes:?}");
            assert_eq!(has_t2(&pushes), 1);
            let push = &pushes[0];
            assert_eq!(push["base"], json!(seq));
            assert_eq!(push["seq"], json!(seq + 1));
            assert_eq!(push["names"], json!(["t-1", "t-2"]));
            assert_eq!(push["tasks"].as_array().unwrap().len(), 1, "only the changed task: {push}");
            assert!(push["rest"].is_object() && push["rest"].get("tasks").is_none());
        }
        drop(push);
        clean(&root);
    }

    /// A window that watches a folder again, or asks with `full`, gets a full list; the other
    /// window gets nothing then. A window that is gone gets nothing.
    #[test]
    fn push_a_window_that_watches_again_gets_a_full_list() {
        let root = project("again");
        settle(&root);
        let sink = Arc::new(Recorded::default());
        let push = Push::new(sink.clone());
        push.watch("a", vec![cwd(&root)], false);
        push.watch("b", vec![cwd(&root)], false);
        sink.clear();
        // The same folders: nothing new.
        push.watch("a", vec![cwd(&root)], false);
        assert!(sink.of("a").is_empty());
        // The window watched nothing in between, then the folder again.
        push.watch("a", vec![], false);
        push.watch("a", vec![cwd(&root)], false);
        // A new connection of the window asks for each list.
        push.watch("a", vec![cwd(&root)], true);
        // A window that was gone and connects again.
        push.forget("a");
        push.watch("a", vec![cwd(&root)], false);
        let pushes = sink.of("a");
        assert_eq!(pushes.len(), 3, "{pushes:?}");
        for full in &pushes {
            assert!(full["base"].is_null() && names(full) == ["t-1"], "{full}");
            assert_eq!(full["windows"], json!(["a"]));
        }
        assert!(sink.of("b").is_empty(), "the other window gets nothing: {:?}", sink.of("b"));
        // The gone window gets no change.
        push.forget("a");
        sink.clear();
        fs::write(root.join(".dispatch").join("plans").join("t-2.md"), "# Plan t-2\n").unwrap();
        settle(&root);
        push.tick();
        assert!(sink.of("a").is_empty());
        assert_eq!(sink.of("b").len(), 1);
        clean(&root);
    }

    /// With no change the thread pushes nothing.
    #[test]
    fn push_nothing_in_three_seconds_with_no_change() {
        let root = project("idle");
        settle(&root);
        let sink = Arc::new(Recorded::default());
        let push = Push::new(sink.clone());
        Push::spawn(&push);
        push.watch("a", vec![cwd(&root)], false);
        assert_eq!(sink.of("a").len(), 1);
        sink.clear();
        std::thread::sleep(Duration::from_secs(3));
        // The tick of 5 seconds too.
        push.tick();
        assert!(sink.of("a").is_empty(), "{:?}", sink.of("a"));
        drop(push);
        clean(&root);
    }

    /// A read that fails gives a push with its error, once.
    #[test]
    fn push_a_failed_read_gives_an_error() {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("dispatch-push-error-{nanos}")).join("missing");
        let sink = Arc::new(Recorded::default());
        let push = Push::new(sink.clone());
        push.watch("a", vec![cwd(&root)], false);
        let pushes = sink.of("a");
        assert_eq!(pushes.len(), 1, "{pushes:?}");
        assert!(pushes[0]["error"].as_str().is_some_and(|error| !error.is_empty()), "{}", pushes[0]);
        assert!(pushes[0]["base"].is_null() && pushes[0].get("list").is_none());
        push.tick();
        assert_eq!(sink.of("a").len(), 1, "the same error goes once");
    }
}
