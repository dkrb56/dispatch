//! The test of `FIELDS` (ticket one-list-names-the-fields-of-the-claude): the samples in `samples/`
//! hold exactly the fields of the list, and each reader of the module gives the expected values from
//! them. A sample is a file of Claude Code with only the fields that Dispatch reads.

use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use super::{chats, flow, message, session, FIELDS};

/// The session of the samples, the id of its agent, its start folder and the project folder name.
const SESSION: &str = "5f0c7a2e-1b3d-4c8e-9a6f-2d4b8e1c0a77";
const AGENT: &str = "a7c9e1f3";
const CWD: &str = "/work/sample";
const FOLDER: &str = "-work-sample";

/// The sample files: the file of `FIELDS`, the name of the sample and its text.
const SAMPLES: &[(&str, &str, &str)] = &[
    ("worker list", "agents.json", include_str!("samples/agents.json")),
    ("session file", "session.json", include_str!("samples/session.json")),
    ("job state", "job-state.json", include_str!("samples/job-state.json")),
    ("job timeline", "job-timeline.jsonl", include_str!("samples/job-timeline.jsonl")),
    ("agent meta", "agent.meta.json", include_str!("samples/agent.meta.json")),
    ("transcript", "transcript.jsonl", include_str!("samples/transcript.jsonl")),
];

/// The text of a sample without the `\r` that a checkout can add.
fn clean(text: &str) -> String {
    text.replace('\r', "")
}

/// The records of a sample: each line of a JSON Lines text, each element of a list, else the value.
fn records(name: &str, text: &str) -> Vec<Value> {
    let parse = |text: &str| serde_json::from_str::<Value>(text).unwrap_or_else(|error| panic!("{name} is no JSON: {error}"));
    let text = clean(text);
    if name.ends_with(".jsonl") {
        return text.lines().filter(|line| !line.trim().is_empty()).map(parse).collect();
    }
    match parse(&text) {
        Value::Array(list) => list,
        value => vec![value],
    }
}

/// Adds the field path of each value below `value` in the form of `FIELDS`. A list or an object
/// that is empty gives no path; a path that `wholes` names with its `*` stops the walk.
fn walk(value: &Value, path: &str, wholes: &[&str], out: &mut BTreeSet<String>) {
    let whole = format!("{path}*");
    if !path.is_empty() && wholes.contains(&whole.as_str()) {
        out.insert(whole);
        return;
    }
    match value {
        Value::Object(fields) => {
            for (key, value) in fields {
                let next = if path.is_empty() { key.clone() } else { format!("{path}.{key}") };
                walk(value, &next, wholes, out);
            }
        }
        Value::Array(list) => {
            for value in list {
                walk(value, &format!("{path}[]"), wholes, out);
            }
        }
        _ if !path.is_empty() => {
            out.insert(path.to_string());
        }
        _ => {}
    }
}

/// The field paths of the samples `samples` of the file `file`, with the whole marks of `list`.
fn paths_of(file: &str, samples: &[(&str, &str, String)], list: &[(&str, &str, &str)]) -> BTreeSet<String> {
    let wholes: Vec<&str> = list.iter().filter(|(kind, path, _)| *kind == file && path.ends_with('*')).map(|(_, path, _)| *path).collect();
    let mut paths = BTreeSet::new();
    for (_, name, text) in samples.iter().filter(|(kind, _, _)| *kind == file) {
        for record in records(name, text) {
            walk(&record, "", &wholes, &mut paths);
        }
    }
    paths
}

/// The paths of the file `file` against the entries of `list` of that file: an error that names
/// each path that the list lacks and each entry that the paths lack.
fn compare(file: &str, paths: &BTreeSet<String>, list: &[(&str, &str, &str)]) -> Result<(), String> {
    let listed: BTreeSet<&str> = list.iter().filter(|(kind, _, _)| *kind == file).map(|(_, path, _)| *path).collect();
    let unlisted: Vec<&String> = paths.iter().filter(|path| !listed.contains(path.as_str())).collect();
    let unused: Vec<&&str> = listed.iter().filter(|path| !paths.contains(**path)).collect();
    if unlisted.is_empty() && unused.is_empty() {
        return Ok(());
    }
    Err(format!("{file}: the samples have fields that FIELDS lacks: {unlisted:?}; FIELDS has fields that no sample has: {unused:?}"))
}

/// The samples as owned texts, for a test that changes one of them.
fn samples() -> Vec<(&'static str, &'static str, String)> {
    SAMPLES.iter().map(|(kind, name, text)| (*kind, *name, clean(text))).collect()
}

/// The text of the sample `name`.
fn sample(name: &str) -> String {
    SAMPLES.iter().find(|(_, known, _)| *known == name).map(|(_, _, text)| clean(text)).unwrap_or_else(|| panic!("no sample {name}"))
}

/// A time of the sample transcript.
fn at(clock: &str) -> String {
    format!("2026-12-13T10:{clock}.000Z")
}

/// Writes a file and its folders.
fn put(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

/// The list and the samples agree in both directions, and each reader gives the expected values.
#[test]
fn each_reader_reads_only_the_listed_fields() {
    // The compare finds a field of a sample that the list lacks.
    let mut extra = samples();
    let transcript = extra.iter_mut().find(|(_, name, _)| *name == "transcript.jsonl").unwrap();
    transcript.2 = transcript.2.replacen('{', "{\"extraField\":1,", 1);
    let error = compare("transcript", &paths_of("transcript", &extra, FIELDS), FIELDS).expect_err("a sample with an added field passes");
    assert!(error.contains("extraField"), "the error does not name the added field: {error}");
    // The compare finds a field that the list lacks after a field leaves it.
    let less: Vec<(&str, &str, &str)> = FIELDS.iter().copied().filter(|(kind, path, _)| !(*kind == "transcript" && *path == "timestamp")).collect();
    let error = compare("transcript", &paths_of("transcript", &samples(), &less), &less).expect_err("a list less one field passes");
    assert!(error.contains("\"timestamp\""), "the error does not name the removed field: {error}");
    // The compare finds a field of the list that no sample has.
    let mut short = samples();
    let session_file = short.iter_mut().find(|(_, name, _)| *name == "session.json").unwrap();
    session_file.2 = session_file.2.replace(",\"bridgeSessionId\":\"session_01remote\"", "");
    let error = compare("session file", &paths_of("session file", &short, FIELDS), FIELDS).expect_err("a sample less one field passes");
    assert!(error.contains("bridgeSessionId"), "the error does not name the field that the sample lacks: {error}");

    // Each entry of the list names a file of the samples and says what it is for.
    for (kind, path, use_) in FIELDS {
        assert!(SAMPLES.iter().any(|(file, _, _)| file == kind), "FIELDS names an unknown file: {kind} {path}");
        assert!(!path.is_empty() && !use_.is_empty(), "an empty entry in FIELDS: {kind} {path:?}");
    }
    // The list and the samples agree for each file.
    let all = samples();
    let errors: Vec<String> = SAMPLES.iter().map(|(kind, _, _)| *kind).filter_map(|kind| compare(kind, &paths_of(kind, &all, FIELDS), FIELDS).err()).collect();
    assert!(errors.is_empty(), "the list and the samples differ:\n{}", errors.join("\n"));

    // A scratch `.claude` folder from the samples. The readers keep caches by path: a new folder per run.
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let claude = std::env::temp_dir().join(format!("dispatch-fields-{nanos}"));
    let projects = claude.join("projects");
    let project = projects.join(FOLDER);
    let main = project.join(format!("{SESSION}.jsonl"));
    let transcript = sample("transcript.jsonl");
    put(&main, &transcript);
    // The agent file holds the agent line of the sample transcript, as Claude Code writes it in both files.
    let agent_lines: String = transcript.lines().filter(|line| line.contains("\"isSidechain\":true")).map(|line| format!("{line}\n")).collect();
    let agent_file = project.join(SESSION).join("subagents").join(format!("agent-{AGENT}.jsonl"));
    put(&agent_file, &agent_lines);
    put(&agent_file.with_extension("meta.json"), &sample("agent.meta.json"));
    put(&claude.join("sessions").join("4242.json"), &sample("session.json"));
    let job = claude.join("jobs").join("a1b2c3d4");
    put(&job.join("state.json"), &sample("job-state.json"));
    put(&job.join("timeline.jsonl"), &sample("job-timeline.jsonl"));
    let len = |path: &PathBuf| fs::metadata(path).unwrap().len();

    // The worker list: the workers, and the run of a ticket.
    let agents = sample("agents.json");
    let entries: Vec<Value> = serde_json::from_str(&agents).unwrap();
    let workers = chats::workers_of(entries, None, &mut Default::default(), &mut Default::default(), SystemTime::now());
    let worker = |id: &str, name: &str, started: u64, state: &str, status: &str, pid: Option<u32>| {
        json!({
            "id": id, "name": name, "cwd": CWD, "sessionId": SESSION, "startedAt": started, "endedAt": null,
            "state": state, "status": status, "waitingFor": null, "prompt": null, "pid": pid, "held": true,
            "agents": 0, "agentsActive": 0, "result": null, "finished": null, "reason": null, "reportState": null,
            "error": null, "errorKind": null, "reapedAt": null, "superseded": false, "idle": false, "stuck": null, "quiet": null, "waits": null,
        })
    };
    assert_eq!(
        serde_json::to_value(&workers).unwrap(),
        json!([worker("a1b2c3d4", "Chart work", 1765620000000, "done", "idle", None), worker("e5f6a7b8", "t-1 [work]", 1765620600000, "working", "busy", Some(5150))]),
        "the workers of the worker list"
    );
    assert_eq!(crate::core::pipeline::worker_runs_in(&agents, Path::new(CWD), "t-1", Some(&claude)), Some(true));
    assert_eq!(crate::core::pipeline::running_worker_in(&agents, Path::new(CWD), |_| false, Some(&claude)), Some(Some("the work run of t-1".to_string())));

    // The session file.
    let sessions = session::running_sessions(&claude);
    assert_eq!(sessions.len(), 1, "the session files");
    let file = &sessions[0].0;
    assert_eq!((file.pid, file.session_id.as_str()), (4242, SESSION));
    assert_eq!((file.kind.as_deref(), file.name.as_deref(), file.status.as_deref()), (Some("interactive"), Some("Chat"), Some("idle")));
    assert_eq!(file.bridge_session_id.as_deref(), Some("session_01remote"));
    assert_eq!(session::session_status(&claude, 4242).as_deref(), Some("idle"));
    assert_eq!(session::session_status(&claude, 1), None);

    // The job state and the timeline.
    let state = fs::read_to_string(job.join("state.json")).unwrap();
    assert_eq!(chats::job_finished(&state, Some(Default::default())), Some(false));
    assert_eq!(chats::job_needs(&state).as_deref(), Some("login required - run /login"));
    assert_eq!(chats::job_reaped(&state).as_deref(), Some("2026-12-13T10:05:00.000Z"));
    let fan = chats::job_fan(&state);
    assert_eq!(fan.len(), 1, "the open background commands");
    assert_eq!((fan[0].id.as_str(), fan[0].label.as_str(), fan[0].started_at), ("bsleep14", "sleep 2400", 1797156030000));
    let ended = chats::job_ended(&state);
    assert_eq!(ended.len(), 1, "the ended background commands");
    assert_eq!((ended[0].task.id.as_str(), ended[0].task.started_at, ended[0].done_at, ended[0].failed), ("bdone15", 1797156000000, 1797156020000, true));
    let timeline = fs::read_to_string(job.join("timeline.jsonl")).unwrap();
    assert_eq!(chats::timeline_end(&timeline), Some((at("03:00"), Some("blocked".to_string()))));

    // The flow of the session and of its agent, with the agent meta file.
    let tool = |clock: &str, id: &str, name: &str, detail: Option<&str>| {
        let mut event = json!({"kind": "tool", "time": at(clock), "id": id, "name": name});
        if let Some(detail) = detail {
            event["detail"] = json!(detail);
        }
        event
    };
    // A file change also gives the file and the lines that it adds and removes.
    let change = |id: &str, name: &str, file: &str, added: usize, removed: Option<usize>| {
        let mut event = tool("00:20", id, name, Some(file));
        event["file"] = json!(file);
        event["added"] = json!(added);
        if let Some(removed) = removed {
            event["removed"] = json!(removed);
        }
        event
    };
    let edit = change("toolu_2", "Edit", "notes.md", 2, Some(1));
    let multi = change("toolu_3", "MultiEdit", "plan.md", 1, Some(2));
    let write = change("toolu_4", "Write", "chart.png", 3, None);
    let main_events = json!([
        {"kind": "text", "time": at("00:05"), "text": "Step 1: Read the data."},
        tool("00:05", "toolu_1", "Bash", Some("cargo test")),
        {"kind": "tokens", "time": at("00:05"), "id": "msg_1", "context": 3210, "output": 40, "model": "claude-opus-5-5"},
        {"kind": "result", "time": at("00:09"), "id": "toolu_1", "error": true},
        {"kind": "text", "time": at("00:20"), "text": "Step 2: Draw the chart."},
        edit,
        multi,
        write,
        {"kind": "tokens", "time": at("00:20"), "id": "msg_2", "context": 3520, "output": 60, "model": "claude-opus-5-5"},
        tool("00:30", "toolu_5", "NotebookEdit", Some("analysis.ipynb")),
        tool("00:30", "toolu_6", "Read", Some("photo.jpg")),
        tool("00:30", "toolu_7", "SendUserFile", None),
        tool("00:30", "toolu_8", "Grep", Some("TODO")),
        tool("00:30", "toolu_9", "Skill", Some("review")),
        tool("00:30", "toolu_10", "WebFetch", Some("https://example.com/docs")),
        tool("00:30", "toolu_11", "WebSearch", Some("chart colors")),
        tool("00:30", "toolu_12", "Agent", Some("Check the docs")),
        tool("00:30", "toolu_14", "Bash", Some("sleep 2400")),
        tool("00:30", "toolu_13", "AskUserQuestion", None),
        {"kind": "result", "time": at("00:35"), "id": "toolu_14"},
        {"kind": "result", "time": at("00:40"), "id": "toolu_13"},
        {"kind": "text", "time": at("03:00"), "text": "Usage limit reached, resets at 3pm"},
    ]);
    let agent_events = json!([
        tool("02:10", "toolu_20", "Bash", Some("cargo test")),
        {"kind": "tokens", "time": at("02:10"), "id": "msg_3", "context": 105, "output": 7, "model": "claude-haiku-5-5"},
    ]);
    let flows = flow::flow_of(&projects, SESSION, &HashMap::new()).unwrap();
    assert_eq!(
        serde_json::to_value(&flows).unwrap(),
        json!([
            {"key": "main", "description": null, "toolUseId": null, "finished": false, "next": len(&main), "restart": true, "events": main_events},
            {"key": AGENT, "description": "Check the docs", "toolUseId": "toolu_12", "finished": true, "next": len(&agent_file), "restart": true, "events": agent_events},
        ]),
        "the flow of the session"
    );

    // The side panel.
    let mut panel = session::Transcript::default();
    panel.update(&claude, SESSION);
    let in_cwd = |name: &str| Path::new(CWD).join(name).to_string_lossy().into_owned();
    assert_eq!(panel.outputs, ["notes.md", "plan.md", "chart.png", "photo.jpg", "summary.txt"].map(in_cwd));
    assert_eq!((panel.context_tokens, panel.model.as_deref(), panel.compactions), (Some(3520), Some("claude-opus-5-5"), 1));
    assert_eq!(
        serde_json::to_value(panel.connectors()).unwrap(),
        json!([
            {"name": "Team Drive", "state": "connected"},
            {"name": "docs", "state": "connected"},
            {"name": "slow-server", "state": "pending"},
            {"name": "broken-server", "state": "failed"},
        ])
    );

    // The task list: tokens, runs, evidence, steps and waits.
    let opus = flow::ModelUsage { model: "claude-opus-5-5".into(), input: 30, cache_write: 500, cache_read: 6200, output: 100 };
    let haiku = flow::ModelUsage { model: "claude-haiku-5-5".into(), input: 5, cache_write: 0, cache_read: 100, output: 7 };
    assert_eq!(flow::token_usage(&projects, &[SESSION.to_string()]), vec![haiku.clone(), opus.clone()]);
    let runs = [("work".to_string(), SESSION.to_string())];
    assert_eq!(
        flow::run_token_usage(&projects, &runs),
        vec![flow::RunUsage { run: "work".into(), session: SESSION.into(), models: vec![haiku, opus], steps: 2, repeats: 0, context: 3520, peak: 3520, ended: Some(at("00:20")), started: Some(at("00:00")), waited: 80_000 }]
    );
    let evidence = |id: &str, clock: &str, exit: &str, tail: &[&str]| flow::Evidence {
        id: id.into(),
        time: Some(at(clock)),
        stage: "WORK".into(),
        command: "cargo test".into(),
        exit: exit.into(),
        output_tail: tail.iter().map(|line| line.to_string()).collect(),
    };
    assert_eq!(flow::evidence_of(&projects, &runs), vec![
            evidence("toolu_1", "00:05", "1", &["Exit code 1", "failed: one test"]),
            flow::Evidence { command: "sleep 2400".into(), ..evidence("toolu_14", "00:30", "0", &["Command running in background with ID: bsleep14. Output is being written to: /tmp/claude/tasks/bsleep14.output."]) },
            evidence("toolu_20", "02:10", "unknown", &[]),
        ]);
    let step = |number: u32, text: &str, clock: &str| flow::StepMark { number, text: text.into(), time: at(clock) };
    assert_eq!(flow::step_marks(&projects, &runs), vec![step(1, "Read the data.", "00:05"), step(2, "Draw the chart.", "00:20")]);
    assert_eq!(flow::work_waits(&projects, &runs), vec![(at("00:40"), at("01:00")), (at("01:00"), at("02:00"))]);

    // The chat list, the chat view and the error of a run.
    assert_eq!(chats::read_summary(&main, len(&main)), Some(("Chart work".to_string(), Some(CWD.to_string()))));
    let (items, next, again) = chats::read_chat(&main, None).unwrap();
    assert_eq!((next, again), (len(&main), true));
    let item = |kind: &str, text: &str| json!({"kind": kind, "text": text});
    assert_eq!(
        serde_json::to_value(&items).unwrap(),
        json!([
            item("user", "Make the chart."),
            item("assistant", "Step 1: Read the data."),
            item("tool", "Bash: cargo test"),
            {"kind": "answer", "text": "", "id": "toolu_1"},
            item("assistant", "Step 2: Draw the chart."),
            item("tool", "Edit: notes.md"),
            item("tool", "MultiEdit: plan.md"),
            item("tool", "Write: chart.png"),
            item("tool", "NotebookEdit"),
            item("tool", "Read: photo.jpg"),
            item("tool", "SendUserFile"),
            item("tool", "Grep: TODO"),
            item("tool", "Skill: review"),
            item("tool", "WebFetch: https://example.com/docs"),
            item("tool", "WebSearch: chart colors"),
            item("tool", "Agent: Check the docs"),
            item("tool", "Bash: sleep 2400"),
            {"kind": "question", "text": "", "id": "toolu_13", "questions": [{"question": "Which color?", "options": [{"label": "Blue"}, {"label": "Red"}]}]},
            {"kind": "answer", "text": "Blue", "id": "toolu_13"},
            item("note", "Claude Code made a summary of the earlier messages."),
            item("user", "[image]"),
            item("assistant", "Usage limit reached, resets at 3pm"),
        ]),
        "the items of the chat view"
    );
    assert_eq!(chats::background_output(&transcript, "bsleep14"), Some(chats::BackgroundCommand {
        description: Some("Wait for the build".to_string()),
        command: "sleep 2400".to_string(),
        output: Some("/tmp/claude/tasks/bsleep14.output".to_string()),
        key: "sleep 2400".to_string(),
    }));
    assert_eq!(chats::worker_error(&[project.clone()], SESSION), Some(("Usage limit reached, resets at 3pm".to_string(), Some("rate_limit".to_string()))));

    // Words of the user for the running session.
    assert_eq!(
        serde_json::to_value(message::state_in(&transcript, "abcdefghkm")).unwrap(),
        json!({"state": "taken", "takenAt": at("02:30")}),
    );
    assert_eq!(message::state_in(&transcript, "kmkmkmkmkm"), None);

    fs::remove_dir_all(&claude).unwrap();
}
