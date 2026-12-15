//! The watch of macOS with few open files: the process can open 256 files and cannot raise that
//! limit. FSEvents opens each folder above a watched folder; when the files ran out, notify 9
//! crashed the process. Now a project that needs too many is not watched and says so.
//!
//! The limit is of the whole process and cannot go up again, so this test has a file of its own.
#![cfg(target_os = "macos")]

use std::fs;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use dispatch_lib::core::pipeline::task_list_shared;
use serde_json::Value;

fn list(root: &Path) -> Value {
    let reply = task_list_shared(root.to_string_lossy().into_owned()).expect("the task list");
    serde_json::to_value(&*reply).unwrap()
}

#[test]
fn too_few_open_files_give_a_reason_and_no_crash() {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let base = fs::canonicalize(std::env::temp_dir()).unwrap().join(format!("dispatch-watch-limit-{}-{nanos}", std::process::id()));
    let home = base.join("home");
    fs::create_dir_all(home.join(".claude").join("projects")).unwrap();
    // SAFETY: the only test of this process, before the first call into the library.
    unsafe { std::env::set_var("HOME", &home) };
    let limit = libc::rlimit { rlim_cur: 256, rlim_max: 256 };
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) }, 0);
    let fd_0 = || unsafe { libc::fcntl(0, libc::F_GETFD) } != -1;
    let fd_0_before = fd_0();

    let roots: Vec<_> = (0..12).map(|n| base.join(format!("project-{n}"))).collect();
    for root in &roots {
        let tasks = root.join(".dispatch");
        fs::create_dir_all(tasks.join("plans")).unwrap();
        fs::create_dir_all(tasks.join("briefs")).unwrap();
        fs::write(tasks.join("t-1.state"), "planning\n").unwrap();
    }
    let replies: Vec<Value> = roots.iter().map(|root| list(root)).collect();
    assert!(replies[0]["notWatched"].is_null(), "the first project is watched: {}", replies[0]["notWatched"]);
    let reason = replies[11]["notWatched"].as_str().expect("the last project says that it is not watched");
    assert!(reason.contains("macOS lets Dispatch open 256 files at a time"), "{reason}");
    assert_eq!(fd_0(), fd_0_before, "the watch closed fd 0");

    // A project that is not watched still shows its tasks, and a watched one still gets its signals.
    for root in [&roots[11], &roots[0]] {
        fs::write(root.join(".dispatch").join("t-1.state"), "working\n").unwrap();
        let start = Instant::now();
        while !list(root)["tasks"].as_array().unwrap().iter().any(|task| task["name"] == "t-1" && task["state"] == "working") {
            assert!(start.elapsed() < Duration::from_secs(2), "the change of {} did not show", root.display());
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    let _ = fs::remove_dir_all(&base);
}
