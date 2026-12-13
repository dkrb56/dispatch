//! The watch of the task folders (ticket the-host-learns-of-a-change-from-the): the operating
//! system tells this process when an entry changed in the task folders or in the git folder of a
//! project, and `task_list_shared` then answers from memory while nothing changed.
//!
//! One watcher of the library `notify` serves the whole process. It watches a short list of
//! folders per project, each without its subfolders: nothing below `proof`, below `archive` or
//! below a work folder is watched, listed or counted, so a project stays watchable when those
//! grow. A signal sets the change mark of its project by its path alone, with no question to the
//! disk. A project read takes and clears the mark before it starts: a write during the read
//! causes the next read.
//!
//! This module knows no type of `pipeline`. `pipeline` gives it the folders and asks for the mark.

use std::collections::HashMap;
use std::path::{MAIN_SEPARATOR, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use notify::{Config, ErrorKind, Event, EventKind, EventKindMask, PathOp, RecommendedWatcher, Watcher};

/// The time between two full looks at a project: the safety net for a signal that was lost (user
/// decision 2).
const FULL_LOOK: Duration = Duration::from_secs(120);

/// A kept list with a fact of a living process or of a clock is read again after this time: such
/// a fact changes with no file change.
const PROCESS_FACT: Duration = Duration::from_secs(30);

/// A project with more watched folders than this is not watched.
const FOLDER_LIMIT: usize = 2000;

/// A project that no request asked for this long leaves the watch.
const IDLE: Duration = Duration::from_secs(30 * 60);

/// The test switch: the signals of the system are dropped.
static DROP_SIGNALS: AtomicBool = AtomicBool::new(false);
/// The test switch: the milliseconds between two full looks; 0 takes `FULL_LOOK`.
static FULL_LOOK_MS: AtomicU64 = AtomicU64::new(0);
/// The test switch: the limit of the watched folders of a project; 0 takes `FOLDER_LIMIT`.
static FOLDER_LIMIT_NOW: AtomicUsize = AtomicUsize::new(0);

/// A test drops the signals of the system for the whole process, or takes them again.
#[doc(hidden)]
pub fn test_drop_signals(drop: bool) {
    DROP_SIGNALS.store(drop, Ordering::SeqCst);
}

/// A test sets the time between two full looks for the whole process; none takes the 2 minutes.
#[doc(hidden)]
pub fn test_full_look(every: Option<Duration>) {
    FULL_LOOK_MS.store(every.map_or(0, |every| every.as_millis().max(1) as u64), Ordering::SeqCst);
}

/// A test sets the limit of the watched folders for the whole process; none takes the 2,000.
#[doc(hidden)]
pub fn test_folder_limit(limit: Option<usize>) {
    FOLDER_LIMIT_NOW.store(limit.unwrap_or(0), Ordering::SeqCst);
}

/// A test asks whether the change mark of a project is set; false without a record.
#[doc(hidden)]
pub fn test_marked(root: &Path) -> bool {
    state().records.get(root).is_some_and(|record| record.mark)
}

/// The time between two full looks.
pub(crate) fn full_look() -> Duration {
    match FULL_LOOK_MS.load(Ordering::SeqCst) {
        0 => FULL_LOOK,
        millis => Duration::from_millis(millis),
    }
}

fn folder_limit() -> usize {
    match FOLDER_LIMIT_NOW.load(Ordering::SeqCst) {
        0 => FOLDER_LIMIT,
        limit => limit,
    }
}

/// What a watched folder is: the kind gives the entries whose signals count.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    /// The task folder `.dispatch`.
    Tasks,
    /// `.dispatch/work`: the records of the work folders, and the work folders themselves.
    Work,
    /// Another folder in `.dispatch`, or a folder in `measure` or `checks`.
    Plain,
    /// The git folder of the project, or the common git folder.
    Git,
    /// `refs` of the common git folder, watched with its subfolders.
    Refs,
}

impl Kind {
    /// A signal for the entry `name` directly in a folder of this kind counts as a change. Not the
    /// entries `proof` and `archive` of the task folder (a new file below them changes their time)
    /// and not a work folder (a whole checkout); in the git folder not the objects, the logs, the
    /// worktrees, the lock files and `dispatch-tasks.index`. That file is the own index of the
    /// save of the task files, which each read can write: a save that fails writes it at each
    /// read, and its signal made each read cause the next one (measured 2026-12-14).
    fn counts(self, name: &str) -> bool {
        match self {
            Kind::Tasks => !matches!(name, "proof" | "archive"),
            Kind::Work => name.is_empty() || !name.bytes().all(|byte| byte.is_ascii_digit()),
            Kind::Plain => true,
            Kind::Git => !matches!(name, "objects" | "logs" | "worktrees" | "dispatch-tasks.index") && !name.ends_with(".lock"),
            Kind::Refs => !name.ends_with(".lock"),
        }
    }
}

/// The key of a path in the watch, by the rule of `look_key` of the task read: the file systems
/// of Windows and macOS match names without case. A path of a signal can have another case or
/// the prefix `\\?\`; the key has neither, and no separator at its end.
pub(crate) fn key(path: &Path) -> String {
    let text = path.to_string_lossy();
    #[cfg(windows)]
    let text = text.replace('/', "\\").to_lowercase();
    #[cfg(windows)]
    let text = text.strip_prefix("\\\\?\\").unwrap_or(&text);
    #[cfg(target_os = "macos")]
    let text = text.to_lowercase();
    text.trim_end_matches(MAIN_SEPARATOR).to_string()
}

/// The name of a folder as the key rule compares it.
fn name_key(name: &str) -> String {
    if cfg!(any(windows, target_os = "macos")) { name.to_lowercase() } else { name.to_string() }
}

/// The path as the signals of the system name it: macOS and Linux give the real path (the temp
/// folder of a Mac is below `/private`). Windows keeps the path: its real form has the prefix
/// `\\?\`, and its signals take the path of the watch.
fn resolved(path: &Path) -> PathBuf {
    if cfg!(windows) { path.to_path_buf() } else { std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()) }
}

/// One folder to watch.
#[derive(Clone, Debug, PartialEq)]
struct Folder {
    path: PathBuf,
    kind: Kind,
}

/// The folders to watch for a project, each without its subfolders but `refs`: the task folder,
/// each folder directly in it except `proof` and `archive`, each folder directly in `measure` and
/// in `checks`, and with `git` (the git folder and the common git folder) those two and `refs` of
/// the common one. `list` gives the names of the folders directly in a folder, none for a folder
/// that does not exist. It is asked for the task folder, `measure` and `checks` only.
fn folders_of(tasks: &Path, git: Option<(&Path, &Path)>, list: &dyn Fn(&Path) -> Option<Vec<String>>) -> Vec<Folder> {
    let mut folders = Vec::new();
    if let Some(names) = list(tasks) {
        folders.push(Folder { path: tasks.to_path_buf(), kind: Kind::Tasks });
        for name in names {
            let known = name_key(&name);
            if matches!(known.as_str(), "proof" | "archive") {
                continue;
            }
            let path = tasks.join(&name);
            if matches!(known.as_str(), "measure" | "checks") {
                folders.extend(list(&path).unwrap_or_default().into_iter().map(|inner| Folder { path: path.join(inner), kind: Kind::Plain }));
            }
            folders.push(Folder { path, kind: if known == "work" { Kind::Work } else { Kind::Plain } });
        }
    }
    if let Some((git_dir, common_dir)) = git {
        folders.push(Folder { path: git_dir.to_path_buf(), kind: Kind::Git });
        if key(common_dir) != key(git_dir) {
            folders.push(Folder { path: common_dir.to_path_buf(), kind: Kind::Git });
        }
        folders.push(Folder { path: common_dir.join("refs"), kind: Kind::Refs });
    }
    folders
}

/// The names of the folders directly in a folder of the disk; none when it cannot be listed.
fn list_folders(dir: &Path) -> Option<Vec<String>> {
    let entries = std::fs::read_dir(dir).ok()?;
    Some(entries.flatten().filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir())).filter_map(|entry| entry.file_name().into_string().ok()).collect())
}

/// The guard: why a project with `total` folders to watch is not watched; none at or below the limit.
fn over_limit(total: usize, limit: usize) -> Option<String> {
    (total > limit).then(|| format!("it has {total} folders to watch, and the limit is {limit}"))
}

/// The sentence that the task list of a project gives while it is not watched.
fn refusal(cause: &str) -> String {
    format!("Dispatch cannot watch this project for changes ({cause}). It looks at all files each 5 seconds, as before.")
}

/// A watched folder: its path as the watch got it, its kind and the projects that it counts for.
struct Watched {
    path: PathBuf,
    kind: Kind,
    roots: Vec<PathBuf>,
}

/// The watched folder that a signal for the path with this key counts for, by the path alone; none
/// for a signal that does not count. It counts for an entry directly in a watched folder (by the
/// rule of its kind), for a watched folder itself, and for a path at any depth below `refs`.
fn counting<'a>(folders: &'a HashMap<String, Watched>, path: &str) -> Option<&'a Watched> {
    let Some((parent, name)) = path.rsplit_once(MAIN_SEPARATOR) else { return folders.get(path) };
    if let Some(folder) = folders.get(parent) {
        return folder.kind.counts(name).then_some(folder);
    }
    if let Some(folder) = folders.get(path) {
        return Some(folder);
    }
    let mut above = parent;
    while let Some((next, _)) = above.rsplit_once(MAIN_SEPARATOR) {
        if let Some(folder) = folders.get(next) {
            return (folder.kind == Kind::Refs && Kind::Refs.counts(name)).then_some(folder);
        }
        above = next;
    }
    None
}

/// The counts of one project, for the tests and the proof.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    /// The reads of the whole project (`read_tasks`).
    pub reads: u64,
    /// The requests that computed the chat facts of a live task again, with no project read.
    pub chat_updates: u64,
    /// The requests that got the kept list with no file open.
    pub memory: u64,
    /// The project reads that were a full look.
    pub full_looks: u64,
    /// The watched folders of the project.
    pub folders: usize,
}

/// What the watch knows of one project.
struct Record {
    /// The key of the project folder, for a change marked by a path.
    key: String,
    /// The keys of its watched folders.
    folders: Vec<String>,
    /// The change mark: a signal counted since the last read took it.
    mark: bool,
    /// The next read lists and watches the folders again: a signal was lost or a watch ended.
    relist: bool,
    read: Option<Instant>,
    full: Option<Instant>,
    asked: Instant,
    /// Why the project is not watched; none for a watched project.
    not_watched: Option<String>,
    counts: Counts,
    counts_logged: Option<Instant>,
}

#[derive(Default)]
struct State {
    records: HashMap<PathBuf, Record>,
    folders: HashMap<String, Watched>,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);

/// The watcher of the process, made at the first use; the error text when the system gave none.
/// A call of the watcher waits for its thread, and that thread waits for `STATE` in `on_event`:
/// no caller holds `STATE` while it calls the watcher.
static WATCHER: Mutex<Option<Result<RecommendedWatcher, String>>> = Mutex::new(None);

/// A record exists: `mark_path` asks this before it builds a key, as each `write_file` calls it.
static ANY_RECORD: AtomicBool = AtomicBool::new(false);

struct Held(MutexGuard<'static, Option<State>>);

impl std::ops::Deref for Held {
    type Target = State;

    fn deref(&self) -> &State {
        self.0.as_ref().expect("the state is made in state()")
    }
}

impl std::ops::DerefMut for Held {
    fn deref_mut(&mut self) -> &mut State {
        self.0.as_mut().expect("the state is made in state()")
    }
}

fn state() -> Held {
    let mut held = STATE.lock().unwrap_or_else(PoisonError::into_inner);
    held.get_or_insert_with(State::default);
    Held(held)
}

/// Runs `run` with the watcher of the process; the error text when the system gave none.
fn with_watcher<R>(run: impl FnOnce(&mut RecommendedWatcher) -> R) -> Result<R, String> {
    let mut slot = WATCHER.lock().unwrap_or_else(PoisonError::into_inner);
    // No signals of a read or an open: the reads of Dispatch itself would set each mark again.
    let made = slot.get_or_insert_with(|| RecommendedWatcher::new(on_event, Config::default().with_event_kinds(EventKindMask::CORE)).map_err(|error| error.to_string()));
    match made {
        Ok(watcher) => Ok(run(watcher)),
        Err(error) => Err(error.clone()),
    }
}

/// The switch `DISPATCH_WATCH_LOG`: the signals that count, each request and the counts go to stderr.
pub(crate) fn log_on() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| std::env::var_os("DISPATCH_WATCH_LOG").is_some_and(|value| !value.is_empty() && value != "0"))
}

fn unix_millis() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis())
}

/// A signal of the system, on the thread of the watcher. A signal with a path sets the mark of the
/// projects of its watched folder when it counts. An error, a rescan flag or a signal with no path
/// says that signals were lost: each project gets its mark and a new list of its watched folders.
fn on_event(result: notify::Result<Event>) {
    if DROP_SIGNALS.load(Ordering::SeqCst) {
        return;
    }
    let mut state = state();
    let event = match result {
        Ok(event) if !event.need_rescan() && !event.paths.is_empty() => event,
        other => {
            if log_on() {
                let why = match &other {
                    Ok(event) if event.need_rescan() => "the system asks for a new look".to_string(),
                    Ok(_) => "a signal with no path".to_string(),
                    Err(error) => error.to_string(),
                };
                eprintln!("watch: t={} signal lost={why}", unix_millis());
            }
            for record in state.records.values_mut() {
                (record.mark, record.relist) = (true, true);
            }
            return;
        }
    };
    if matches!(event.kind, EventKind::Access(_)) {
        return;
    }
    for path in &event.paths {
        let path_key = key(path);
        let Some(folder) = counting(&state.folders, &path_key) else { continue };
        let roots = folder.roots.clone();
        // A watched folder that left: its watch ended with it, so the next read watches again.
        let left = matches!(event.kind, EventKind::Remove(_)) && state.folders.contains_key(&path_key);
        for root in &roots {
            if let Some(record) = state.records.get_mut(root) {
                record.mark = true;
                record.relist |= left;
            }
        }
        if log_on() {
            eprintln!("watch: t={} signal path={}", unix_millis(), path.display());
        }
    }
}

/// What a request learns of its project from the watch.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Ask {
    /// The watch has a record of the project: a read of it began before.
    pub(crate) known: bool,
    /// Why the project is not watched.
    pub(crate) not_watched: Option<String>,
    /// The change mark is set.
    pub(crate) mark: bool,
    /// The time since the end of the last read; none before it.
    pub(crate) since_read: Option<Duration>,
    /// The time since the last full look began; none before it.
    pub(crate) since_full: Option<Duration>,
}

/// A request for the project arrived: notes its time and gives what the watch knows. It makes no
/// record: the first read does.
pub(crate) fn ask(root: &Path) -> Ask {
    let mut state = state();
    let Some(record) = state.records.get_mut(root) else { return Ask::default() };
    record.asked = Instant::now();
    Ask { known: true, not_watched: record.not_watched.clone(), mark: record.mark, since_read: record.read.map(|at| at.elapsed()), since_full: record.full.map(|at| at.elapsed()) }
}

/// Why a request reads the project.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Why {
    /// No list of the project is kept.
    First,
    /// The project is not watched: each request reads it, as before the watch.
    Unwatched,
    /// The full look is due.
    Full,
    /// A signal set the change mark.
    Signal,
    /// The kept list holds a fact of a living process or of a clock.
    Process,
    /// `git status` gives other lines than the kept list.
    Git,
    /// A chat file changed, and the task files follow that chat.
    Chat,
}

impl Why {
    /// The word of the reason in the log of `DISPATCH_WATCH_LOG`.
    pub(crate) fn word(self) -> &'static str {
        match self {
            Why::First => "first",
            Why::Unwatched => "unwatched",
            Why::Full => "full",
            Why::Signal => "signal",
            Why::Process => "process",
            Why::Git => "git",
            Why::Chat => "chat",
        }
    }
}

/// Rules 1 to 4 of the answer: why the request reads the project, and whether that read is a full
/// look (it finds the project again and lists the watched folders again). None: the kept list
/// holds as far as the watch knows, and the chat files and `git status` decide. `kept` says that
/// a list of the project is kept, `living` that it holds a fact of a living process or of a clock.
pub(crate) fn why_read(ask: &Ask, kept: bool, living: bool, full_every: Duration) -> Option<(Why, bool)> {
    let full_due = ask.since_full.is_none_or(|age| age >= full_every);
    if !ask.known {
        return Some((Why::First, full_due));
    }
    if ask.not_watched.is_some() {
        return Some((Why::Unwatched, full_due));
    }
    if !kept {
        return Some((Why::First, full_due));
    }
    if full_due {
        return Some((Why::Full, true));
    }
    if ask.mark {
        return Some((Why::Signal, false));
    }
    if living && ask.since_read.is_none_or(|age| age >= PROCESS_FACT) {
        return Some((Why::Process, false));
    }
    None
}

/// Takes the folders of a project out of the watch; gives those that no other project uses.
fn forget_folders(state: &mut State, root: &Path, keys: &[String]) -> Vec<PathBuf> {
    let mut unused = Vec::new();
    for folder_key in keys {
        let Some(folder) = state.folders.get_mut(folder_key) else { continue };
        folder.roots.retain(|known| known != root);
        if folder.roots.is_empty() {
            unused.extend(state.folders.remove(folder_key).map(|folder| folder.path));
        }
    }
    unused
}

/// The project is not watched from now on: its folders leave the watch, and its record keeps the
/// reason. The reason goes to the log one time.
fn refuse(root: &Path, cause: &str) -> String {
    let reason = refusal(cause);
    let unused = {
        let mut state = state();
        let keys = state.records.get_mut(root).map(|record| std::mem::take(&mut record.folders)).unwrap_or_default();
        let unused = forget_folders(&mut state, root, &keys);
        if let Some(record) = state.records.get_mut(root) {
            if record.not_watched.as_deref() != Some(reason.as_str()) {
                eprintln!("watch: {}: {reason}", root.display());
            }
            record.not_watched = Some(reason.clone());
            record.counts.folders = 0;
        }
        unused
    };
    if !unused.is_empty() {
        let _ = with_watcher(|watcher| unused.iter().for_each(|path| drop(watcher.unwatch(path))));
    }
    reason
}

/// A project read begins. It takes and clears the change mark first: a write during the read sets
/// it again and causes the next read. Then it watches the folders that are new in the task folder,
/// in `measure` and in `checks`. With `full` (a full look), at the first read, and after a lost
/// signal it lists and watches each folder again, the git folders too, and it tries a project
/// again that was not watched. `git` is the git folder and the common git folder of the project.
/// Gives the reason when the project is not watched.
pub(crate) fn begin_read(root: &Path, tasks: &Path, git: Option<(&Path, &Path)>, full: bool) -> Option<String> {
    let (all, known, refused) = {
        let mut state = state();
        let record = state.records.entry(root.to_path_buf()).or_insert_with(|| Record {
            key: key(root),
            folders: Vec::new(),
            mark: false,
            relist: false,
            read: None,
            full: None,
            asked: Instant::now(),
            not_watched: None,
            counts: Counts::default(),
            counts_logged: None,
        });
        ANY_RECORD.store(true, Ordering::SeqCst);
        record.mark = false;
        let first = record.full.is_none();
        if full || first {
            record.full = Some(Instant::now());
        }
        let all = full || first || std::mem::take(&mut record.relist);
        (all, record.folders.clone(), record.not_watched.clone())
    };
    // A project that is not watched is tried again at a full look only.
    if !all && refused.is_some() {
        return refused;
    }
    let (tasks, git) = (resolved(tasks), git.map(|(git_dir, common_dir)| (resolved(git_dir), resolved(common_dir))));
    let wanted = folders_of(&tasks, git.as_ref().filter(|_| all).map(|(git_dir, common_dir)| (git_dir.as_path(), common_dir.as_path())), &list_folders);
    let wanted: Vec<(String, Folder)> = wanted.into_iter().map(|folder| (key(&folder.path), folder)).collect();
    let fresh: Vec<&(String, Folder)> = wanted.iter().filter(|(folder_key, _)| all || !known.contains(folder_key)).collect();
    if fresh.is_empty() && !all {
        return None;
    }
    let total = if all { wanted.len() } else { known.len() + fresh.len() };
    if let Some(cause) = over_limit(total, folder_limit()) {
        return Some(refuse(root, &cause));
    }
    // The folders go into the list before their watch starts: a signal that comes at once counts.
    let unused = {
        let mut state = state();
        for (folder_key, folder) in &fresh {
            let watched = state.folders.entry(folder_key.clone()).or_insert_with(|| Watched { path: folder.path.clone(), kind: folder.kind, roots: Vec::new() });
            if !watched.roots.iter().any(|known| known == root) {
                watched.roots.push(root.to_path_buf());
            }
        }
        let gone: Vec<String> = if all { known.iter().filter(|known| !wanted.iter().any(|(folder_key, _)| folder_key == *known)).cloned().collect() } else { Vec::new() };
        let unused = forget_folders(&mut state, root, &gone);
        if let Some(record) = state.records.get_mut(root) {
            record.folders = if all { wanted.iter().map(|(folder_key, _)| folder_key.clone()).collect() } else { known.iter().cloned().chain(fresh.iter().map(|(folder_key, _)| folder_key.clone())).collect() };
            record.counts.folders = record.folders.len();
        }
        unused
    };
    let mut ops: Vec<PathOp> = fresh.iter().map(|(_, folder)| if folder.kind == Kind::Refs { PathOp::watch_recursive(&folder.path) } else { PathOp::watch_non_recursive(&folder.path) }).collect();
    // The paths that the watcher did not take because their folder left since the list.
    let mut missing: Vec<PathBuf> = Vec::new();
    let watched = with_watcher(|watcher| {
        for path in &unused {
            let _ = watcher.unwatch(path);
        }
        // One batch: the watcher of macOS builds its stream once for it.
        loop {
            match watcher.update_paths(std::mem::take(&mut ops)) {
                Ok(()) => return Ok(()),
                Err(error) => match (&error.source.kind, error.origin) {
                    (ErrorKind::PathNotFound, Some(origin)) => {
                        missing.push(origin.into_path());
                        ops = error.remaining;
                    }
                    (_, origin) => return Err(match origin {
                        Some(origin) => format!("the system refused the watch of {}: {}", origin.as_path().display(), error.source),
                        None => format!("the system refused the watch: {}", error.source),
                    }),
                },
            }
        }
    });
    let cause = match watched {
        Ok(Ok(())) => None,
        Ok(Err(cause)) => Some(cause),
        Err(error) => Some(format!("the system gave no watcher: {error}")),
    };
    if let Some(cause) = cause {
        return Some(refuse(root, &cause));
    }
    let mut state = state();
    let missing: Vec<String> = missing.iter().map(|path| key(path)).collect();
    let _ = forget_folders(&mut state, root, &missing);
    if let Some(record) = state.records.get_mut(root) {
        record.folders.retain(|folder_key| !missing.contains(folder_key));
        record.counts.folders = record.folders.len();
        record.not_watched = None;
    }
    None
}

/// A project read ended with a list: counts it, as a full look with `full`, and notes its time.
pub(crate) fn note_read(root: &Path, full: bool) {
    if let Some(record) = state().records.get_mut(root) {
        record.read = Some(Instant::now());
        record.counts.reads += 1;
        record.counts.full_looks += u64::from(full);
    }
}

/// A request got the kept list with no file open.
pub(crate) fn note_memory(root: &Path) {
    if let Some(record) = state().records.get_mut(root) {
        record.counts.memory += 1;
    }
}

/// A request computed the chat facts of a live task again, with no project read.
pub(crate) fn note_chat(root: &Path) {
    if let Some(record) = state().records.get_mut(root) {
        record.counts.chat_updates += 1;
    }
}

/// Marks the project changed by hand: Dispatch itself changed it, and the answer after a click
/// must not wait for the signal of the system.
pub(crate) fn mark(root: &Path) {
    if !ANY_RECORD.load(Ordering::SeqCst) {
        return;
    }
    if let Some(record) = state().records.get_mut(root) {
        record.mark = true;
    }
}

/// Marks each project changed that holds the path. Each `write_file` calls it.
pub(crate) fn mark_path(path: &Path) {
    if !ANY_RECORD.load(Ordering::SeqCst) {
        return;
    }
    let path = key(path);
    for record in state().records.values_mut() {
        if path.strip_prefix(record.key.as_str()).is_some_and(|rest| rest.is_empty() || rest.starts_with(MAIN_SEPARATOR)) {
            record.mark = true;
        }
    }
}

/// Takes a project out of the watch: its read failed or its folder is gone.
pub(crate) fn drop_project(root: &Path) {
    let unused = {
        let mut state = state();
        let Some(record) = state.records.remove(root) else { return };
        forget_folders(&mut state, root, &record.folders)
    };
    if !unused.is_empty() {
        let _ = with_watcher(|watcher| unused.iter().for_each(|path| drop(watcher.unwatch(path))));
    }
}

/// Takes each project out of the watch that no request asked for 30 minutes, and gives them: the
/// caller drops what it keeps of them.
pub(crate) fn drop_idle() -> Vec<PathBuf> {
    let idle: Vec<PathBuf> = state().records.iter().filter(|(_, record)| record.asked.elapsed() >= IDLE).map(|(root, _)| root.clone()).collect();
    idle.iter().for_each(|root| drop_project(root));
    idle
}

/// The counts of a project; none for a project without a record.
pub fn counts(root: &Path) -> Option<Counts> {
    state().records.get(root).map(|record| record.counts)
}

/// The watched folders of the whole process.
pub fn watched_folders() -> usize {
    state().folders.len()
}

/// With `DISPATCH_WATCH_LOG`: one line for a request with its answer (`memory`, `chat`, `read` or
/// `unwatched`), the reason of a read and the milliseconds of each part, and the counts of the
/// project each minute. The project folder ends each line.
pub(crate) fn log_request(root: &Path, answer: &str, reason: &str, total: Duration, parts: &[(&str, Duration)]) {
    if !log_on() {
        return;
    }
    let parts: String = parts.iter().map(|(name, time)| format!("{name}_ms={} ", time.as_millis())).collect();
    eprintln!("watch: t={} request answer={answer} reason={reason} ms={} {parts}project={}", unix_millis(), total.as_millis(), root.display());
    let mut state = state();
    let Some(record) = state.records.get_mut(root) else { return };
    if record.counts_logged.is_none_or(|at| at.elapsed() >= Duration::from_secs(60)) {
        record.counts_logged = Some(Instant::now());
        let counts = record.counts;
        eprintln!("watch: t={} counts reads={} chat_updates={} memory={} full_looks={} folders={} project={}", unix_millis(), counts.reads, counts.chat_updates, counts.memory, counts.full_looks, counts.folders, root.display());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// A path of the test from its parts, with the separator of this system.
    fn at(parts: &[&str]) -> PathBuf {
        let mut path = PathBuf::from(if cfg!(windows) { "C:\\p" } else { "/p" });
        path.extend(parts);
        path
    }

    /// The lister of a made-up project: the folders of the task folder, of `measure` and of
    /// `checks`. It notes each folder that it was asked for.
    fn lister<'a>(asked: &'a RefCell<Vec<PathBuf>>, proof: usize) -> impl Fn(&Path) -> Option<Vec<String>> + 'a {
        move |dir: &Path| {
            asked.borrow_mut().push(dir.to_path_buf());
            let names = |names: &[&str]| Some(names.iter().map(|name| name.to_string()).collect::<Vec<String>>());
            if dir == at(&[".dispatch"]) {
                names(&["plans", "briefs", "logs", "work", "proof", "archive", "measure", "checks", "merge"])
            } else if dir == at(&[".dispatch", "measure"]) {
                names(&["t-1", "t-2"])
            } else if dir == at(&[".dispatch", "checks"]) {
                names(&["t-1"])
            } else if dir == at(&[".dispatch", "proof"]) {
                Some((0..proof).map(|n| format!("t-{n}")).collect())
            } else {
                None
            }
        }
    }

    #[test]
    fn the_watched_folders_leave_proof_archive_and_the_work_folders_out() {
        let asked = RefCell::new(Vec::new());
        let tasks = at(&[".dispatch"]);
        let (git_dir, common_dir) = (at(&[".git"]), at(&[".git"]));
        let folders = folders_of(&tasks, Some((&git_dir, &common_dir)), &lister(&asked, 0));
        let mut paths: Vec<(PathBuf, Kind)> = folders.into_iter().map(|folder| (folder.path, folder.kind)).collect();
        paths.sort_by(|a, b| a.0.cmp(&b.0));
        let mut expected = vec![
            (at(&[".dispatch"]), Kind::Tasks),
            (at(&[".dispatch", "briefs"]), Kind::Plain),
            (at(&[".dispatch", "checks"]), Kind::Plain),
            (at(&[".dispatch", "checks", "t-1"]), Kind::Plain),
            (at(&[".dispatch", "logs"]), Kind::Plain),
            (at(&[".dispatch", "measure"]), Kind::Plain),
            (at(&[".dispatch", "measure", "t-1"]), Kind::Plain),
            (at(&[".dispatch", "measure", "t-2"]), Kind::Plain),
            (at(&[".dispatch", "merge"]), Kind::Plain),
            (at(&[".dispatch", "plans"]), Kind::Plain),
            (at(&[".dispatch", "work"]), Kind::Work),
            (at(&[".git"]), Kind::Git),
            (at(&[".git", "refs"]), Kind::Refs),
        ];
        expected.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(paths, expected);
        // Nothing below `proof`, `archive` or `work` is listed.
        assert_eq!(*asked.borrow(), [at(&[".dispatch"]), at(&[".dispatch", "measure"]), at(&[".dispatch", "checks"])]);
    }

    #[test]
    fn a_large_proof_folder_adds_no_watched_folder() {
        let tasks = at(&[".dispatch"]);
        let (small, large) = (RefCell::new(Vec::new()), RefCell::new(Vec::new()));
        let without = folders_of(&tasks, None, &lister(&small, 0));
        let with = folders_of(&tasks, None, &lister(&large, 2100));
        assert_eq!(without, with);
        assert_eq!(with.len(), 11);
        assert!(!large.borrow().contains(&at(&[".dispatch", "proof"])));
    }

    #[test]
    fn a_work_folder_in_another_git_folder_watches_both_git_folders() {
        let tasks = at(&[".dispatch"]);
        let (git_dir, common_dir) = (at(&["main", ".git", "worktrees", "p"]), at(&["main", ".git"]));
        let folders = folders_of(&tasks, Some((&git_dir, &common_dir)), &|_| None);
        let paths: Vec<(PathBuf, Kind)> = folders.into_iter().map(|folder| (folder.path, folder.kind)).collect();
        assert_eq!(paths, [(git_dir.clone(), Kind::Git), (common_dir.clone(), Kind::Git), (common_dir.join("refs"), Kind::Refs)]);
        // A project with no task folder and no git watches nothing.
        assert!(folders_of(&tasks, None, &|_| None).is_empty());
    }

    /// The watched folders of the made-up project as the watch holds them.
    fn watched() -> HashMap<String, Watched> {
        let asked = RefCell::new(Vec::new());
        let (git_dir, common_dir) = (at(&[".git"]), at(&[".git"]));
        let folders = folders_of(&at(&[".dispatch"]), Some((&git_dir, &common_dir)), &lister(&asked, 0));
        folders.into_iter().map(|folder| (key(&folder.path), Watched { path: folder.path, kind: folder.kind, roots: vec![at(&[])] })).collect()
    }

    #[test]
    fn a_signal_counts_by_its_path() {
        let folders = watched();
        let counts = |parts: &[&str]| counting(&folders, &key(&at(parts))).is_some();
        // An entry directly in a watched folder: a state file, a plan, a report, a brief, a ticket line.
        assert!(counts(&[".dispatch", "t-1.state"]));
        assert!(counts(&[".dispatch", "t-1.md"]));
        assert!(counts(&[".dispatch", "tickets.jsonl"]));
        assert!(counts(&[".dispatch", "plans", "t-1.md"]));
        assert!(counts(&[".dispatch", "briefs", "t-1.md"]));
        assert!(counts(&[".dispatch", "measure", "t-1", "changed.txt"]));
        assert!(counts(&[".dispatch", "checks", "t-1", "run.log"]));
        // A watched folder itself, and a new folder in the task folder.
        assert!(counts(&[".dispatch"]));
        assert!(counts(&[".dispatch", "plans"]));
        assert!(counts(&[".dispatch", "new-tickets"]));
        // The record of a work folder counts; the work folder (a checkout) does not.
        assert!(counts(&[".dispatch", "work", "1.record"]));
        assert!(counts(&[".dispatch", "work", "1-setup.log"]));
        assert!(!counts(&[".dispatch", "work", "1"]));
        assert!(!counts(&[".dispatch", "work", "12"]));
        assert!(!counts(&[".dispatch", "work", "1", "src", "main.rs"]));
        // `proof` and `archive`: not their entry in the task folder, and nothing below them.
        assert!(!counts(&[".dispatch", "proof"]));
        assert!(!counts(&[".dispatch", "archive"]));
        assert!(!counts(&[".dispatch", "proof", "t-1"]));
        assert!(!counts(&[".dispatch", "proof", "t-1", "out.txt"]));
        assert!(!counts(&[".dispatch", "archive", "tasks", "t-0", "t-0.md"]));
        // Deeper than one entry below a watched folder.
        assert!(!counts(&[".dispatch", "plans", "old", "t-1.md"]));
        assert!(!counts(&[".dispatch", "measure", "t-1", "deep", "x.txt"]));
        // The git folder: HEAD, the index and the packed refs count; the objects, the logs, the
        // worktrees, a lock file and the index of the save of the task files do not. Below `refs`
        // each depth counts.
        assert!(counts(&[".git", "HEAD"]));
        assert!(counts(&[".git", "index"]));
        assert!(counts(&[".git", "packed-refs"]));
        assert!(counts(&[".git", "refs"]));
        assert!(counts(&[".git", "refs", "heads", "task", "t-1"]));
        assert!(counts(&[".git", "refs", "remotes", "origin", "dispatch", "tasks"]));
        assert!(!counts(&[".git", "objects"]));
        assert!(!counts(&[".git", "logs"]));
        assert!(!counts(&[".git", "worktrees"]));
        assert!(!counts(&[".git", "index.lock"]));
        assert!(!counts(&[".git", "dispatch-tasks.index"]));
        assert!(!counts(&[".git", "refs", "heads", "main.lock"]));
        assert!(!counts(&[".git", "objects", "ab", "cdef"]));
        // Outside the watched folders.
        assert!(!counts(&["src", "main.rs"]));
        assert!(!counts(&[]));
    }

    #[cfg(windows)]
    #[test]
    fn a_signal_path_with_another_case_or_the_long_prefix_counts() {
        let folders = watched();
        assert!(counting(&folders, &key(Path::new("\\\\?\\c:\\P\\.DISPATCH\\T-1.state"))).is_some());
        assert!(counting(&folders, &key(Path::new("C:/p/.dispatch/plans/t-1.md"))).is_some());
        assert!(counting(&folders, &key(Path::new("c:\\p\\.dispatch\\PROOF"))).is_none());
        assert_eq!(key(Path::new("C:\\P\\.dispatch\\")), "c:\\p\\.dispatch");
    }

    #[test]
    fn the_guard_refuses_a_project_above_the_limit() {
        assert_eq!(over_limit(2000, 2000), None);
        assert_eq!(over_limit(3, 3), None);
        let cause = over_limit(2001, 2000).unwrap();
        assert_eq!(cause, "it has 2001 folders to watch, and the limit is 2000");
        assert_eq!(refusal(&cause), "Dispatch cannot watch this project for changes (it has 2001 folders to watch, and the limit is 2000). It looks at all files each 5 seconds, as before.");
    }

    #[test]
    fn the_rules_of_the_answer_with_given_times() {
        let seconds = Duration::from_secs;
        let every = seconds(120);
        let quiet = Ask { known: true, not_watched: None, mark: false, since_read: Some(seconds(10)), since_full: Some(seconds(50)) };
        // A watched project with a kept list, no mark and a young full look: the memory can answer.
        assert_eq!(why_read(&quiet, true, false, every), None);
        // Rule 1: no record, no kept list, or a project that is not watched.
        assert_eq!(why_read(&Ask::default(), false, false, every), Some((Why::First, true)));
        assert_eq!(why_read(&quiet, false, false, every), Some((Why::First, false)));
        let unwatched = Ask { not_watched: Some("why".to_string()), ..quiet.clone() };
        assert_eq!(why_read(&unwatched, true, false, every), Some((Why::Unwatched, false)));
        assert_eq!(why_read(&unwatched, false, false, every), Some((Why::Unwatched, false)));
        assert_eq!(why_read(&Ask { since_full: Some(seconds(120)), ..unwatched }, true, false, every), Some((Why::Unwatched, true)));
        // Rule 2: the change mark.
        assert_eq!(why_read(&Ask { mark: true, ..quiet.clone() }, true, false, every), Some((Why::Signal, false)));
        // Rule 3: the full look after 2 minutes, also with a mark.
        assert_eq!(why_read(&Ask { since_full: Some(seconds(119)), ..quiet.clone() }, true, false, every), None);
        assert_eq!(why_read(&Ask { since_full: Some(seconds(120)), ..quiet.clone() }, true, false, every), Some((Why::Full, true)));
        assert_eq!(why_read(&Ask { since_full: Some(seconds(300)), mark: true, ..quiet.clone() }, true, false, every), Some((Why::Full, true)));
        // Rule 4: a fact of a living process or of a clock holds for 30 seconds.
        assert_eq!(why_read(&Ask { since_read: Some(seconds(29)), ..quiet.clone() }, true, true, every), None);
        assert_eq!(why_read(&Ask { since_read: Some(seconds(30)), ..quiet.clone() }, true, true, every), Some((Why::Process, false)));
        assert_eq!(why_read(&Ask { since_read: Some(seconds(3000)), ..quiet }, true, false, every), None);
    }
}
