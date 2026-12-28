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
//! The watch also keeps the paths that had a signal (ticket a-change-of-a-task-file-lists-only-its):
//! each path below the task folder one time, and the flag "more than task files changed" for a
//! signal of git, a lost signal and a burst. The read takes them with the mark, and `pipeline`
//! reads only the tasks of these paths again when the flag is not set.
//!
//! The watch also keeps the setup mark of each project (ticket the-setup-read-answers-from-memory):
//! a signal for a file that the setup read reads, a counted signal of git, a lost signal and a mark
//! by hand set it. `pipeline_plan_shared` answers from its kept setup while the mark is not set. The
//! setup read gives the watch its paths, and the watch adds the project root and `.claude` as
//! folders of the kind `Setup`, each without its subfolders: their signals set only the setup mark.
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

/// The watch keeps at most this many changed paths of one project (ticket
/// a-change-of-a-task-file-lists-only-its). One more path sets the flag "more than task files
/// changed": after a burst (a checkout, the archive) one project read costs less than many small
/// builds. A first value with no measurement.
const PATH_LIMIT: usize = 32;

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

/// A test asks whether the setup mark of a project is set; false without a record.
#[doc(hidden)]
pub fn test_setup_marked(root: &Path) -> bool {
    state().records.get(root).is_some_and(|record| record.setup)
}

/// The projects whose signals a lib test drops. The lib tests run side by side in one process, so
/// such a test cannot take the switch of the whole process.
#[cfg(test)]
static DROP_ROOTS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// A lib test drops the signals of the system for one project, or takes them again.
#[cfg(test)]
pub(crate) fn test_drop_signals_of(root: &Path, drop: bool) {
    let mut roots = DROP_ROOTS.lock().unwrap_or_else(PoisonError::into_inner);
    roots.retain(|known| known != root);
    if drop {
        roots.push(root.to_path_buf());
    }
}

/// A lib test makes the full look of one project due: its last full look was `FULL_LOOK` ago.
#[cfg(test)]
pub(crate) fn test_full_look_due(root: &Path) {
    if let Some(record) = state().records.get_mut(root) {
        record.full = Instant::now().checked_sub(FULL_LOOK);
    }
}

/// A lib test sends an error of the system that names `path`, as a watch that ended gives it.
#[cfg(test)]
pub(crate) fn test_lost_signal_at(path: &Path) {
    on_event(Err(notify::Error::generic("a lost signal of a lib test").add_path(path.to_path_buf())));
}

/// The trail of each project for the message of a lib test that fails: each signal that counts,
/// each mark by hand, each start of a read and each request that is no answer from memory, with
/// the milliseconds of the clock. The watch log hides such a failure, and it goes to no test.
#[cfg(test)]
static TRAIL: Mutex<Vec<(PathBuf, String)>> = Mutex::new(Vec::new());

#[cfg(test)]
fn trail(root: &Path, what: String) {
    let mut lines = TRAIL.lock().unwrap_or_else(PoisonError::into_inner);
    if lines.len() >= 20_000 {
        lines.drain(..10_000);
    }
    lines.push((root.to_path_buf(), format!("{} {what}", unix_millis() % 1_000_000)));
}

/// The trail of one project, the oldest line first.
#[cfg(test)]
pub(crate) fn test_trail(root: &Path) -> Vec<String> {
    TRAIL.lock().unwrap_or_else(PoisonError::into_inner).iter().filter(|(known, _)| known == root).map(|(_, line)| line.clone()).collect()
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
    /// The project root or `.claude` (ticket the-setup-read-answers-from-memory): its signals set
    /// only the setup mark, never the change mark of the task list. The root of a project gets many
    /// signals (a build, a code edit).
    Setup,
    /// `~/.claude/projects` with its subfolders: the chat folders (ticket
    /// the-worker-list-and-the-chat-list-learn). Its signals set only the marks of the Claude
    /// record, never a mark of a project: a chat file of a run changes all the time.
    ClaudeChats,
    /// `~/.claude/jobs` with its subfolders: the folders of the background jobs.
    ClaudeJobs,
    /// `~/.claude/sessions` without its subfolders: one file per running session.
    ClaudeSessions,
}

impl Kind {
    /// A signal for the entry `name` directly in a folder of this kind counts as a change. Not the
    /// entries `proof` and `archive` of the task folder (a new file below them changes their time)
    /// and not a work folder (a whole checkout); in the git folder not the objects, the logs, the
    /// worktrees, the lock files and `dispatch-tasks.index`. That file is the own index of the
    /// save of the task files, which each read can write: a save that fails writes it at each
    /// read, and its signal made each read cause the next one (measured 2026-12-14). For `refs`
    /// the name is the key of the whole path below it (`refs_counts`).
    fn counts(self, name: &str) -> bool {
        match self {
            Kind::Tasks => !matches!(name, "proof" | "archive"),
            Kind::Work => name.is_empty() || !name.bytes().all(|byte| byte.is_ascii_digit()),
            Kind::Plain => true,
            Kind::Git => !matches!(name, "objects" | "logs" | "worktrees" | "dispatch-tasks.index") && !name.ends_with(".lock"),
            Kind::Refs => refs_counts(name),
            Kind::Setup | Kind::ClaudeChats | Kind::ClaudeJobs | Kind::ClaudeSessions => false,
        }
    }
}

/// How a signal for a setup path counts (ticket the-setup-read-answers-from-memory).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SetupRule {
    /// A file that the setup read reads: each signal counts.
    File,
    /// A folder whose presence the setup read asks: only a make, a removal or a rename counts. On
    /// Windows a folder entry gets a signal at each new entry in it.
    Presence,
    /// A folder whose entries the setup read reads: a signal for the folder or for an entry directly
    /// in it counts.
    Content,
}

/// The paths of the setup read of a project, as `pipeline` builds them from the paths of `Project`.
#[derive(Clone, Debug, Default)]
pub(crate) struct SetupPaths {
    /// The files that the setup read reads.
    pub(crate) files: Vec<PathBuf>,
    /// The folders whose presence the setup read asks.
    pub(crate) presence: Vec<PathBuf>,
    /// The folders whose entries the setup read reads.
    pub(crate) content: Vec<PathBuf>,
    /// The folders to watch for the setup, each without its subfolders: the root and `.claude`.
    pub(crate) folders: Vec<PathBuf>,
}

/// The event is a make, a removal or a rename: the presence of a folder can have changed.
fn presence_changed(kind: &EventKind) -> bool {
    matches!(kind, EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(notify::event::ModifyKind::Name(_)))
}

/// The projects whose setup mark a signal for the path with this key sets, by the setup paths of
/// the watch and the kind of the event.
fn setup_roots(setup: &HashMap<String, Vec<(PathBuf, SetupRule)>>, path: &str, kind: &EventKind) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    for (root, rule) in setup.get(path).into_iter().flatten() {
        if *rule != SetupRule::Presence || presence_changed(kind) {
            roots.push(root.clone());
        }
    }
    if let Some((parent, _)) = path.rsplit_once(MAIN_SEPARATOR) {
        for (root, rule) in setup.get(parent).into_iter().flatten() {
            if *rule == SetupRule::Content {
                roots.push(root.clone());
            }
        }
    }
    roots.dedup();
    roots
}

/// A signal for the path with the key `below` under `refs` counts as a change of git. Not a lock
/// file, and not the branch of the save of the task files: `heads/dispatch/tasks`, its copy
/// `remotes/<name>/dispatch/tasks` and the folder `dispatch` above each. The save of Dispatch moves
/// that branch at each change of a task file, and its push moves the copy; no card shows the
/// branch, and the full look finds a change of it by another program (ticket
/// the-git-ticket-action-and-save-steps-run).
fn refs_counts(below: &str) -> bool {
    if below.ends_with(".lock") {
        return false;
    }
    let names: Vec<&str> = below.split(MAIN_SEPARATOR).collect();
    let of_save = |rest: &[&str]| matches!(rest, ["dispatch"] | ["dispatch", "tasks"]);
    match names.as_slice() {
        ["heads", rest @ ..] => !of_save(rest),
        ["remotes", _, rest @ ..] => !of_save(rest),
        _ => true,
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

/// The folders that can be new after the changed `paths` (each the part below the task folder),
/// with no list of a folder that no path names (ticket a-change-of-a-task-file-lists-only-its): a
/// change of a plan lists nothing. A path directly in the task folder lists the task folder; a
/// path directly in `measure` or in `checks`, or that folder itself, lists that folder. The kinds
/// are those of `folders_of`.
fn folders_after(tasks: &Path, paths: &[String], list: &dyn Fn(&Path) -> Option<Vec<String>>) -> Vec<Folder> {
    // The first name of each path, and whether the path has one, two or more names.
    let parts: Vec<(String, usize)> = paths.iter().map(|path| (name_key(path.split(MAIN_SEPARATOR).next().unwrap_or_default()), path.split(MAIN_SEPARATOR).count())).collect();
    let named = |folder: &str| parts.iter().any(|(first, names)| first == folder && *names <= 2);
    let mut folders = Vec::new();
    if parts.iter().any(|(_, names)| *names == 1) {
        for name in list(tasks).unwrap_or_default() {
            let known = name_key(&name);
            if !matches!(known.as_str(), "proof" | "archive") {
                folders.push(Folder { path: tasks.join(&name), kind: if known == "work" { Kind::Work } else { Kind::Plain } });
            }
        }
    }
    for name in ["measure", "checks"] {
        if named(name) {
            let path = tasks.join(name);
            folders.extend(list(&path).unwrap_or_default().into_iter().map(|inner| Folder { path: path.join(inner), kind: Kind::Plain }));
        }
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
/// rule of its kind), for a watched folder itself, and for a path at any depth below `refs` by the
/// rule of `refs_counts`.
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
            return (folder.kind == Kind::Refs && Kind::Refs.counts(&path[next.len() + 1..])).then_some(folder);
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
    /// The small reads: the requests that read only the tasks of the changed paths again (ticket
    /// a-change-of-a-task-file-lists-only-its). No project read.
    pub small_reads: u64,
    /// The setup requests that built the setup (ticket the-setup-read-answers-from-memory).
    pub setup_reads: u64,
    /// The setup requests that got the kept setup with no file open.
    pub setup_memory: u64,
}

/// What the watch knows of one project.
struct Record {
    /// The key of the project folder, for a change marked by a path.
    key: String,
    /// The keys of the task folder: as the read names it, and as the signals name it.
    tasks: Vec<String>,
    /// The keys of its watched folders.
    folders: Vec<String>,
    /// The change mark: a signal counted since the last read took it.
    mark: bool,
    /// The changed paths since the last read took them: each the part below the task folder, in
    /// the letters of the signal, one time. `PATH_LIMIT` at most.
    paths: Vec<String>,
    /// More than task files changed since the last read took the flag: a lost signal, a watched
    /// folder that left, a change that Dispatch marked for the whole project, or more paths than
    /// the limit. The paths do not say all then.
    more: bool,
    /// The git mark: a signal counted in the git folder or below `refs` since the last read took
    /// it. It leaves the changed paths and the flag as they are: the read runs its git steps.
    git: bool,
    /// The next read lists and watches the folders again: a signal was lost or a watch ended.
    relist: bool,
    /// The setup mark (ticket the-setup-read-answers-from-memory): a signal for a setup path, a
    /// counted signal of git, a lost signal or a mark by hand since the last setup build took it.
    setup: bool,
    /// The keys of the setup paths that the last setup build gave, in `State::setup`.
    setup_keys: Vec<String>,
    /// The keys of the folders that the watch holds for the setup (the root and `.claude`), apart
    /// from `folders`: the full look of the task list rebuilds `folders`.
    setup_folders: Vec<String>,
    /// The next setup build watches its folders again: a signal was lost or a setup folder left.
    setup_relist: bool,
    read: Option<Instant>,
    full: Option<Instant>,
    asked: Instant,
    /// Why the project is not watched; none for a watched project.
    not_watched: Option<String>,
    counts: Counts,
    counts_logged: Option<Instant>,
}

impl Record {
    fn new(root: &Path) -> Record {
        Record {
            key: key(root),
            tasks: Vec::new(),
            folders: Vec::new(),
            mark: false,
            paths: Vec::new(),
            more: false,
            git: false,
            relist: false,
            setup: false,
            setup_keys: Vec::new(),
            setup_folders: Vec::new(),
            setup_relist: false,
            read: None,
            full: None,
            asked: Instant::now(),
            not_watched: None,
            counts: Counts::default(),
            counts_logged: None,
        }
    }

    /// Keeps a changed path, whose key is `path_key`: its part below the task folder, one time. A
    /// path that is not below the task folder, the task folder itself and a path above the limit
    /// set the flag "more than task files changed".
    fn changed(&mut self, path: &Path, path_key: &str) {
        if self.more {
            return;
        }
        let folder = self.tasks.iter().find(|tasks| path_key.strip_prefix(tasks.as_str()).is_some_and(|rest| rest.starts_with(MAIN_SEPARATOR)));
        let Some(rest) = folder.and_then(|tasks| below(path, tasks.len())) else {
            self.all_changed();
            return;
        };
        let rest_key = name_key(&rest);
        if self.paths.iter().any(|known| name_key(known) == rest_key) {
            return;
        }
        if self.paths.len() >= PATH_LIMIT {
            self.all_changed();
            return;
        }
        self.paths.push(rest);
    }

    /// Sets the flag "more than task files changed"; the kept paths go.
    fn all_changed(&mut self) {
        self.more = true;
        self.paths = Vec::new();
    }

    /// A signal was lost: the task list and the setup read again, and each watches its folders again.
    fn lost(&mut self) {
        (self.mark, self.relist) = (true, true);
        self.all_changed();
        (self.setup, self.setup_relist) = (true, true);
    }
}

/// The part of a path below a folder whose key has `len` bytes, in the letters of the path: the
/// key of a path can have other letters (lower case) and no prefix `\\?\`, and a task takes its
/// name from the letters of its file. None for the folder itself.
fn below(path: &Path, len: usize) -> Option<String> {
    let text = path.to_string_lossy();
    #[cfg(windows)]
    let text = text.replace('/', "\\");
    #[cfg(windows)]
    let text = text.strip_prefix("\\\\?\\").unwrap_or(&text);
    let text = text.trim_end_matches(MAIN_SEPARATOR);
    // The bytes of the key so far: a letter can have a lower form of another length.
    let mut keyed = 0;
    for (at, letter) in text.char_indices() {
        if keyed == len {
            let rest = text[at..].strip_prefix(MAIN_SEPARATOR)?;
            return (!rest.is_empty()).then(|| rest.to_string());
        }
        keyed += if cfg!(any(windows, target_os = "macos")) { letter.to_lowercase().map(char::len_utf8).sum() } else { letter.len_utf8() };
    }
    None
}

#[derive(Default)]
struct State {
    records: HashMap<PathBuf, Record>,
    folders: HashMap<String, Watched>,
    /// The key of each setup path and the projects that it counts for, with its rule (ticket
    /// the-setup-read-answers-from-memory): `on_event` finds them under the lock at once.
    setup: HashMap<String, Vec<(PathBuf, SetupRule)>>,
    /// The Claude record of each `.claude` folder, by its path as the readers give it (ticket
    /// the-worker-list-and-the-chat-list-learn). Its folders are not in `folders`: no project
    /// counts them.
    claude: HashMap<PathBuf, ClaudeRecord>,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);

/// The watcher of the process, made at the first use; the error text when the system gave none.
/// A call of the watcher waits for its thread, and that thread waits for `STATE` in `on_event`:
/// no caller holds `STATE` while it calls the watcher.
static WATCHER: Mutex<Option<Result<RecommendedWatcher, String>>> = Mutex::new(None);

/// A record exists: `mark_path` asks this before it builds a key, as each `write_file` calls it.
static ANY_RECORD: AtomicBool = AtomicBool::new(false);

/// The wake of the push thread (ticket the-host-tells-the-window-what-changed): the number of the
/// change marks set so far, and its condition variable. A waiter keeps the last number that it saw,
/// so each of several push threads (the lib tests run some side by side) sees each wake.
static WAKES: Mutex<u64> = Mutex::new(0);
static WAKE: std::sync::Condvar = std::sync::Condvar::new();

/// A change mark of a project was set: the push thread reads the watched folders now.
pub(crate) fn wake_push() {
    *WAKES.lock().unwrap_or_else(PoisonError::into_inner) += 1;
    WAKE.notify_all();
}

/// The push thread waits for a change mark after `seen`, at most `most`. Gives whether a mark
/// came, and keeps the new number in `seen`.
pub(crate) fn wait_push(seen: &mut u64, most: Duration) -> bool {
    let wakes = WAKES.lock().unwrap_or_else(PoisonError::into_inner);
    let (wakes, _) = WAKE.wait_timeout_while(wakes, most, |wakes| *wakes == *seen).unwrap_or_else(PoisonError::into_inner);
    let woke = *wakes != *seen;
    *seen = *wakes;
    woke
}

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
    #[cfg(target_os = "macos")]
    raise_open_files();
    // No signals of a read or an open: the reads of Dispatch itself would set each mark again.
    let made = slot.get_or_insert_with(|| RecommendedWatcher::new(on_event, Config::default().with_event_kinds(EventKindMask::CORE)).map_err(|error| error.to_string()));
    match made {
        Ok(watcher) => Ok(run(watcher)),
        Err(error) => Err(error.clone()),
    }
}

/// macOS: raises the soft limit of open files once for the process, to the lower of the hard
/// limit and 10240 (`OPEN_MAX`). notify 9 watches at most a twelfth of the soft limit as folders,
/// about 21 at the 256 of a Mac app. On an error the old limit stays. A hard limit that is low too
/// (`ulimit -n 256` in bash sets both) cannot be raised: `short_of_files` then guards the watch.
#[cfg(target_os = "macos")]
fn raise_open_files() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        // SAFETY: `getrlimit` and `setrlimit` only read and write the plain struct given here.
        let mut limit: libc::rlimit = unsafe { std::mem::zeroed() };
        if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
            return;
        }
        let old = limit.rlim_cur;
        let new = limit.rlim_max.min(10240);
        if new <= old {
            return;
        }
        limit.rlim_cur = new;
        let new = if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) } == 0 { new } else { old };
        if log_on() {
            eprintln!("watch: t={} open files from={old} to={new}", unix_millis());
        }
    });
}

/// macOS: why the watcher must not take the new folders of `ops`; none when the open files are
/// enough. FSEvents opens each folder above a watched folder, so one watched folder costs its path
/// parts and 2 more open files (measured on macOS 27: 7 for a path of 4 names, 13 for one of 10).
/// notify 9 counts 12 for each folder, which is too few for a deep path. When the files run out,
/// `FSEventStreamCreate` gives no stream, closes fd 0 and releases the context of the stream;
/// notify then releases that context again, and the process crashes. So this asks before notify
/// does, and it leaves open files for the rest of Dispatch.
#[cfg(target_os = "macos")]
fn short_of_files(watcher: &RecommendedWatcher, ops: &[PathOp]) -> Option<String> {
    let cost = |path: &Path| resolved(path).components().count() + 2;
    let watched: std::collections::HashSet<PathBuf> = watcher.watched_paths().unwrap_or_default().into_iter().map(|watched| resolved(&watched.path)).collect();
    let fresh: usize = ops.iter().map(PathOp::as_path).filter(|path| !watched.contains(&resolved(path))).map(cost).sum();
    if fresh == 0 {
        return None;
    }
    // SAFETY: `getrlimit` only writes the plain struct given here.
    let mut limit: libc::rlimit = unsafe { std::mem::zeroed() };
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        return None;
    }
    let limit = usize::try_from(limit.rlim_cur).unwrap_or(usize::MAX);
    // The open files of the process hold those of the running stream. A stream that did not start
    // holds none, so the cost of the watched folders is the least.
    let open = std::fs::read_dir("/dev/fd").map_or(limit, |entries| entries.count());
    let held = open.max(watched.iter().map(|path| cost(path)).sum());
    let spare = (limit / 4).min(1024);
    (held + fresh + spare > limit).then(|| format!("macOS lets Dispatch open {limit} files at a time, and the watch needs more"))
}

/// The other systems need no open file for each folder above a watched folder.
#[cfg(not(target_os = "macos"))]
fn short_of_files(_watcher: &RecommendedWatcher, _ops: &[PathOp]) -> Option<String> {
    None
}

/// The switch `DISPATCH_WATCH_LOG`: the signals that count, each request and the counts go to stderr.
pub fn log_on() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| std::env::var_os("DISPATCH_WATCH_LOG").is_some_and(|value| !value.is_empty() && value != "0"))
}

fn unix_millis() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis())
}

/// A signal of the system, on the thread of the watcher. A signal with a path sets the mark of the
/// projects of its watched folder when it counts. An error, a rescan flag or a signal with no path
/// says that signals were lost: each project gets its mark and a new list of its watched folders.
/// An error whose paths all belong to watched folders does this only for the projects of these
/// folders (`projects_of_error`).
/// A signal in the task folders keeps its path for the read; a signal of git sets the git mark and
/// keeps the paths; a lost signal and a watched folder that left set the flag "more than task
/// files changed".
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
            // A lost signal that names a path in a Claude folder marks only its Claude record
            // (ticket the-worker-list-and-the-chat-list-learn).
            let named = match &other {
                Ok(event) => event.paths.first(),
                Err(error) => error.paths.first(),
            };
            if let Some(claude) = named.and_then(|path| claude_folder_of(&state, path, &key(path))).map(|(claude, _, _)| claude) {
                if let Some(record) = state.claude.get_mut(&claude) {
                    record.lost();
                }
                return;
            }
            // An error that names folders of known projects marks only these projects (ticket
            // the-watcher-test-of-a-changed-report).
            if let Some(roots) = other.as_ref().err().and_then(|error| projects_of_error(&state.folders, &error.paths)) {
                for root in &roots {
                    #[cfg(test)]
                    trail(root, format!("signal lost: {other:?}"));
                    if let Some(record) = state.records.get_mut(root) {
                        record.lost();
                    }
                }
                return;
            }
            for record in state.claude.values_mut() {
                record.lost();
            }
            #[cfg(test)]
            for root in state.records.keys() {
                trail(root, format!("signal lost: {other:?}"));
            }
            for record in state.records.values_mut() {
                record.lost();
            }
            return;
        }
    };
    if matches!(event.kind, EventKind::Access(_)) {
        return;
    }
    // A change mark of a project wakes the push thread after the loop; a Claude folder does not.
    let mut marked = false;
    for path in &event.paths {
        let path_key = key(path);
        // A path below a Claude folder goes to the rule of the Claude signals and to nothing else.
        if let Some((claude, folder, rest)) = claude_folder_of(&state, path, &path_key) {
            if let Some(record) = state.claude.get_mut(&claude) {
                record.signal(folder, rest.as_deref(), &event.kind);
            }
            continue;
        }
        on_setup_signal(&mut state, path, &path_key, &event.kind);
        // A signal of the root watch for an entry of the root or of `.claude` sets only the setup
        // mark. The removal of a watched folder of the task list (the task folder, the git folder)
        // counts as before.
        let in_setup_folder = path_key.rsplit_once(MAIN_SEPARATOR).and_then(|(parent, _)| state.folders.get(parent)).is_some_and(|folder| folder.kind == Kind::Setup);
        let folder = if in_setup_folder {
            if matches!(event.kind, EventKind::Remove(_)) { state.folders.get(&path_key).filter(|folder| folder.kind != Kind::Setup) } else { None }
        } else {
            counting(&state.folders, &path_key).filter(|folder| folder.kind != Kind::Setup)
        };
        let Some(folder) = folder else { continue };
        let (roots, git) = (folder.roots.clone(), matches!(folder.kind, Kind::Git | Kind::Refs));
        // The tracked files of the setup come from `index` (ticket the-setup-read-answers-from-memory).
        let setup_git = folder.kind == Kind::Git;
        // A watched folder that left: its watch ended with it, so the next read watches again.
        let left = matches!(event.kind, EventKind::Remove(_)) && state.folders.contains_key(&path_key);
        for root in &roots {
            #[cfg(test)]
            if DROP_ROOTS.lock().unwrap_or_else(PoisonError::into_inner).contains(root) {
                continue;
            }
            #[cfg(test)]
            trail(root, format!("signal {} kind={:?} git={git} left={left}", path.display(), event.kind));
            if let Some(record) = state.records.get_mut(root) {
                record.mark = true;
                marked = true;
                record.relist |= left;
                record.git |= git;
                record.setup |= setup_git;
                if left {
                    record.all_changed();
                } else if !git {
                    record.changed(path, &path_key);
                }
            }
        }
        if log_on() {
            eprintln!("watch: t={} signal path={}", unix_millis(), path.display());
        }
    }
    if marked {
        wake_push();
    }
}

/// The setup part of a signal (ticket the-setup-read-answers-from-memory), under the lock of the
/// state: a signal for a setup path sets the setup mark of its projects. A setup folder that left
/// goes out of the watch and of its records: its watch ended with it, so the next setup build
/// watches it again.
fn on_setup_signal(state: &mut State, path: &Path, path_key: &str, kind: &EventKind) {
    let mut roots = setup_roots(&state.setup, path_key, kind);
    let left = matches!(kind, EventKind::Remove(_)) && state.folders.get(path_key).is_some_and(|folder| folder.kind == Kind::Setup);
    if left {
        if let Some(folder) = state.folders.remove(path_key) {
            roots.extend(folder.roots);
        }
    }
    for root in &roots {
        #[cfg(test)]
        if DROP_ROOTS.lock().unwrap_or_else(PoisonError::into_inner).contains(root) {
            continue;
        }
        #[cfg(test)]
        trail(root, format!("setup signal {} kind={kind:?} left={left}", path.display()));
        if let Some(record) = state.records.get_mut(root) {
            record.setup = true;
            if left {
                record.setup_folders.retain(|known| known != path_key);
                record.setup_relist = true;
            }
        }
    }
    if !roots.is_empty() && log_on() {
        eprintln!("watch: t={} setup signal path={}", unix_millis(), path.display());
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
        let keys = state.records.get_mut(root).map(|record| [std::mem::take(&mut record.folders), std::mem::take(&mut record.setup_folders)].concat()).unwrap_or_default();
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

/// What a read learns from the watch when it begins.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Begun {
    /// Why the project is not watched; none for a watched project.
    pub(crate) not_watched: Option<String>,
    /// The changed paths since the last read took them: each the part below the task folder, in
    /// the letters of its signal, one time.
    pub(crate) paths: Vec<String>,
    /// More than task files changed: the paths do not say all, and only a project read is right.
    pub(crate) more: bool,
    /// The git mark: the git folder changed since the last read took the mark.
    pub(crate) git: bool,
}

/// A read begins. It takes and clears the change mark first, and with it the changed paths, the
/// git mark and the flag "more than task files changed": a write during the read sets them again
/// and causes the next read. Then it watches the folders that are new in the task folder, in `measure` and in
/// `checks`; when the flag is not set and the read is no full look, it lists only those of these
/// three folders that a changed path names (`folders_after`). With `full` (a full look), at the
/// first read, and after a lost signal it lists and watches each folder again, the git folders too,
/// and it tries a project again that was not watched. `git` is the git folder and the common git
/// folder of the project. Gives the paths, the flag, the git mark, and the reason when the project
/// is not watched.
pub(crate) fn begin_read(root: &Path, tasks: &Path, git: Option<(&Path, &Path)>, full: bool) -> Begun {
    let resolved_tasks = resolved(tasks);
    let mut task_keys = vec![key(tasks)];
    if key(&resolved_tasks) != task_keys[0] {
        task_keys.push(key(&resolved_tasks));
    }
    let (all, known, refused, paths, more, git_mark) = {
        let mut state = state();
        let record = state.records.entry(root.to_path_buf()).or_insert_with(|| Record::new(root));
        ANY_RECORD.store(true, Ordering::SeqCst);
        record.mark = false;
        record.tasks = task_keys;
        let (paths, more, git_mark) = (std::mem::take(&mut record.paths), std::mem::take(&mut record.more), std::mem::take(&mut record.git));
        let first = record.full.is_none();
        if full || first {
            record.full = Some(Instant::now());
        }
        let all = full || first || std::mem::take(&mut record.relist);
        (all, record.folders.clone(), record.not_watched.clone(), paths, more, git_mark)
    };
    #[cfg(test)]
    trail(root, format!("begin paths={paths:?} more={more} git={git_mark} full={full}"));
    let not_watched = watch_new(root, &resolved_tasks, git, all, &known, refused, (!more).then_some(paths.as_slice()));
    Begun { not_watched, paths, more, git: git_mark }
}

/// The second step of `begin_read`: watches the folders that are new, or with `all` each folder
/// again. `known` are the keys of the watched folders of the project, `refused` the reason of a
/// project that is not watched. With `paths` (the changed paths, when they say all) and without
/// `all` it lists only the folders that a path names. Gives the reason when the project is not
/// watched.
fn watch_new(root: &Path, tasks: &Path, git: Option<(&Path, &Path)>, all: bool, known: &[String], refused: Option<String>, paths: Option<&[String]>) -> Option<String> {
    // A project that is not watched is tried again at a full look only.
    if !all && refused.is_some() {
        return refused;
    }
    let git = git.map(|(git_dir, common_dir)| (resolved(git_dir), resolved(common_dir)));
    let wanted = match paths.filter(|_| !all) {
        Some(paths) => folders_after(tasks, paths, &list_folders),
        None => folders_of(tasks, git.as_ref().filter(|_| all).map(|(git_dir, common_dir)| (git_dir.as_path(), common_dir.as_path())), &list_folders),
    };
    let wanted: Vec<(String, Folder)> = wanted.into_iter().map(|folder| (key(&folder.path), folder)).collect();
    let fresh: Vec<&(String, Folder)> = wanted.iter().filter(|(folder_key, _)| all || !known.contains(folder_key)).collect();
    if fresh.is_empty() && !all {
        return None;
    }
    // The folders of the setup count too (ticket the-setup-read-answers-from-memory).
    let setup_folders = state().records.get(root).map_or(0, |record| record.setup_folders.len());
    let total = if all { wanted.len() } else { known.len() + fresh.len() } + setup_folders;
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
        if let Some(cause) = short_of_files(watcher, &ops) {
            return Err(cause);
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

/// A small read ended with a list: counts it. The time of the last project read stays: the rule
/// of a living process and the full look count from project reads.
pub(crate) fn note_small(root: &Path) {
    if let Some(record) = state().records.get_mut(root) {
        record.counts.small_reads += 1;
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
/// must not wait for the signal of the system. The change is of the whole project: it sets the
/// flag "more than task files changed".
pub(crate) fn mark(root: &Path) {
    if !ANY_RECORD.load(Ordering::SeqCst) {
        return;
    }
    #[cfg(test)]
    trail(root, "mark".to_string());
    if let Some(record) = state().records.get_mut(root) {
        record.mark = true;
        record.all_changed();
        record.setup = true;
    }
}

/// Marks each project changed that holds the path, and keeps the path as a signal does; its setup
/// mark too (ticket the-setup-read-answers-from-memory). Each `write_file` calls it.
pub(crate) fn mark_path(path: &Path) {
    if !ANY_RECORD.load(Ordering::SeqCst) {
        return;
    }
    let path_key = key(path);
    for (_root, record) in state().records.iter_mut() {
        if path_key.strip_prefix(record.key.as_str()).is_some_and(|rest| rest.is_empty() || rest.starts_with(MAIN_SEPARATOR)) {
            #[cfg(test)]
            trail(_root, format!("mark_path {}", path.display()));
            record.mark = true;
            record.changed(path, &path_key);
            record.setup = true;
        }
    }
}

/// What a setup request learns of its project from the watch (ticket
/// the-setup-read-answers-from-memory).
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct SetupAsk {
    /// The watch has a record of the project: a task list read of it began before.
    pub(crate) known: bool,
    /// The project is not watched.
    pub(crate) not_watched: bool,
    /// The setup mark is set.
    pub(crate) mark: bool,
}

/// A setup request arrived: gives what the watch knows of the project. It makes no record and
/// changes nothing.
pub(crate) fn setup_ask(root: &Path) -> SetupAsk {
    let state = state();
    let Some(record) = state.records.get(root) else { return SetupAsk::default() };
    SetupAsk { known: true, not_watched: record.not_watched.is_some(), mark: record.setup }
}

/// A setup build begins: takes and clears the setup mark. A write during the build sets it again
/// and causes the next build. Gives the mark as it was.
pub(crate) fn take_setup_mark(root: &Path) -> bool {
    state().records.get_mut(root).is_some_and(|record| std::mem::take(&mut record.setup))
}

/// Takes the setup paths of a project out of the map of the state.
fn forget_setup_keys(state: &mut State, root: &Path, keys: &[String]) {
    for path_key in keys {
        if let Some(entries) = state.setup.get_mut(path_key) {
            entries.retain(|(known, _)| known != root);
            if entries.is_empty() {
                state.setup.remove(path_key);
            }
        }
    }
}

/// A setup build ended: the watch takes the setup paths of the project in place of the old ones,
/// and watches each folder of `paths.folders` that it does not watch for the project yet, each
/// without its subfolders. After a lost signal or a setup folder that left it watches them again.
/// The guard of the folder limit counts them with the folders of the task list. Gives true when
/// the project is watched: then the caller can keep the setup. A project with no record, or one
/// that is not watched, gets nothing.
pub(crate) fn setup_built(root: &Path, paths: &SetupPaths) -> bool {
    // The paths as the signals name them: macOS and Linux give the real path.
    let (plain_root, real_root) = (root.to_path_buf(), resolved(root));
    let rebased = |path: &PathBuf| -> Vec<String> {
        let mut keys = vec![key(path)];
        if real_root != plain_root {
            if let Ok(rest) = path.strip_prefix(&plain_root) {
                let real = key(&real_root.join(rest));
                if real != keys[0] {
                    keys.push(real);
                }
            }
        }
        keys
    };
    let mut entries: Vec<(String, SetupRule)> = Vec::new();
    for (list, rule) in [(&paths.files, SetupRule::File), (&paths.presence, SetupRule::Presence), (&paths.content, SetupRule::Content)] {
        for path in list {
            entries.extend(rebased(path).into_iter().map(|path_key| (path_key, rule)));
        }
    }
    let folders: Vec<(String, PathBuf)> = paths.folders.iter().map(|folder| resolved(folder)).map(|folder| (key(&folder), folder)).collect();
    let (fresh, total) = {
        let mut state = state();
        let Some(record) = state.records.get_mut(root) else { return false };
        if record.not_watched.is_some() {
            return false;
        }
        let old_keys = std::mem::replace(&mut record.setup_keys, entries.iter().map(|(path_key, _)| path_key.clone()).collect());
        let all = std::mem::take(&mut record.setup_relist);
        let known = if all { Vec::new() } else { record.setup_folders.clone() };
        let task_folders = record.folders.len();
        forget_setup_keys(&mut state, root, &old_keys);
        for (path_key, rule) in &entries {
            let list = state.setup.entry(path_key.clone()).or_default();
            if !list.iter().any(|(known, known_rule)| known == root && known_rule == rule) {
                list.push((root.to_path_buf(), *rule));
            }
        }
        let fresh: Vec<(String, PathBuf)> = folders.iter().filter(|(folder_key, _)| !known.contains(folder_key)).cloned().collect();
        let total = task_folders + known.len() + fresh.len();
        (fresh, total)
    };
    if fresh.is_empty() {
        return true;
    }
    if let Some(cause) = over_limit(total, folder_limit()) {
        refuse(root, &cause);
        return false;
    }
    // The folders go into the list before their watch starts: a signal that comes at once counts.
    {
        let mut state = state();
        for (folder_key, folder) in &fresh {
            let watched = state.folders.entry(folder_key.clone()).or_insert_with(|| Watched { path: folder.clone(), kind: Kind::Setup, roots: Vec::new() });
            if !watched.roots.iter().any(|known| known == root) {
                watched.roots.push(root.to_path_buf());
            }
        }
        if let Some(record) = state.records.get_mut(root) {
            for (folder_key, _) in &fresh {
                if !record.setup_folders.contains(folder_key) {
                    record.setup_folders.push(folder_key.clone());
                }
            }
        }
    }
    // A folder that does not exist (a project with no `.claude`) is no error: the presence rule of
    // the root watch sees it come, and the next setup build watches it.
    let mut ops: Vec<PathOp> = fresh.iter().filter(|(_, folder)| folder.is_dir()).map(|(_, folder)| PathOp::watch_non_recursive(folder)).collect();
    let mut missing: Vec<PathBuf> = fresh.iter().filter(|(_, folder)| !folder.is_dir()).map(|(_, folder)| folder.clone()).collect();
    let watched = with_watcher(|watcher| {
        if let Some(cause) = short_of_files(watcher, &ops) {
            return Err(cause);
        }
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
        refuse(root, &cause);
        return false;
    }
    let mut state = state();
    let missing: Vec<String> = missing.iter().map(|path| key(path)).collect();
    let _ = forget_folders(&mut state, root, &missing);
    if let Some(record) = state.records.get_mut(root) {
        record.setup_folders.retain(|folder_key| !missing.contains(folder_key));
    }
    true
}

/// Sets the setup mark of a project by hand (ticket the-setup-read-answers-from-memory): Dispatch
/// changed its setup with git, with the clock or with a fact in memory, not only through
/// `write_file`. The change mark of the task list stays as it is.
pub(crate) fn mark_setup(root: &Path) {
    if !ANY_RECORD.load(Ordering::SeqCst) {
        return;
    }
    #[cfg(test)]
    trail(root, "mark_setup".to_string());
    if let Some(record) = state().records.get_mut(root) {
        record.setup = true;
    }
}

/// A setup request built the setup: counts it.
pub(crate) fn note_setup_read(root: &Path) {
    if let Some(record) = state().records.get_mut(root) {
        record.counts.setup_reads += 1;
    }
}

/// A setup request got the kept setup with no file open: counts it.
pub(crate) fn note_setup_memory(root: &Path) {
    if let Some(record) = state().records.get_mut(root) {
        record.counts.setup_memory += 1;
    }
}

/// With `DISPATCH_WATCH_LOG`: one line for a setup request with its answer (`memory`, `read` or
/// `unwatched`), its reason and its milliseconds. The word `setup` keeps it apart from the lines
/// `request` of the task list. The project folder ends the line.
pub(crate) fn log_setup(root: &Path, answer: &str, reason: &str, total: Duration) {
    #[cfg(test)]
    if answer != "memory" {
        trail(root, format!("setup answer={answer} reason={reason} ms={}", total.as_millis()));
    }
    if log_on() {
        eprintln!("watch: t={} setup answer={answer} reason={reason} ms={} project={}", unix_millis(), total.as_millis(), root.display());
    }
}

/// Takes a project out of the watch: its read failed or its folder is gone.
pub(crate) fn drop_project(root: &Path) {
    let unused = {
        let mut state = state();
        let Some(record) = state.records.remove(root) else { return };
        forget_setup_keys(&mut state, root, &record.setup_keys);
        forget_folders(&mut state, root, &[record.folders, record.setup_folders].concat())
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

/// With `DISPATCH_WATCH_LOG`: one line for a request with its answer (`memory`, `chat`, `read`,
/// `small` or `unwatched`), the reason of a read and the milliseconds of each part, and the counts
/// of the project each minute. The project folder ends each line.
pub(crate) fn log_request(root: &Path, answer: &str, reason: &str, total: Duration, parts: &[(&str, Duration)]) {
    #[cfg(test)]
    if answer != "memory" {
        trail(root, format!("request answer={answer} reason={reason} ms={}", total.as_millis()));
    }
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
        eprintln!(
            "watch: t={} counts reads={} chat_updates={} memory={} full_looks={} folders={} small_reads={} setup_reads={} setup_memory={} project={}",
            unix_millis(),
            counts.reads,
            counts.chat_updates,
            counts.memory,
            counts.full_looks,
            counts.folders,
            counts.small_reads,
            counts.setup_reads,
            counts.setup_memory,
            root.display()
        );
    }
}

// ---------------------------------------------------------------------------------------------
// The Claude folders (ticket the-worker-list-and-the-chat-list-learn): the watch holds three
// folders of Claude Code per `.claude` folder, with three calls to the system and none per chat
// folder. A signal sets marks by its path only. The transcript index, the chat list and the worker
// list each take their own marks before they look, and look only at what a mark names.

/// The place of each Claude folder in `ClaudeRecord::folders`, and of each reader in `looks`.
const CHATS: usize = 0;
const JOBS: usize = 1;
const SESSIONS: usize = 2;
/// The readers of the Claude folders, in the order of `ClaudeRecord::looks`.
const INDEX: usize = 0;
const CHAT_LIST: usize = 1;
const WORKER_LIST: usize = 2;

/// One reader keeps at most this many marked paths; one more sets its mark "all".
const CLAUDE_PATH_LIMIT: usize = 256;

/// A folder of Claude Code that the watch holds.
struct ClaudeFolder {
    path: PathBuf,
    /// The keys of the folder: as the readers name it, and as the signals name it.
    keys: Vec<String>,
    kind: Kind,
    /// Why the folder is not watched; none for a watched folder.
    not_watched: Option<String>,
    /// The start of its watch is tried again at the safety look: it was missing or refused.
    retry: bool,
}

/// The marks of the transcript index.
#[derive(Debug, Default, PartialEq)]
struct IndexMarks {
    /// Look as before the watch: a signal was lost, or too many paths.
    all: bool,
    /// List `projects` again: a chat folder came, left or got another name.
    list: bool,
    /// The names of the chat folders to list again.
    folders: Vec<String>,
}

/// The marks of the chat list.
#[derive(Debug, Default, PartialEq)]
struct ChatMarks {
    all: bool,
    /// Read the session files again.
    sessions: bool,
    /// The names of the chat folders to list again.
    folders: Vec<String>,
    /// The chat files to ask again, each as `<chat folder><separator><file name>`.
    files: Vec<String>,
}

/// Keeps a name one time; above the limit the mark "all" replaces the names.
fn keep_name(names: &mut Vec<String>, all: &mut bool, name: &str) {
    if *all || names.iter().any(|known| known == name) {
        return;
    }
    if names.len() >= CLAUDE_PATH_LIMIT {
        *all = true;
        names.clear();
        return;
    }
    names.push(name.to_string());
}

/// The counts of the Claude watch of one `.claude` folder, for the tests and the proof.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ClaudeCounts {
    /// The folder lists of the transcript index while the watch holds its `projects`.
    pub index_lists: u64,
    /// The refreshes of the index that asked no file.
    pub index_memory: u64,
    /// The chat lists that listed each chat folder.
    pub chat_full: u64,
    /// The chat lists that looked only at what a mark names, or at the file of a running session.
    pub chat_small: u64,
    /// The chat lists that asked nothing but the files of the running sessions.
    pub chat_memory: u64,
    /// The folder lists of the chat list (a full listing counts each folder).
    pub chat_lists: u64,
    /// The file questions of the chat list.
    pub chat_files: u64,
    /// The worker lists that took the output of `claude agents`.
    pub worker_takes: u64,
    /// The worker lists with no mark of `jobs` or `sessions` since the list before: a kept output
    /// could have answered them.
    pub worker_unmarked: u64,
}

/// What the watch knows of one `.claude` folder.
struct ClaudeRecord {
    /// `projects`, `jobs` and `sessions`, in this order.
    folders: Vec<ClaudeFolder>,
    index: IndexMarks,
    chats: ChatMarks,
    /// The mark of the worker list.
    workers: bool,
    /// The time of the last safety look of each reader.
    looks: [Option<Instant>; 3],
    /// The last start of the watch of its folders.
    tried: Instant,
    counts: ClaudeCounts,
    counts_logged: Option<Instant>,
    /// A mark by hand reaches the record. A lib test sets it off: the lib tests run side by side,
    /// and a script of another test marks the workers of each record.
    #[cfg(test)]
    hand: bool,
}

impl ClaudeRecord {
    fn new(claude: &Path) -> ClaudeRecord {
        // Only the module of Claude Code names its folders and files.
        let [chats, jobs, sessions] = crate::core::flow::watched_claude_folders(claude);
        let folder = |path: PathBuf, kind: Kind| {
            let mut keys = vec![key(&path)];
            let real = key(&resolved(&path));
            if real != keys[0] {
                keys.push(real);
            }
            ClaudeFolder { path, keys, kind, not_watched: Some("its watch did not start yet".to_string()), retry: true }
        };
        ClaudeRecord {
            folders: vec![folder(chats, Kind::ClaudeChats), folder(jobs, Kind::ClaudeJobs), folder(sessions, Kind::ClaudeSessions)],
            index: IndexMarks::default(),
            chats: ChatMarks::default(),
            workers: false,
            looks: [None; 3],
            tried: Instant::now(),
            counts: ClaudeCounts::default(),
            counts_logged: None,
            #[cfg(test)]
            hand: true,
        }
    }

    /// A signal was lost: each reader looks as before the watch.
    fn lost(&mut self) {
        self.index.all = true;
        self.chats.all = true;
        self.workers = true;
    }

    /// The marks of the readers of a folder: they look again as before the watch.
    fn all_of(&mut self, folder: usize) {
        match folder {
            CHATS => (self.index.all, self.chats.all) = (true, true),
            JOBS => self.workers = true,
            _ => (self.workers, self.chats.sessions) = (true, true),
        }
    }

    /// The rule of a Claude signal: `folder` is the place of the watched folder, `rest` the path
    /// below it (none for the folder itself). It asks the disk nothing.
    fn signal(&mut self, folder: usize, rest: Option<&str>, kind: &EventKind) {
        let Some(rest) = rest else {
            // The watched folder itself: when it leaves, its watch ends with it.
            if matches!(kind, EventKind::Remove(_)) {
                self.folders[folder].not_watched = Some("the folder left".to_string());
                self.folders[folder].retry = true;
                self.all_of(folder);
            }
            return;
        };
        match folder {
            CHATS => {
                let names: Vec<&str> = rest.split(MAIN_SEPARATOR).collect();
                match names.as_slice() {
                    [chat_folder] => {
                        if presence_changed(kind) {
                            self.index.list = true;
                        } else {
                            keep_name(&mut self.index.folders, &mut self.index.all, chat_folder);
                        }
                        keep_name(&mut self.chats.folders, &mut self.chats.all, chat_folder);
                    }
                    [chat_folder, file] if crate::core::flow::is_transcript_name(file) => {
                        keep_name(&mut self.chats.files, &mut self.chats.all, rest);
                        if presence_changed(kind) {
                            keep_name(&mut self.index.folders, &mut self.index.all, chat_folder);
                            keep_name(&mut self.chats.folders, &mut self.chats.all, chat_folder);
                        }
                    }
                    [chat_folder, _] => keep_name(&mut self.index.folders, &mut self.index.all, chat_folder),
                    // Agent files and tool results: a row asks them when it needs them.
                    _ => {}
                }
            }
            JOBS => self.workers = true,
            _ => (self.workers, self.chats.sessions) = (true, true),
        }
    }

    /// The safety look of a reader is due; it notes the time of the look.
    fn look_due(&mut self, reader: usize) -> bool {
        let due = self.looks[reader].is_none_or(|at| at.elapsed() >= full_look());
        if due {
            self.looks[reader] = Some(Instant::now());
        }
        due
    }
}

/// The projects that an error of the watcher names: those of the nearest watched folder of each
/// path, the path itself or a folder above it. None when the error has no path, or a path that no
/// watched folder holds: then each project can have lost signals.
fn projects_of_error(folders: &HashMap<String, Watched>, paths: &[PathBuf]) -> Option<Vec<PathBuf>> {
    let mut roots: Vec<PathBuf> = Vec::new();
    for path in paths {
        let path_key = key(path);
        let mut at = path_key.as_str();
        let folder = loop {
            if let Some(folder) = folders.get(at) {
                break folder;
            }
            at = at.rsplit_once(MAIN_SEPARATOR)?.0;
        };
        for root in &folder.roots {
            if !roots.contains(root) {
                roots.push(root.clone());
            }
        }
    }
    (!roots.is_empty()).then_some(roots)
}

/// The `.claude` folder, the place of the watched folder and the path below it (none for the folder
/// itself) of a signal for the path with the key `path_key`; none for a path of no Claude folder.
fn claude_folder_of(state: &State, path: &Path, path_key: &str) -> Option<(PathBuf, usize, Option<String>)> {
    for (claude, record) in &state.claude {
        for (place, folder) in record.folders.iter().enumerate() {
            for folder_key in &folder.keys {
                if path_key == folder_key {
                    return Some((claude.clone(), place, None));
                }
                if path_key.strip_prefix(folder_key.as_str()).is_some_and(|rest| rest.starts_with(MAIN_SEPARATOR)) {
                    return Some((claude.clone(), place, below(path, folder_key.len())));
                }
            }
        }
    }
    None
}

/// Why a Claude folder is not watched on Linux: the watch of Linux needs one watch per subfolder,
/// and `projects` has many.
const LINUX_CLAUDE: &str = "on Linux each subfolder needs a watch of its own; Dispatch looks at the Claude folders as before";

/// Starts the watch of the Claude folders of a `.claude` folder, one time, in one batch; a folder
/// that was missing or refused is tried again at the safety look. Only the chat list and the
/// worker list call it. On Linux it watches nothing and says why.
pub(crate) fn claude_start(claude: &Path) {
    let fresh: Vec<(usize, PathBuf, bool)> = {
        let mut state = state();
        let record = match state.claude.entry(claude.to_path_buf()) {
            std::collections::hash_map::Entry::Occupied(entry) => {
                let record = entry.into_mut();
                if !record.folders.iter().any(|folder| folder.retry) || record.tried.elapsed() < full_look() {
                    return;
                }
                record.tried = Instant::now();
                record
            }
            std::collections::hash_map::Entry::Vacant(entry) => entry.insert(ClaudeRecord::new(claude)),
        };
        if cfg!(target_os = "linux") {
            for folder in &mut record.folders {
                (folder.not_watched, folder.retry) = (Some(LINUX_CLAUDE.to_string()), false);
            }
            if log_on() {
                eprintln!("watch: t={} claude start claude={} not watched={LINUX_CLAUDE}", unix_millis(), claude.display());
            }
            return;
        }
        record.folders.iter_mut().enumerate().filter(|(_, folder)| folder.retry).map(|(place, folder)| {
            folder.retry = false;
            (place, resolved(&folder.path), folder.kind != Kind::ClaudeSessions)
        }).collect()
    };
    let mut ops: Vec<PathOp> = fresh.iter().filter(|(_, path, _)| path.is_dir()).map(|(_, path, recursive)| if *recursive { PathOp::watch_recursive(path) } else { PathOp::watch_non_recursive(path) }).collect();
    // The reason of each folder that the watcher did not take.
    let mut refused: Vec<(PathBuf, String)> = fresh.iter().filter(|(_, path, _)| !path.is_dir()).map(|(_, path, _)| (path.clone(), "the folder does not exist".to_string())).collect();
    let watched = with_watcher(|watcher| {
        if let Some(cause) = short_of_files(watcher, &ops) {
            return Err(cause);
        }
        while !ops.is_empty() {
            match watcher.update_paths(std::mem::take(&mut ops)) {
                Ok(()) => break,
                Err(error) => {
                    let reason = match error.source.kind {
                        ErrorKind::PathNotFound => "the folder does not exist".to_string(),
                        _ => format!("the system refused the watch: {}", error.source),
                    };
                    match error.origin {
                        Some(origin) => refused.push((origin.into_path(), reason)),
                        None => return Err(reason),
                    }
                    ops = error.remaining;
                }
            }
        }
        Ok(())
    });
    let whole = match watched {
        Ok(Ok(())) => None,
        Ok(Err(reason)) => Some(reason),
        Err(error) => Some(format!("the system gave no watcher: {error}")),
    };
    let mut state = state();
    let Some(record) = state.claude.get_mut(claude) else { return };
    for (place, path, _) in &fresh {
        let reason = whole.clone().or_else(|| refused.iter().find(|(known, _)| known == path).map(|(_, reason)| reason.clone()));
        if reason.is_none() {
            // The readers looked as before while the folder was not watched: one more look holds
            // the changes between that look and the start of the watch.
            record.all_of(*place);
        }
        record.folders[*place].retry = reason.is_some();
        record.folders[*place].not_watched = reason;
    }
    if log_on() {
        let folders: String = record.folders.iter().map(|folder| format!(" {}={}", folder.path.display(), folder.not_watched.as_deref().unwrap_or("watched"))).collect();
        eprintln!("watch: t={} claude start{folders}", unix_millis());
    }
}

/// What the transcript index learns from the watch: none when the watch does not hold its
/// `projects` folder.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct IndexTake {
    /// Refresh as before the watch: the first refresh, a lost signal or the safety look.
    pub(crate) all: bool,
    /// List `projects` again.
    pub(crate) list: bool,
    /// The names of the chat folders to list again.
    pub(crate) folders: Vec<String>,
}

/// The refresh of the transcript index of `projects` begins: it takes and clears the marks of the
/// index first. None when the watch does not hold that folder: the index refreshes as before.
pub(crate) fn take_index(projects: &Path) -> Option<IndexTake> {
    let projects_key = key(projects);
    let mut state = state();
    let record = state.claude.values_mut().find(|record| record.folders[CHATS].keys.contains(&projects_key))?;
    if record.folders[CHATS].not_watched.is_some() {
        return None;
    }
    let marks = std::mem::take(&mut record.index);
    let due = record.look_due(INDEX);
    Some(IndexTake { all: marks.all || due, list: marks.list, folders: marks.folders })
}

/// A refresh of a watched index ended: counts its folder lists, or an answer with no file asked.
pub(crate) fn note_index(projects: &Path, lists: u64) {
    let projects_key = key(projects);
    if let Some(record) = state().claude.values_mut().find(|record| record.folders[CHATS].keys.contains(&projects_key)) {
        if lists == 0 {
            record.counts.index_memory += 1;
        } else {
            record.counts.index_lists += lists;
        }
    }
}

/// What the chat list learns from the watch.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct ChatTake {
    /// List each chat folder: the first list, a lost signal, the safety look, or `projects` is not
    /// watched.
    pub(crate) all: bool,
    /// Read the session files: a signal in `sessions`, or that folder is not watched.
    pub(crate) sessions: bool,
    /// The names of the chat folders to list again.
    pub(crate) folders: Vec<String>,
    /// The chat files to ask again, each the path below `projects`.
    pub(crate) files: Vec<String>,
}

/// The chat list begins: it takes and clears its marks first.
pub(crate) fn take_chats(claude: &Path) -> ChatTake {
    let mut state = state();
    let Some(record) = state.claude.get_mut(claude) else { return ChatTake { all: true, sessions: true, ..ChatTake::default() } };
    let marks = std::mem::take(&mut record.chats);
    let due = record.look_due(CHAT_LIST);
    ChatTake {
        all: marks.all || due || record.folders[CHATS].not_watched.is_some(),
        sessions: marks.sessions || record.folders[SESSIONS].not_watched.is_some(),
        folders: marks.folders,
        files: marks.files,
    }
}

/// The worker list begins: it takes and clears its mark first. True when it must take the output
/// of `claude agents` again: a mark, the safety look, or `jobs` or `sessions` is not watched.
pub(crate) fn take_workers(claude: &Path) -> bool {
    let mut state = state();
    let Some(record) = state.claude.get_mut(claude) else { return true };
    let mark = std::mem::take(&mut record.workers);
    let due = record.look_due(WORKER_LIST);
    mark || due || record.folders[JOBS].not_watched.is_some() || record.folders[SESSIONS].not_watched.is_some()
}

/// Marks the workers changed by hand: Dispatch started or stopped a worker, and the worker list
/// after the click must not wait for the signal of the system.
pub(crate) fn mark_workers() {
    for record in state().claude.values_mut() {
        #[cfg(test)]
        if !record.hand {
            continue;
        }
        record.workers = true;
    }
}

/// Counts a chat list or a worker list in the counts of its `.claude` folder.
pub(crate) fn note_claude(claude: &Path, note: impl FnOnce(&mut ClaudeCounts)) {
    if let Some(record) = state().claude.get_mut(claude) {
        note(&mut record.counts);
    }
}

/// The counts of the Claude watch of a `.claude` folder; none before its first start.
pub fn claude_counts(claude: &Path) -> Option<ClaudeCounts> {
    state().claude.get(claude).map(|record| record.counts)
}

/// With `DISPATCH_WATCH_LOG`: one line for a chat list or a worker list (`list`) with its answer
/// (`memory`, `small`, `read` or `unwatched`), its reason and its milliseconds, and the Claude
/// counts each minute.
pub(crate) fn log_claude(claude: &Path, list: &str, answer: &str, reason: &str, total: Duration) {
    if !log_on() {
        return;
    }
    eprintln!("watch: t={} claude list={list} answer={answer} reason={reason} ms={} claude={}", unix_millis(), total.as_millis(), claude.display());
    let mut state = state();
    let Some(record) = state.claude.get_mut(claude) else { return };
    if record.counts_logged.is_none_or(|at| at.elapsed() >= Duration::from_secs(60)) {
        record.counts_logged = Some(Instant::now());
        let counts = record.counts;
        eprintln!(
            "watch: t={} claude counts index_lists={} index_memory={} chat_full={} chat_small={} chat_memory={} chat_lists={} chat_files={} worker_takes={} worker_unmarked={} claude={}",
            unix_millis(),
            counts.index_lists,
            counts.index_memory,
            counts.chat_full,
            counts.chat_small,
            counts.chat_memory,
            counts.chat_lists,
            counts.chat_files,
            counts.worker_takes,
            counts.worker_unmarked,
            claude.display()
        );
    }
}

/// A lib test puts a `.claude` folder into the watch with its three folders as watched, with no
/// real watch: its signals come from `test_claude_signal`.
#[cfg(test)]
pub(crate) fn test_claude_record(claude: &Path) {
    let mut record = ClaudeRecord::new(claude);
    for folder in &mut record.folders {
        (folder.not_watched, folder.retry) = (None, false);
    }
    record.hand = false;
    state().claude.insert(claude.to_path_buf(), record);
}

/// A lib test sends a signal of the system for a path.
#[cfg(test)]
pub(crate) fn test_claude_signal(kind: EventKind, path: &Path) {
    on_event(Ok(Event::new(kind).add_path(path.to_path_buf())));
}

/// A lib test takes a `.claude` folder out of the watch again.
#[cfg(test)]
pub(crate) fn test_forget_claude(claude: &Path) {
    state().claude.remove(claude);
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
        // each depth counts, but the branch of the save of the task files.
        assert!(counts(&[".git", "HEAD"]));
        assert!(counts(&[".git", "index"]));
        assert!(counts(&[".git", "packed-refs"]));
        assert!(counts(&[".git", "FETCH_HEAD"]));
        assert!(counts(&[".git", "refs"]));
        assert!(counts(&[".git", "refs", "heads"]));
        assert!(counts(&[".git", "refs", "heads", "main"]));
        assert!(counts(&[".git", "refs", "heads", "task", "t-1"]));
        assert!(counts(&[".git", "refs", "remotes", "origin", "main"]));
        assert!(counts(&[".git", "refs", "tags", "dispatch", "tasks"]));
        assert!(!counts(&[".git", "objects"]));
        assert!(!counts(&[".git", "logs"]));
        assert!(!counts(&[".git", "worktrees"]));
        assert!(!counts(&[".git", "index.lock"]));
        assert!(!counts(&[".git", "dispatch-tasks.index"]));
        assert!(!counts(&[".git", "refs", "heads", "main.lock"]));
        assert!(!counts(&[".git", "objects", "ab", "cdef"]));
        // The own save of Dispatch moves `dispatch/tasks`, and its push moves the copy of a remote:
        // neither the branch nor the folder `dispatch` above it counts. Another branch in that
        // folder counts.
        assert!(!counts(&[".git", "refs", "heads", "dispatch", "tasks"]));
        assert!(!counts(&[".git", "refs", "heads", "dispatch"]));
        assert!(!counts(&[".git", "refs", "remotes", "origin", "dispatch", "tasks"]));
        assert!(!counts(&[".git", "refs", "remotes", "origin", "dispatch"]));
        assert!(!counts(&[".git", "refs", "heads", "dispatch", "tasks.lock"]));
        assert!(counts(&[".git", "refs", "heads", "dispatch", "other"]));
        assert!(counts(&[".git", "refs", "heads", "task", "dispatch", "tasks"]));
        assert!(counts(&[".git", "refs", "remotes", "origin"]));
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

    /// Puts a made-up project `name` into the watch, with its task folder, `plans`, `work` and its
    /// git folder as watched folders. Gives its root.
    fn record_of(name: &str) -> PathBuf {
        let root = at(&[name]);
        let mut record = Record::new(&root);
        record.tasks = vec![key(&root.join(".dispatch"))];
        let mut state = state();
        state.records.insert(root.clone(), record);
        for (parts, kind) in [(&[".dispatch"][..], Kind::Tasks), (&[".dispatch", "plans"][..], Kind::Plain), (&[".dispatch", "work"][..], Kind::Work), (&[".git"][..], Kind::Git), (&[".git", "refs"][..], Kind::Refs)] {
            let path = parts.iter().fold(root.clone(), |path, part| path.join(part));
            state.folders.insert(key(&path), Watched { path, kind, roots: vec![root.clone()] });
        }
        ANY_RECORD.store(true, Ordering::SeqCst);
        root
    }

    /// The mark, the changed paths and the flag "more than task files changed" of a project.
    fn changes_of(root: &Path) -> (bool, Vec<String>, bool) {
        let state = state();
        let record = &state.records[root];
        (record.mark, record.paths.clone(), record.more)
    }

    /// The git mark of a project.
    fn git_mark_of(root: &Path) -> bool {
        state().records[root].git
    }

    /// Takes the made-up project out of the watch again.
    fn forget(root: &Path) {
        let mut state = state();
        state.records.remove(root);
        state.folders.retain(|_, folder| !folder.roots.iter().any(|known| known == root));
    }

    /// A signal of a changed content for the path.
    fn signal(path: PathBuf) {
        on_event(Ok(Event::new(EventKind::Modify(notify::event::ModifyKind::Any)).add_path(path)));
    }

    /// A path below the task folder as the watch keeps it.
    fn kept(parts: &[&str]) -> String {
        parts.join(std::path::MAIN_SEPARATOR_STR)
    }

    #[test]
    fn a_signal_in_a_task_folder_keeps_its_path_one_time() {
        let root = record_of("keeps-path");
        assert_eq!(changes_of(&root), (false, vec![], false));
        signal(root.join(".dispatch").join("plans").join("t-1.md"));
        signal(root.join(".dispatch").join("plans").join("t-1.md"));
        signal(root.join(".dispatch").join("t-1.state"));
        // The record of a work folder is a path too: the read decides that it is no task file.
        signal(root.join(".dispatch").join("work").join("1.record"));
        signal(root.join(".dispatch").join("t-1.state"));
        // A signal that does not count keeps no path.
        signal(root.join(".dispatch").join("proof"));
        signal(root.join(".dispatch").join("work").join("1"));
        assert_eq!(changes_of(&root), (true, vec![kept(&["plans", "t-1.md"]), kept(&["t-1.state"]), kept(&["work", "1.record"])], false));
        forget(&root);
    }

    #[test]
    fn a_signal_of_git_sets_the_git_mark_and_keeps_the_paths() {
        let root = record_of("git-flag");
        signal(root.join(".dispatch").join("t-1.state"));
        assert!(!git_mark_of(&root), "a task file is no change of git");
        signal(root.join(".git").join("HEAD"));
        assert_eq!(changes_of(&root), (true, vec![kept(&["t-1.state"])], false));
        assert!(git_mark_of(&root));
        // A path after the git mark is kept too.
        signal(root.join(".dispatch").join("plans").join("t-1.md"));
        assert_eq!(changes_of(&root), (true, vec![kept(&["t-1.state"]), kept(&["plans", "t-1.md"])], false));
        forget(&root);
        // A signal of git alone: the mark and the git mark, no path.
        for parts in [&["index"][..], &["FETCH_HEAD"][..], &["packed-refs"][..], &["refs", "heads", "main"][..], &["refs", "heads", "task", "t-1"][..]] {
            let root = record_of("git-alone");
            signal(parts.iter().fold(root.join(".git"), |path, part| path.join(part)));
            assert_eq!((changes_of(&root), git_mark_of(&root)), ((true, vec![], false), true), "{parts:?}");
            forget(&root);
        }
        // A watched folder that left sets the flag "more than task files changed".
        let root = record_of("left-flag");
        on_event(Ok(Event::new(EventKind::Remove(notify::event::RemoveKind::Any)).add_path(root.join(".dispatch").join("plans"))));
        assert_eq!(changes_of(&root), (true, vec![], true));
        assert!(!git_mark_of(&root));
        forget(&root);
    }

    #[test]
    fn the_own_save_of_the_task_files_sets_no_mark() {
        let root = record_of("save-branch");
        for parts in [&["refs", "heads", "dispatch", "tasks"][..], &["refs", "heads", "dispatch"][..], &["refs", "remotes", "origin", "dispatch", "tasks"][..], &["refs", "remotes", "origin", "dispatch"][..], &["dispatch-tasks.index"][..]] {
            signal(parts.iter().fold(root.join(".git"), |path, part| path.join(part)));
            assert_eq!((changes_of(&root), git_mark_of(&root)), ((false, vec![], false), false), "{parts:?}");
        }
        forget(&root);
    }

    #[test]
    fn a_read_takes_and_clears_the_git_mark() {
        let root = record_of("takes-git");
        // The record had its full look: this read lists no folder of the made-up project.
        state().records.get_mut(&root).unwrap().full = Some(Instant::now());
        let tasks = root.join(".dispatch");
        signal(tasks.join("t-1.state"));
        signal(root.join(".git").join("HEAD"));
        assert_eq!(begin_read(&root, &tasks, None, false), Begun { not_watched: None, paths: vec![kept(&["t-1.state"])], more: false, git: true });
        assert_eq!((changes_of(&root), git_mark_of(&root)), ((false, vec![], false), false));
        assert_eq!(begin_read(&root, &tasks, None, false), Begun::default());
        // A signal of git during a read sets the git mark again, for the next read.
        signal(root.join(".git").join("refs").join("heads").join("main"));
        assert_eq!(begin_read(&root, &tasks, None, false), Begun { not_watched: None, paths: vec![], more: false, git: true });
        // `mark` means the whole project, as before: the flag, and no git mark.
        signal(tasks.join("t-1.state"));
        mark(&root);
        assert_eq!(begin_read(&root, &tasks, None, false), Begun { not_watched: None, paths: vec![], more: true, git: false });
        forget(&root);
    }

    #[test]
    fn more_changed_paths_than_the_limit_set_the_flag() {
        let root = at(&["limit"]);
        let mut record = Record::new(&root);
        record.tasks = vec![key(&root.join(".dispatch"))];
        for n in 0..PATH_LIMIT {
            let path = root.join(".dispatch").join(format!("t-{n}.state"));
            record.changed(&path, &key(&path));
        }
        assert_eq!((record.paths.len(), record.more), (PATH_LIMIT, false));
        let path = root.join(".dispatch").join("t-0.state");
        record.changed(&path, &key(&path));
        assert_eq!((record.paths.len(), record.more), (PATH_LIMIT, false), "a known path is no new path");
        let path = root.join(".dispatch").join("one-more.state");
        record.changed(&path, &key(&path));
        assert_eq!((record.paths.len(), record.more), (0, true));
    }

    #[test]
    fn the_path_of_a_signal_keeps_the_letters_of_the_file_name() {
        let root = record_of("Letters");
        signal(root.join(".dispatch").join("plans").join("My-Task.md"));
        assert_eq!(changes_of(&root).1, [kept(&["plans", "My-Task.md"])]);
        forget(&root);
        // The task folder itself is no path below it.
        let tasks = at(&[".dispatch"]);
        assert_eq!(below(&tasks, key(&tasks).len()), None);
        assert_eq!(below(&tasks.join("a").join("B.md"), key(&tasks).len()), Some(kept(&["a", "B.md"])));
    }

    #[cfg(windows)]
    #[test]
    fn the_path_of_a_signal_has_no_long_prefix_and_keeps_its_letters() {
        let root = record_of("prefix");
        signal(PathBuf::from("\\\\?\\c:\\P\\PREFIX\\.DISPATCH\\Plans\\My-Task.md"));
        signal(PathBuf::from("C:/p/prefix/.dispatch/plans/my-task.md"));
        signal(PathBuf::from("C:/p/prefix/.dispatch/Ünï.state"));
        assert_eq!(changes_of(&root), (true, vec!["Plans\\My-Task.md".to_string(), "Ünï.state".to_string()], false));
        forget(&root);
    }

    #[test]
    fn mark_sets_the_flag_and_mark_path_keeps_the_path() {
        let root = record_of("marks");
        mark_path(&root.join(".dispatch").join("logs").join("t-1.md"));
        mark_path(&root.join(".dispatch").join("t-1.cost"));
        mark_path(&root.join(".dispatch").join("t-1.cost"));
        assert_eq!(changes_of(&root), (true, vec![kept(&["logs", "t-1.md"]), kept(&["t-1.cost"])], false));
        // A path of another project changes nothing here.
        mark_path(&at(&["marks-other", ".dispatch", "t-1.cost"]));
        assert_eq!(changes_of(&root).1.len(), 2);
        mark(&root);
        assert_eq!(changes_of(&root), (true, vec![], true));
        forget(&root);
        // A written file of the project outside its task folder means more than task files.
        let root = record_of("marks-outside");
        mark_path(&root.join(".claude").join("settings.local.json"));
        assert_eq!(changes_of(&root), (true, vec![], true));
        forget(&root);
    }

    #[test]
    fn a_small_read_lists_only_the_folders_that_a_changed_path_names() {
        let tasks = at(&[".dispatch"]);
        let after = |paths: &[String]| {
            let asked = RefCell::new(Vec::new());
            let folders: Vec<PathBuf> = folders_after(&tasks, paths, &lister(&asked, 0)).into_iter().map(|folder| folder.path).collect();
            (folders, asked.into_inner())
        };
        // A changed plan, a file of a measure folder and the record of a work folder list nothing.
        assert_eq!(after(&[kept(&["plans", "t-1.md"]), kept(&["measure", "t-1", "changed.txt"]), kept(&["work", "1.record"])]), (vec![], vec![]));
        // A file directly in the task folder lists the task folder: a new folder gets its watch.
        let (folders, asked) = after(&[kept(&["t-1.state"])]);
        assert_eq!(asked, [tasks.clone()]);
        assert_eq!(folders.len(), 7, "each folder of the task folder but proof and archive");
        assert!(folders.contains(&tasks.join("plans")) && !folders.contains(&tasks.join("proof")) && !folders.contains(&tasks.join("archive")));
        // A new folder in `measure` lists `measure`; the new folder `checks` lists the task folder and `checks`.
        assert_eq!(after(&[kept(&["Measure", "t-3"])]), (vec![tasks.join("measure").join("t-1"), tasks.join("measure").join("t-2")], vec![tasks.join("measure")]));
        let (folders, asked) = after(&[kept(&["checks"])]);
        assert_eq!(asked, [tasks.clone(), tasks.join("checks")]);
        assert!(folders.contains(&tasks.join("checks").join("t-1")));
    }

    /// Gives the made-up project of `record_of` its setup paths, as a setup build does, with the
    /// root and `.claude` as setup folders, with no real watch. Gives the root.
    fn setup_record_of(name: &str) -> PathBuf {
        let root = record_of(name);
        let tasks = root.join(".dispatch");
        let claude = root.join(".claude");
        let paths = SetupPaths {
            files: vec![tasks.join("checks.txt"), tasks.join("options.json"), root.join("CLAUDE.md"), claude.join("settings.json")],
            presence: vec![tasks.clone(), tasks.join("briefs"), claude.clone()],
            content: vec![tasks.join("checks").join("full")],
            folders: Vec::new(),
        };
        let mut state = state();
        for (list, rule) in [(&paths.files, SetupRule::File), (&paths.presence, SetupRule::Presence), (&paths.content, SetupRule::Content)] {
            for path in list {
                state.setup.entry(key(path)).or_default().push((root.clone(), rule));
                state.records.get_mut(&root).unwrap().setup_keys.push(key(path));
            }
        }
        for folder in [root.clone(), claude] {
            state.folders.insert(key(&folder), Watched { path: folder.clone(), kind: Kind::Setup, roots: vec![root.clone()] });
            state.records.get_mut(&root).unwrap().setup_folders.push(key(&folder));
        }
        root
    }

    /// The change mark, the setup mark and the git mark of a project.
    fn marks_of(root: &Path) -> (bool, bool, bool) {
        let state = state();
        let record = &state.records[root];
        (record.mark, record.setup, record.git)
    }

    /// Takes the made-up project of `setup_record_of` out of the watch again.
    fn forget_setup(root: &Path) {
        let mut state = state();
        state.setup.retain(|_, entries| {
            entries.retain(|(known, _)| known != root);
            !entries.is_empty()
        });
        drop(state);
        forget(root);
    }

    fn event(kind: EventKind, path: PathBuf) {
        on_event(Ok(Event::new(kind).add_path(path)));
    }

    #[test]
    fn setup_memory_a_signal_for_a_setup_file_sets_the_setup_mark_and_not_the_change_mark() {
        let root = setup_record_of("setup-files");
        for path in [root.join("CLAUDE.md"), root.join(".claude").join("settings.json")] {
            signal(path.clone());
            assert_eq!(marks_of(&root), (false, true, false), "{}", path.display());
            assert_eq!(changes_of(&root), (false, vec![], false), "{}", path.display());
            state().records.get_mut(&root).unwrap().setup = false;
        }
        // A setup file in the task folder: the task list keeps its path as before, and the setup mark.
        signal(root.join(".dispatch").join("checks.txt"));
        assert_eq!(marks_of(&root), (true, true, false));
        assert_eq!(changes_of(&root).1, [kept(&["checks.txt"])]);
        forget_setup(&root);
        // An entry of the content folder counts; a deeper path and another file of the root do not.
        let root = setup_record_of("setup-content");
        signal(root.join("src").join("main.rs"));
        signal(root.join("README.md"));
        signal(root.join(".claude").join("memory.md"));
        signal(root.join(".dispatch").join("checks").join("full").join("deep").join("1.log"));
        assert_eq!(marks_of(&root), (false, false, false), "no setup path");
        signal(root.join(".dispatch").join("checks").join("full").join("started"));
        assert!(marks_of(&root).1);
        forget_setup(&root);
    }

    #[test]
    fn setup_memory_a_folder_entry_in_the_root_counts_only_when_it_comes_or_goes() {
        use notify::event::{CreateKind, ModifyKind, RemoveKind, RenameMode};
        let root = setup_record_of("setup-presence");
        // Windows gives a changed content for the entry `.dispatch` at each new task file.
        for path in [root.join(".dispatch"), root.join(".claude")] {
            event(EventKind::Modify(ModifyKind::Any), path.clone());
            assert_eq!(marks_of(&root), (false, false, false), "{}", path.display());
        }
        // The entry `briefs` of the task folder: the task list counts it as before, the setup does not.
        event(EventKind::Modify(ModifyKind::Any), root.join(".dispatch").join("briefs"));
        assert!(!marks_of(&root).1);
        state().records.get_mut(&root).unwrap().mark = false;
        for kind in [EventKind::Create(CreateKind::Folder), EventKind::Remove(RemoveKind::Folder), EventKind::Modify(ModifyKind::Name(RenameMode::Any))] {
            event(kind, root.join(".claude"));
            assert!(marks_of(&root).1, "{kind:?}");
            state().records.get_mut(&root).unwrap().setup = false;
        }
        // The removal of the task folder: the setup mark, and the task list sees a watched folder that left.
        event(EventKind::Remove(RemoveKind::Folder), root.join(".dispatch"));
        assert_eq!(marks_of(&root), (true, true, false));
        assert_eq!(changes_of(&root), (true, vec![], true));
        forget_setup(&root);
    }

    #[test]
    fn setup_memory_a_git_signal_sets_both_marks() {
        let root = setup_record_of("setup-git");
        signal(root.join(".git").join("index"));
        assert_eq!(marks_of(&root), (true, true, true));
        forget_setup(&root);
        // Below `refs` only the change mark and the git mark of the task list.
        let root = setup_record_of("setup-refs");
        signal(root.join(".git").join("refs").join("heads").join("main"));
        assert_eq!(marks_of(&root), (true, false, true));
        forget_setup(&root);
    }

    #[test]
    fn setup_memory_a_lost_signal_sets_the_setup_mark_of_each_project() {
        // `on_event` gives a lost signal to each record of the process; the lib tests run side by
        // side, so this test calls the part of one record on a record of its own.
        let mut record = Record::new(&at(&["setup-lost"]));
        record.lost();
        assert!(record.mark && record.relist && record.more, "the task list reads the whole project again");
        assert!(record.setup, "the setup mark");
        assert!(record.setup_relist, "the next setup build watches its folders again");
    }

    #[test]
    fn a_lost_signal_with_a_path_names_its_projects() {
        // An unknown path marks each record of the process in `on_event`; the lib tests run side by
        // side, so this test asks the function with folders of its own.
        let (one, two) = (at(&["lost-one"]), at(&["lost-two"]));
        let common = at(&["lost-common", ".git"]);
        let mut folders = HashMap::new();
        for (path, kind, roots) in [
            (one.join(".dispatch").join("plans"), Kind::Plain, vec![one.clone()]),
            (two.join(".dispatch").join("plans"), Kind::Plain, vec![two.clone()]),
            (common.join("refs"), Kind::Refs, vec![one.clone(), two.clone()]),
        ] {
            folders.insert(key(&path), Watched { path, kind, roots });
        }
        let named = |paths: &[PathBuf]| projects_of_error(&folders, paths);
        let plans = one.join(".dispatch").join("plans");
        let unknown = at(&["lost-unknown", ".dispatch"]);
        assert_eq!(named(&[plans.clone()]), Some(vec![one.clone()]), "a watched folder");
        assert_eq!(named(&[plans.join("sub").join("t-1.txt")]), Some(vec![one.clone()]), "an entry below it");
        assert_eq!(named(&[common.join("refs").join("heads")]), Some(vec![one.clone(), two.clone()]), "a folder of two projects");
        assert_eq!(named(&[plans.clone(), two.join(".dispatch").join("plans")]), Some(vec![one.clone(), two.clone()]), "two paths");
        assert_eq!(named(&[unknown.clone()]), None, "an unknown path");
        assert_eq!(named(&[plans, unknown]), None, "a known and an unknown path");
        assert_eq!(named(&[]), None, "no path");
    }

    #[test]
    fn setup_memory_a_setup_folder_that_left_leaves_the_record() {
        use notify::event::RemoveKind;
        let root = setup_record_of("setup-left");
        let claude = key(&root.join(".claude"));
        event(EventKind::Remove(RemoveKind::Folder), root.join(".claude"));
        let state_now = state();
        let record = &state_now.records[&root];
        assert!(record.setup && record.setup_relist && !record.mark);
        assert!(!record.setup_folders.contains(&claude));
        assert!(!state_now.folders.contains_key(&claude));
        drop(state_now);
        forget_setup(&root);
    }

    #[test]
    fn setup_memory_a_full_look_keeps_the_setup_folders_watched() {
        let root = setup_record_of("setup-full");
        let tasks = root.join(".dispatch");
        // The made-up folders do not exist: the full look lists none, and forgets each task folder.
        begin_read(&root, &tasks, None, true);
        let state_now = state();
        let record = &state_now.records[&root];
        assert!(record.folders.is_empty());
        assert_eq!(record.setup_folders, [key(&root), key(&root.join(".claude"))]);
        assert!(state_now.folders.get(&key(&root)).is_some_and(|folder| folder.kind == Kind::Setup));
        drop(state_now);
        // A setup signal still counts after the full look.
        signal(root.join("CLAUDE.md"));
        assert!(marks_of(&root).1);
        forget_setup(&root);
    }

    #[test]
    fn setup_memory_mark_and_mark_path_set_the_setup_mark() {
        let root = record_of("setup-marks");
        mark_path(&root.join(".dispatch").join("checks.txt"));
        assert!(marks_of(&root).1);
        state().records.get_mut(&root).unwrap().setup = false;
        mark(&root);
        assert!(marks_of(&root).1);
        state().records.get_mut(&root).unwrap().setup = false;
        // The mark of the setup by hand leaves the change mark of the task list as it is.
        state().records.get_mut(&root).unwrap().mark = false;
        mark_setup(&root);
        assert_eq!(marks_of(&root), (false, true, false));
        assert!(take_setup_mark(&root));
        assert!(!take_setup_mark(&root));
        forget(&root);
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

    /// The kinds of event of the Claude tests.
    fn create() -> EventKind {
        EventKind::Create(notify::event::CreateKind::Any)
    }

    fn change() -> EventKind {
        EventKind::Modify(notify::event::ModifyKind::Any)
    }

    #[test]
    fn claude_watch_the_rule_of_a_signal_by_its_path() {
        use notify::event::{ModifyKind, RemoveKind, RenameMode};
        let mut record = ClaudeRecord::new(&at(&["claude-rule", ".claude"]));
        let sep = MAIN_SEPARATOR.to_string();
        let path = |parts: &[&str]| parts.join(&sep);
        // `projects`, one name: a make, a removal or a rename sets the mark "folder list" of the
        // index; each signal lists that chat folder for the chat list.
        for kind in [create(), EventKind::Remove(RemoveKind::Folder), EventKind::Modify(ModifyKind::Name(RenameMode::Any))] {
            record.signal(CHATS, Some("D--a"), &kind);
            assert_eq!(std::mem::take(&mut record.index), IndexMarks { all: false, list: true, folders: vec![] }, "{kind:?}");
            assert_eq!(std::mem::take(&mut record.chats), ChatMarks { folders: vec!["D--a".to_string()], ..ChatMarks::default() }, "{kind:?}");
        }
        // Another signal of a chat folder marks that folder for the index too.
        record.signal(CHATS, Some("D--a"), &change());
        assert_eq!(std::mem::take(&mut record.index), IndexMarks { all: false, list: false, folders: vec!["D--a".to_string()] });
        assert_eq!(std::mem::take(&mut record.chats).folders, ["D--a"]);
        // `projects`, a chat file: a new line marks only the file for the chat list.
        let chat = path(&["D--a", "s-1.jsonl"]);
        record.signal(CHATS, Some(&chat), &change());
        record.signal(CHATS, Some(&chat), &change());
        assert_eq!(std::mem::take(&mut record.index), IndexMarks::default());
        assert_eq!(std::mem::take(&mut record.chats), ChatMarks { files: vec![chat.clone()], ..ChatMarks::default() });
        // A new or a removed chat file also marks its chat folder for the index and the chat list.
        for kind in [create(), EventKind::Remove(RemoveKind::File)] {
            record.signal(CHATS, Some(&chat), &kind);
            assert_eq!(std::mem::take(&mut record.index).folders, ["D--a"], "{kind:?}");
            assert_eq!(std::mem::take(&mut record.chats), ChatMarks { folders: vec!["D--a".to_string()], files: vec![chat.clone()], ..ChatMarks::default() }, "{kind:?}");
        }
        // The folder of the agents of a session: only the index.
        record.signal(CHATS, Some(&path(&["D--a", "s-1"])), &create());
        assert_eq!(std::mem::take(&mut record.index).folders, ["D--a"]);
        assert_eq!(std::mem::take(&mut record.chats), ChatMarks::default());
        // Agent files and tool results: no mark.
        record.signal(CHATS, Some(&path(&["D--a", "s-1", "subagents", "agent-1.jsonl"])), &create());
        record.signal(CHATS, Some(&path(&["D--a", "s-1", "tool-results"])), &change());
        assert_eq!((std::mem::take(&mut record.index), std::mem::take(&mut record.chats), record.workers), (IndexMarks::default(), ChatMarks::default(), false));
        // `jobs`, each path: the worker list.
        record.signal(JOBS, Some(&path(&["w-1", "state.json"])), &change());
        assert!(std::mem::take(&mut record.workers));
        record.signal(JOBS, Some("w-2"), &create());
        assert!(std::mem::take(&mut record.workers));
        assert_eq!(std::mem::take(&mut record.chats), ChatMarks::default());
        // `sessions`, each entry: the worker list and the session files of the chat list.
        record.signal(SESSIONS, Some("123.json"), &change());
        assert!(std::mem::take(&mut record.workers));
        assert_eq!(std::mem::take(&mut record.chats), ChatMarks { sessions: true, ..ChatMarks::default() });
        // Above 256 kept paths of one reader the mark "all" of that reader replaces them.
        for n in 0..=CLAUDE_PATH_LIMIT {
            record.signal(CHATS, Some(&format!("D--{n}")), &change());
        }
        let (index, chats) = (std::mem::take(&mut record.index), std::mem::take(&mut record.chats));
        assert!(index.all && index.folders.is_empty() && chats.all && chats.folders.is_empty());
        // A watched folder that left: its readers look as before, and its watch starts again.
        for folder in &mut record.folders {
            folder.not_watched = None;
        }
        record.signal(JOBS, None, &change());
        assert!(record.folders[JOBS].not_watched.is_none() && !record.workers);
        record.signal(JOBS, None, &EventKind::Remove(RemoveKind::Folder));
        assert!(record.folders[JOBS].not_watched.is_some() && record.folders[JOBS].retry && record.workers);
    }

    #[test]
    fn claude_watch_a_claude_signal_sets_no_mark_of_a_project() {
        let root = setup_record_of("claude-no-project");
        let claude = root.join(".claude");
        // A project whose `.claude` holds the chats: the Claude record takes the signals below it.
        test_claude_record(&claude);
        let chat = claude.join("projects").join("D--a").join("s-1.jsonl");
        event(create(), chat.clone());
        signal(claude.join("jobs").join("w-1").join("state.json"));
        signal(claude.join("sessions").join("1.json"));
        assert_eq!(marks_of(&root), (false, false, false));
        assert_eq!(changes_of(&root), (false, vec![], false));
        let state_now = state();
        let record = &state_now.claude[&claude];
        assert_eq!(record.chats.files, [kept(&["D--a", "s-1.jsonl"])]);
        assert!(record.workers && record.chats.sessions);
        drop(state_now);
        // A lost signal that names a path in a Claude folder marks only the Claude record.
        let error = notify::Error::generic("lost").add_path(claude.join("projects"));
        on_event(Err(error));
        assert_eq!(marks_of(&root), (false, false, false));
        let state_now = state();
        let record = &state_now.claude[&claude];
        assert!(record.index.all && record.chats.all && record.workers);
        drop(state_now);
        test_forget_claude(&claude);
        forget_setup(&root);
    }

    #[test]
    fn claude_watch_a_lost_signal_with_no_path_marks_each_reader() {
        // `on_event` gives a lost signal with no path to each record of the process; the lib tests
        // run side by side, so this test calls the part of one record on records of its own.
        let mut record = ClaudeRecord::new(&at(&["claude-lost", ".claude"]));
        record.lost();
        assert!(record.index.all && record.chats.all && record.workers);
        let mut project = Record::new(&at(&["claude-lost"]));
        project.lost();
        assert!(project.mark && project.more);
    }

    #[test]
    fn claude_watch_each_mark_is_taken_and_cleared_before_the_look() {
        let claude = at(&["claude-take", ".claude"]);
        test_claude_record(&claude);
        let projects = claude.join("projects");
        // The first take of each reader is its first look.
        assert!(take_index(&projects).is_some_and(|take| take.all));
        assert!(take_chats(&claude).all);
        assert!(take_workers(&claude));
        // With no mark each reader looks at nothing.
        assert_eq!(take_index(&projects), Some(IndexTake::default()));
        assert_eq!(take_chats(&claude), ChatTake::default());
        assert!(!take_workers(&claude));
        // A mark is given one time.
        test_claude_signal(create(), &projects.join("D--a").join("s-1.jsonl"));
        test_claude_signal(change(), &claude.join("sessions").join("1.json"));
        assert_eq!(take_index(&projects), Some(IndexTake { all: false, list: false, folders: vec!["D--a".to_string()] }));
        assert_eq!(take_index(&projects), Some(IndexTake::default()));
        assert_eq!(take_chats(&claude), ChatTake { all: false, sessions: true, folders: vec!["D--a".to_string()], files: vec![kept(&["D--a", "s-1.jsonl"])] });
        assert_eq!(take_chats(&claude), ChatTake::default());
        assert!(take_workers(&claude));
        assert!(!take_workers(&claude));
        // A mark by hand of the workers.
        state().claude.get_mut(&claude).unwrap().hand = true;
        mark_workers();
        assert!(take_workers(&claude));
        state().claude.get_mut(&claude).unwrap().hand = false;
        // A folder that is not watched: the index refreshes as before, the lists look each time.
        state().claude.get_mut(&claude).unwrap().folders[SESSIONS].not_watched = Some("why".to_string());
        assert!(take_workers(&claude));
        assert!(take_workers(&claude));
        assert!(take_chats(&claude).sessions);
        state().claude.get_mut(&claude).unwrap().folders[CHATS].not_watched = Some("why".to_string());
        assert_eq!(take_index(&projects), None);
        assert!(take_chats(&claude).all);
        // An index of a folder that nobody watched.
        assert_eq!(take_index(&at(&["nobody", ".claude", "projects"])), None);
        test_forget_claude(&claude);
    }
}
