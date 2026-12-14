//! The watch of the task folders through the call of a window (ticket
//! the-host-learns-of-a-change-from-the): `task_list_shared` answers from memory while nothing
//! changed, a file signal of the system starts one read of that project, and the full look finds
//! a change whose signal was lost. After a signal for a file of a task that read is a small read
//! (ticket a-change-of-a-task-file-lists-only-its): the watch counts it apart from the reads of the
//! whole project. A change of the tickets or of a run file of an action is a small read too (ticket
//! the-git-ticket-action-and-save-steps-run).
//!
//! The setup read answers from memory too while no setup file changed (ticket
//! the-setup-read-answers-from-memory).
//!
//! The chat list and the worker list learn of a change of the folders of Claude Code from the
//! system too (ticket the-worker-list-and-the-chat-list-learn): each has a `Core` on a scratch
//! home folder of its own, apart from the home folder of the process.
//!
//! The projects are scratch folders in the temp folder, with no git and no chat files, so the
//! tests run on Windows, on a Mac and on Linux. The watcher, its test switches and the home folder
//! are of the whole process: the tests run one at a time, under one lock.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use dispatch_lib::core::chats::chat_list;
use dispatch_lib::core::pipeline::{pipeline_plan_shared, task_list_shared};
use dispatch_lib::core::tickets::ticket_add;
use dispatch_lib::core::{watch, Core, EventSink};
use serde_json::Value;

/// The lock of the tests of this file.
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

/// The scratch folder of this test process.
fn base() -> &'static Path {
    static BASE: OnceLock<PathBuf> = OnceLock::new();
    BASE.get_or_init(|| {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        // On a Mac the temp folder is below a link, and the signals name the real path.
        let temp = std::env::temp_dir();
        let temp = if cfg!(windows) { temp } else { fs::canonicalize(&temp).unwrap_or(temp) };
        let base = temp.join(format!("dispatch-watch-test-{}-{nanos}", std::process::id()));
        let home = base.join("home");
        fs::create_dir_all(home.join(".claude").join("projects")).unwrap();
        // The home folder of the test process is a scratch folder: no chat file of the user is
        // read. SAFETY: the caller holds the lock of the tests, and this runs before the first
        // call into the library, so no other thread reads the environment now.
        unsafe {
            std::env::set_var("USERPROFILE", &home);
            std::env::set_var("HOME", &home);
        }
        base
    })
}

/// Starts a test: takes the lock, makes the scratch home folder and sets each switch of the
/// process back, also after a test that failed.
fn start() -> MutexGuard<'static, ()> {
    let held = ONE_AT_A_TIME.lock().unwrap_or_else(PoisonError::into_inner);
    base();
    watch::test_drop_signals(false);
    watch::test_full_look(None);
    watch::test_folder_limit(None);
    held
}

fn write(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

/// A scratch project with the task `t-1`: a state file and a plan.
fn project(name: &str) -> PathBuf {
    let root = base().join(name);
    let tasks = root.join(".dispatch");
    fs::create_dir_all(tasks.join("briefs")).unwrap();
    write(&tasks.join("t-1.state"), "planning\n");
    write(&tasks.join("plans").join("t-1.md"), "# Plan t-1: the first plan\n");
    root
}

/// The task list of a project as a window gets it.
fn list(root: &Path) -> Value {
    let reply = task_list_shared(root.to_string_lossy().into_owned()).expect("the task list");
    serde_json::to_value(&*reply).unwrap()
}

/// A task of a list.
fn task<'a>(list: &'a Value, name: &str) -> Option<&'a Value> {
    list["tasks"].as_array()?.iter().find(|task| task["name"] == name)
}

fn counts(root: &Path) -> watch::Counts {
    watch::counts(root).expect("the watch has a record of the project")
}

/// Asks for the task list until three requests in a row read nothing: the signals of the writes of
/// the first reads have arrived. Gives the list and how many reads it took, the small reads too.
fn settle(root: &Path) -> (Value, u64) {
    let start = Instant::now();
    let reads = |root: &Path| watch::counts(root).map_or(0, |counts| counts.reads + counts.small_reads);
    let first = reads(root);
    let mut quiet = 0;
    loop {
        let before = reads(root);
        let reply = list(root);
        let after = reads(root);
        quiet = if after == before { quiet + 1 } else { 0 };
        if quiet == 3 {
            return (reply, after - first);
        }
        assert!(start.elapsed() < Duration::from_secs(30), "the project does not settle: {} reads", after - first);
        std::thread::sleep(Duration::from_millis(150));
    }
}

/// The setup of a project as a window gets it (ticket the-setup-read-answers-from-memory).
fn setup(root: &Path) -> Value {
    let reply = pipeline_plan_shared(root.to_string_lossy().into_owned()).expect("the setup");
    serde_json::to_value(&*reply).unwrap()
}

/// A step of a setup by its title.
fn step<'a>(setup: &'a Value, title: &str) -> Option<&'a Value> {
    setup["steps"].as_array()?.iter().find(|step| step["title"] == title)
}

/// Asks for the setup until three requests in a row build nothing. Gives the setup.
fn settle_setup(root: &Path) -> Value {
    let start = Instant::now();
    let builds = |root: &Path| watch::counts(root).map_or(0, |counts| counts.setup_reads);
    let mut quiet = 0;
    loop {
        let before = builds(root);
        let reply = setup(root);
        quiet = if builds(root) == before { quiet + 1 } else { 0 };
        if quiet == 3 {
            return reply;
        }
        assert!(start.elapsed() < Duration::from_secs(30), "the setup does not settle: {} builds", builds(root));
        std::thread::sleep(Duration::from_millis(150));
    }
}

/// Asks for the setup until it shows the change, and fails after 2 seconds.
fn setup_within_two_seconds(root: &Path, what: &str, shows: impl Fn(&Value) -> bool) {
    let start = Instant::now();
    loop {
        if shows(&setup(root)) {
            return;
        }
        assert!(start.elapsed() < Duration::from_secs(2), "{what} did not reach the setup within 2 seconds");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Asks for the task list until it shows the change, and fails after 2 seconds.
fn within_two_seconds(root: &Path, what: &str, shows: impl Fn(&Value) -> bool) {
    let start = Instant::now();
    loop {
        if shows(&list(root)) {
            return;
        }
        assert!(start.elapsed() < Duration::from_secs(2), "{what} did not reach the task list within 2 seconds");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn a_quiet_project_answers_from_memory() {
    let _held = start();
    let root = project("quiet");
    let (reply, _) = settle(&root);
    assert!(task(&reply, "t-1").is_some());
    assert!(reply["notWatched"].is_null(), "{}", reply["notWatched"]);
    let before = counts(&root);
    for _ in 0..10 {
        assert_eq!(list(&root), reply);
    }
    let after = counts(&root);
    assert_eq!(after.reads, before.reads, "10 requests of a quiet project add no project read");
    assert_eq!(after.memory, before.memory + 10);
    assert_eq!(after.chat_updates, before.chat_updates);
}

#[test]
fn a_changed_task_file_reaches_the_list_within_two_seconds() {
    let _held = start();
    let (root, other) = (project("changes"), project("changes-other"));
    let tasks = root.join(".dispatch");
    settle(&root);
    settle(&other);
    let (before, other_before) = (counts(&root), counts(&other));
    // A state file.
    write(&tasks.join("t-1.state"), "working\n");
    within_two_seconds(&root, "the changed state file", |list| task(list, "t-1").is_some_and(|task| task["state"] == "working"));
    // A plan.
    write(&tasks.join("plans").join("t-2.md"), "# Plan t-2: the second plan\n");
    within_two_seconds(&root, "the new plan", |list| task(list, "t-2").is_some_and(|task| !task["plan"].is_null()));
    // A report.
    write(&tasks.join("t-2.md"), "state: needs-decision\nneeds: decision\nfiles: none\nplan: .dispatch/plans/t-2.md\n\n## What changed\nNothing.\n");
    within_two_seconds(&root, "the new report", |list| task(list, "t-2").is_some_and(|task| !task["report"].is_null()));
    // A brief.
    write(&tasks.join("briefs").join("t-1.md"), "# t-1: the brief\n\n## The user's words\nA test.\n");
    within_two_seconds(&root, "the new brief", |list| task(list, "t-1").is_some_and(|task| !task["brief"].is_null()));
    // Each of the four changes had a small read, also the writes that these reads made (the log of
    // a task): no read of the whole project from the first change until the project is quiet.
    let (reply, _) = settle(&root);
    let after = counts(&root);
    assert_eq!(after.reads, before.reads, "a change of a task file gives no read of the whole project");
    assert!(after.small_reads >= before.small_reads + 4, "{} small reads after four changes", after.small_reads - before.small_reads);
    // The list of the small reads shows the four changes together.
    assert_eq!(task(&reply, "t-1").map(|task| (task["state"].clone(), task["brief"].is_null())), Some((Value::from("working"), false)));
    assert_eq!(task(&reply, "t-2").map(|task| (task["plan"].is_null(), task["report"].is_null())), Some((false, false)));
    // The other project had no change: its requests read nothing.
    for _ in 0..5 {
        list(&other);
    }
    let other_after = counts(&other);
    assert_eq!(other_after.reads, other_before.reads, "a change of one project reads no other project");
    assert_eq!(other_after.small_reads, other_before.small_reads, "and gives it no small read");
    assert_eq!(other_after.memory, other_before.memory + 5);
}

/// Ticket the-git-ticket-action-and-save-steps-run: a new run file of an action and a new line in
/// the tickets file, each written by another program, reach the task list within 2 seconds. Each
/// is a small read: the project has no read of the whole project.
#[test]
fn a_new_run_file_and_a_new_ticket_line_reach_the_list_with_no_project_read() {
    let _held = start();
    let root = project("own-steps");
    let tasks = root.join(".dispatch");
    let run = |number: u32| {
        format!(
            "{{\"id\":\"a-1-2026010{number}-000000\",\"action\":\"a-1\",\"name\":\"One\",\"started\":{number}000,\"ended\":{number}500,\"state\":\"done\",\"step\":0,\"values\":{{}},\"steps\":[{{\"kind\":\"claude\",\"text\":\"The brief.\",\"state\":\"done\",\"started\":{number}000}}],\"note\":\"\"}}\n"
        )
    };
    write(&tasks.join("actions.json"), "{\"actions\":[{\"id\":\"a-1\",\"name\":\"One\",\"steps\":[{\"kind\":\"claude\",\"brief\":\"The brief.\",\"ticket\":\"t-1\",\"auto\":false}]}]}\n");
    write(&tasks.join("actions").join("a-1-20260101-000000.json"), &run(1));
    ticket_add(root.to_string_lossy().into_owned(), "A first ticket".to_string(), None, None, None).unwrap();
    let has_run = |list: &Value, id: &str| list["actions"]["runs"].as_array().is_some_and(|runs| runs.iter().any(|run| run["id"] == id));
    let has_ticket = |list: &Value, id: &str| list["tickets"].as_array().is_some_and(|tickets| tickets.iter().any(|ticket| ticket["id"] == id));
    let (old, _) = settle(&root);
    assert!(has_run(&old, "a-1-20260101-000000") && !has_run(&old, "a-1-20260102-000000"), "{}", old["actions"]);
    assert!(!has_ticket(&old, "by-hand"));
    let before = counts(&root);
    // A new run file.
    write(&tasks.join("actions").join("a-1-20260102-000000.json"), &run(2));
    within_two_seconds(&root, "the new run file", |list| has_run(list, "a-1-20260102-000000"));
    // A new line in the tickets file: the first line again, with another id.
    let file = tasks.join("tickets.jsonl");
    let text = fs::read_to_string(&file).unwrap();
    let first = text.lines().next().unwrap();
    let id = serde_json::from_str::<Value>(first).unwrap()["id"].as_str().unwrap().to_string();
    write(&file, &format!("{}\n{}\n", text.trim_end(), first.replace(&id, "by-hand")));
    within_two_seconds(&root, "the new ticket line", |list| has_ticket(list, "by-hand"));
    let (reply, _) = settle(&root);
    assert!(has_run(&reply, "a-1-20260102-000000") && has_ticket(&reply, "by-hand"));
    let after = counts(&root);
    assert_eq!(after.reads, before.reads, "a new run file and a new ticket line give no read of the whole project");
    assert!(after.small_reads >= before.small_reads + 2, "{} small reads after two changes", after.small_reads - before.small_reads);
}

#[test]
fn a_file_below_work_proof_or_archive_sets_no_mark() {
    let _held = start();
    let root = project("deep");
    let tasks = root.join(".dispatch");
    let deep = [tasks.join("work").join("1"), tasks.join("proof").join("t-1"), tasks.join("archive").join("tasks").join("t-0")];
    for folder in &deep {
        fs::create_dir_all(folder).unwrap();
    }
    settle(&root);
    assert!(!watch::test_marked(&root));
    let before = counts(&root);
    for folder in &deep {
        write(&folder.join("new.txt"), "new\n");
    }
    std::thread::sleep(Duration::from_millis(700));
    assert!(!watch::test_marked(&root), "a file below a work folder, proof or archive sets no change mark");
    list(&root);
    assert_eq!(counts(&root).reads, before.reads);
    // The record of a work folder sets the mark. It is no file of one task: the whole project is
    // read, with no small read.
    write(&tasks.join("work").join("1.record"), "ticket: t-9\n");
    let start = Instant::now();
    while !watch::test_marked(&root) {
        assert!(start.elapsed() < Duration::from_secs(2), "a change of work/1.record sets the change mark");
        std::thread::sleep(Duration::from_millis(20));
    }
    list(&root);
    let first = counts(&root);
    assert_eq!((first.reads, first.small_reads), (before.reads + 1, before.small_reads), "a change of work/1.record reads the whole project, with no small read");
    // Windows gives the signal for the folder `work` as an entry of the task folder only when the
    // read lists that folder: one small read that builds no task can follow.
    settle(&root);
    let after = counts(&root);
    assert_eq!(after.reads, first.reads);
    assert!(after.small_reads <= before.small_reads + 1, "{} small reads after the change of work/1.record", after.small_reads - before.small_reads);
}

#[test]
fn a_large_proof_folder_is_not_watched_and_not_counted() {
    let _held = start();
    let (small, large) = (project("proof-small"), project("proof-large"));
    for root in [&small, &large] {
        fs::create_dir_all(root.join(".dispatch").join("proof").join("t-1")).unwrap();
    }
    for n in 0..2100 {
        fs::create_dir_all(large.join(".dispatch").join("proof").join(format!("t-{n}")).join("pictures")).unwrap();
    }
    let (small_reply, _) = settle(&small);
    let (large_reply, _) = settle(&large);
    assert!(small_reply["notWatched"].is_null());
    assert!(large_reply["notWatched"].is_null(), "{}", large_reply["notWatched"]);
    let (small, large) = (counts(&small), counts(&large));
    assert!(small.folders > 0);
    assert_eq!(large.folders, small.folders, "the folders below proof are not watched and not counted");
}

#[test]
fn a_lost_signal_is_found_by_the_full_look() {
    let _held = start();
    let root = project("lost");
    let report = root.join(".dispatch").join("t-1.md");
    write(&report, "state: needs-decision\nneeds: decision\nfiles: none\nplan: .dispatch/plans/t-1.md\n\n## What changed\nThe first text.\n");
    let (old, _) = settle(&root);
    let size = |list: &Value| task(list, "t-1").and_then(|task| task["report"]["size"].as_u64());
    assert!(size(&old).is_some());
    let before = counts(&root);
    // The signals of the system are lost from now on.
    watch::test_drop_signals(true);
    write(&report, "state: needs-decision\nneeds: decision\nfiles: none\nplan: .dispatch/plans/t-1.md\n\n## What changed\nThe second text, which is longer.\n");
    for _ in 0..4 {
        std::thread::sleep(Duration::from_millis(150));
        assert_eq!(size(&list(&root)), size(&old), "the list stays old while the full look is not due");
    }
    assert_eq!(counts(&root).reads, before.reads);
    // The full look is due.
    watch::test_full_look(Some(Duration::from_millis(1)));
    std::thread::sleep(Duration::from_millis(5));
    let new = list(&root);
    watch::test_full_look(None);
    watch::test_drop_signals(false);
    assert_ne!(size(&new), size(&old), "the full look shows the change");
    let after = counts(&root);
    assert_eq!(after.reads, before.reads + 1);
    assert_eq!(after.full_looks, before.full_looks + 1);
}

#[test]
fn a_project_that_is_not_watched_says_so_and_reads_at_each_request() {
    let _held = start();
    let root = project("limit");
    for folder in ["logs", "merge", "work", "new-tickets"] {
        fs::create_dir_all(root.join(".dispatch").join(folder)).unwrap();
    }
    watch::test_folder_limit(Some(3));
    let reply = list(&root);
    let reason = reply["notWatched"].as_str().expect("the reply says that the project is not watched");
    assert!(reason.starts_with("Dispatch cannot watch this project for changes (it has "), "{reason}");
    assert!(reason.ends_with("folders to watch, and the limit is 3). It looks at all files each 5 seconds, as before."), "{reason}");
    let before = counts(&root);
    assert_eq!(before.folders, 0);
    for _ in 0..3 {
        assert_eq!(list(&root)["notWatched"].as_str(), Some(reason));
    }
    let after = counts(&root);
    watch::test_folder_limit(None);
    assert_eq!(after.reads, before.reads + 3, "each request of a project that is not watched reads it");
    assert_eq!(after.memory, before.memory);
}

#[test]
fn a_folder_that_does_not_exist_gets_no_record() {
    let _held = start();
    let missing = base().join("missing").join("project");
    let folders = watch::watched_folders();
    for _ in 0..2 {
        let error = task_list_shared(missing.to_string_lossy().into_owned()).err().expect("a folder that does not exist gives an error");
        assert!(error.starts_with("not a folder"), "{error}");
    }
    assert_eq!(watch::counts(&missing), None, "the watch holds no record of the folder");
    assert_eq!(watch::watched_folders(), folders, "the watch holds no folder for it");
}

#[test]
fn a_project_settles_after_one_change() {
    let _held = start();
    let root = project("settles");
    settle(&root);
    let before = counts(&root);
    write(&root.join(".dispatch").join("plans").join("t-2.md"), "# Plan t-2: the second plan\n");
    within_two_seconds(&root, "the new plan", |list| task(list, "t-2").is_some());
    // The requests of the next seconds: the writes of a read (the log, the cost file) cause at
    // most two more reads. Each is a small read: no read of the whole project.
    for _ in 0..12 {
        std::thread::sleep(Duration::from_millis(250));
        list(&root);
    }
    let settled = counts(&root);
    assert!((1..=3).contains(&(settled.small_reads - before.small_reads)), "{} small reads after one change", settled.small_reads - before.small_reads);
    assert_eq!(settled.reads, before.reads, "a new plan gives no read of the whole project");
    for _ in 0..10 {
        list(&root);
    }
    let after = counts(&root);
    assert_eq!((after.reads, after.small_reads), (settled.reads, settled.small_reads), "then the memory answers");
    assert_eq!(after.memory, settled.memory + 10);
}

/// Ticket the-setup-read-answers-from-memory: 10 setup requests of a quiet project build nothing.
#[test]
fn a_quiet_project_answers_the_setup_from_memory() {
    let _held = start();
    let root = project("setup-quiet");
    settle(&root);
    let reply = settle_setup(&root);
    let before = counts(&root);
    for _ in 0..10 {
        assert_eq!(setup(&root), reply);
    }
    let after = counts(&root);
    assert_eq!(after.setup_reads, before.setup_reads, "10 setup requests of a quiet project add no setup build");
    assert_eq!(after.setup_memory, before.setup_memory + 10);
}

/// Ticket the-setup-read-answers-from-memory: a change of `.dispatch/checks.txt`, of `CLAUDE.md`
/// and of `.claude/settings.json` by another program reaches the setup within 2 seconds. The
/// other project builds nothing.
#[test]
fn a_changed_setup_file_reaches_the_setup_within_two_seconds() {
    let _held = start();
    let (root, other) = (project("setup-changes"), project("setup-changes-other"));
    for root in [&root, &other] {
        settle(root);
        settle_setup(root);
    }
    let other_before = counts(&other);
    write(&root.join(".dispatch").join("checks.txt"), "unit | cargo test\n");
    setup_within_two_seconds(&root, "the changed checks.txt", |setup| setup["checks"].as_str().is_some_and(|checks| checks.contains("unit | cargo test")));
    write(&root.join("CLAUDE.md"), "# The project\n\n## Working rules\n- One rule.\n");
    setup_within_two_seconds(&root, "the changed CLAUDE.md", |setup| step(setup, "Working rules").is_some_and(|step| step["done"] == true));
    write(&root.join(".claude").join("settings.json"), "{ \"worktree\": { \"bgIsolation\": \"none\" } }\n");
    setup_within_two_seconds(&root, "the changed .claude/settings.json", |setup| step(setup, "Worktree isolation off").is_some_and(|step| step["done"] == true));
    for _ in 0..5 {
        setup(&other);
    }
    let other_after = counts(&other);
    assert_eq!(other_after.setup_reads, other_before.setup_reads, "a change of one project builds the setup of no other project");
    assert_eq!(other_after.setup_memory, other_before.setup_memory + 5);
}

/// Ticket the-setup-read-answers-from-memory: a new brief and a new file in a code folder give no
/// setup build, and no read of the whole project to the task list.
#[test]
fn a_new_brief_or_code_file_gives_no_setup_build() {
    let _held = start();
    let root = project("setup-quiet-files");
    settle(&root);
    settle_setup(&root);
    let before = counts(&root);
    write(&root.join(".dispatch").join("briefs").join("t-1.md"), "# t-1: the brief\n\n## The user's words\nA test.\n");
    write(&root.join("src").join("a.txt"), "code\n");
    std::thread::sleep(Duration::from_millis(700));
    settle(&root);
    for _ in 0..5 {
        setup(&root);
    }
    let after = counts(&root);
    assert_eq!(after.setup_reads, before.setup_reads, "a new brief and a new code file give no setup build");
    assert_eq!(after.reads, before.reads, "and no read of the whole project");
}

/// Ticket the-setup-read-answers-from-memory: a project that is not watched builds the setup at each
/// request.
#[test]
fn a_project_that_is_not_watched_builds_the_setup_at_each_request() {
    let _held = start();
    let root = project("setup-limit");
    for folder in ["logs", "merge", "work", "new-tickets"] {
        fs::create_dir_all(root.join(".dispatch").join(folder)).unwrap();
    }
    watch::test_folder_limit(Some(3));
    assert!(list(&root)["notWatched"].is_string());
    let before = counts(&root);
    for _ in 0..3 {
        setup(&root);
    }
    let after = counts(&root);
    watch::test_folder_limit(None);
    assert_eq!(after.setup_reads, before.setup_reads + 3, "each setup request of a project that is not watched builds it");
    assert_eq!(after.setup_memory, before.setup_memory);
}

/// Ticket the-worker-list-and-the-chat-list-learn: a `Core` sends its events nowhere in a test.
struct NoSink;

impl EventSink for NoSink {
    fn emit(&self, _event: &str, _payload: Value) {}
}

/// A scratch home folder with these folders of `.claude`, and a `Core` on it. Gives the `.claude`
/// folder and the core.
fn claude_home(name: &str, folders: &[&str]) -> (PathBuf, Core) {
    let home = base().join(name);
    let claude = home.join(".claude");
    for folder in folders {
        fs::create_dir_all(claude.join(folder)).unwrap();
    }
    let core = Core::new(Ok(base().join(format!("{name}-data"))), Ok(home), "test".to_string(), std::sync::Arc::new(NoSink));
    (claude, core)
}

/// A chat file with a cwd and a title.
fn chat_file(path: &Path, title: &str) {
    write(path, &format!("{{\"type\":\"user\",\"cwd\":\"D:\\\\a\"}}\n{{\"type\":\"ai-title\",\"aiTitle\":\"{title}\"}}\n"));
}

/// The chat list of a core as a window gets it.
fn chats(core: &Core) -> Value {
    serde_json::to_value(chat_list(core)).unwrap()
}

/// A chat of a chat list by its id.
fn chat<'a>(list: &'a Value, id: &str) -> Option<&'a Value> {
    list.as_array()?.iter().find(|chat| chat["id"] == id)
}

fn claude_counts(claude: &Path) -> watch::ClaudeCounts {
    watch::claude_counts(claude).expect("the watch has a record of the Claude folder")
}

/// Asks for the chat list until three requests in a row list no folder and ask no file: the
/// signals of the writes before have arrived. Gives the list.
fn settle_chats(core: &Core, claude: &Path) -> Value {
    let start = Instant::now();
    let looks = |claude: &Path| watch::claude_counts(claude).map(|counts| (counts.chat_lists, counts.chat_files, counts.chat_full, counts.chat_small));
    let mut quiet = 0;
    loop {
        let before = looks(claude);
        let reply = chats(core);
        quiet = if looks(claude) == before { quiet + 1 } else { 0 };
        if quiet == 3 {
            return reply;
        }
        assert!(start.elapsed() < Duration::from_secs(30), "the chat list does not settle");
        std::thread::sleep(Duration::from_millis(150));
    }
}

/// Asks for the chat list until it shows the change, and fails after 2 seconds.
fn chats_within_two_seconds(core: &Core, what: &str, shows: impl Fn(&Value) -> bool) {
    let start = Instant::now();
    loop {
        if shows(&chats(core)) {
            return;
        }
        assert!(start.elapsed() < Duration::from_secs(2), "{what} did not reach the chat list within 2 seconds");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Ticket the-worker-list-and-the-chat-list-learn: a quiet chat list answers from memory, and a new
/// chat, a new title line, a removed chat and a new chat folder each show within 2 seconds.
#[test]
fn a_quiet_chat_list_answers_from_memory_and_a_change_shows_within_two_seconds() {
    let _held = start();
    let (claude, core) = claude_home("chats-home", &["projects", "jobs", "sessions"]);
    let folder = claude.join("projects").join("D--a");
    chat_file(&folder.join("c-1.jsonl"), "first");
    let reply = settle_chats(&core, &claude);
    assert_eq!(chat(&reply, "c-1").map(|chat| chat["title"].clone()), Some(Value::from("first")));
    let before = claude_counts(&claude);
    for _ in 0..10 {
        assert_eq!(chats(&core), reply);
    }
    let after = claude_counts(&claude);
    assert_eq!((after.chat_lists, after.chat_files), (before.chat_lists, before.chat_files), "10 requests of a quiet chat list list no folder and ask no file");
    assert_eq!(after.chat_memory, before.chat_memory + 10);

    // A new chat.
    chat_file(&folder.join("c-2.jsonl"), "second");
    chats_within_two_seconds(&core, "the new chat", |list| chat(list, "c-2").is_some_and(|chat| chat["title"] == "second"));
    // A new title line at the end of the file.
    let mut text = fs::read_to_string(folder.join("c-2.jsonl")).unwrap();
    text.push_str("{\"type\":\"custom-title\",\"customTitle\":\"renamed\"}\n");
    write(&folder.join("c-2.jsonl"), &text);
    chats_within_two_seconds(&core, "the new title line", |list| chat(list, "c-2").is_some_and(|chat| chat["title"] == "renamed"));
    // A removed chat.
    fs::remove_file(folder.join("c-2.jsonl")).unwrap();
    chats_within_two_seconds(&core, "the removal of the chat", |list| chat(list, "c-2").is_none());
    // A new chat folder with a chat file.
    chat_file(&claude.join("projects").join("D--b").join("c-3.jsonl"), "third");
    chats_within_two_seconds(&core, "the new chat folder", |list| chat(list, "c-3").is_some());
    let after = claude_counts(&claude);
    assert_eq!(after.chat_full, before.chat_full, "no change needed a listing of each chat folder");
}

/// Ticket the-worker-list-and-the-chat-list-learn: with the signals lost a new chat shows only after
/// the safety look is due.
#[test]
fn a_lost_chat_signal_is_found_by_the_safety_look() {
    let _held = start();
    let (claude, core) = claude_home("chats-lost-home", &["projects", "jobs", "sessions"]);
    let folder = claude.join("projects").join("D--a");
    chat_file(&folder.join("l-1.jsonl"), "first");
    settle_chats(&core, &claude);
    watch::test_drop_signals(true);
    chat_file(&folder.join("l-2.jsonl"), "second");
    for _ in 0..4 {
        std::thread::sleep(Duration::from_millis(150));
        assert!(chat(&chats(&core), "l-2").is_none(), "the list stays old while the safety look is not due");
    }
    let before = claude_counts(&claude);
    watch::test_full_look(Some(Duration::from_millis(1)));
    std::thread::sleep(Duration::from_millis(5));
    let new = chats(&core);
    watch::test_full_look(None);
    watch::test_drop_signals(false);
    assert!(chat(&new, "l-2").is_some(), "the safety look shows the new chat");
    assert_eq!(claude_counts(&claude).chat_full, before.chat_full + 1);
}

/// Ticket the-worker-list-and-the-chat-list-learn: a signal in a Claude folder gives no project read
/// and no setup build.
#[test]
fn a_claude_signal_gives_no_project_read_and_no_setup_build() {
    let _held = start();
    let root = project("claude-quiet");
    settle(&root);
    settle_setup(&root);
    let (claude, core) = claude_home("chats-project-home", &["projects", "jobs", "sessions"]);
    settle_chats(&core, &claude);
    let before = counts(&root);
    chat_file(&claude.join("projects").join("D--a").join("p-1.jsonl"), "first");
    write(&claude.join("jobs").join("w-9").join("state.json"), "{}");
    write(&claude.join("sessions").join("9.json"), "{}");
    chats_within_two_seconds(&core, "the new chat", |list| chat(list, "p-1").is_some());
    std::thread::sleep(Duration::from_millis(300));
    list(&root);
    setup(&root);
    let after = counts(&root);
    assert_eq!((after.reads, after.small_reads, after.setup_reads), (before.reads, before.small_reads, before.setup_reads), "a Claude signal reads no project and builds no setup");
}
