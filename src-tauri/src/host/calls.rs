//! The calls of a window: the command name and the arguments exactly as the page gives them to
//! `invoke` (`commands.rs` of the app has the same list, without `pty_join`, `pty_leave`,
//! `pty_find` and `pty_shown`: only a host has terminals of other windows and sends output over a
//! link, and without `phone_terminal` and `merge_numbers`: only a host serves the phone page). The app gives the page the argument
//! names in camelCase: `new_text` is `newText`; the other names are one word.

use std::collections::HashMap;

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{Map, Value};

use dispatch_lib::core::claude::message;
use dispatch_lib::core::{actions, archive, builds, chats, context, decisioncount, flow, info, pictures, pipeline, plandescriptions, plangroups, pty, push, rules, rules_check, status, store, sudo, tickets, tokens, Core};

use crate::clients::{Clients, Spawn, PROJECT_TERMINAL};

/// The size of a terminal that the phone starts: the phone shows it in a box that scrolls sideways.
const PHONE_TERMINAL_SIZE: (u16, u16) = (120, 40);
/// The most terminal ids that one `pty_shown` names.
const SHOWN_LIMIT: usize = 1000;
/// One `phone_terminal` at a time starts a session.
static PHONE_START: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// The reply of a call.
pub enum Reply {
    Json(Value),
    /// The JSON text of the value, built once for a kept reply (ticket
    /// the-host-stays-under-2-percent-of-one): the frame takes it with no new JSON tree.
    Text(std::sync::Arc<str>),
    /// The bytes of `file_read`, sent as a binary frame.
    Bytes(Vec<u8>),
}

/// The commands of the page that stay with the window (docs/remote-client.md, "What stays with
/// the window").
const WINDOW_ONLY: [&str; 13] =
    ["state_load", "state_save", "screen_save", "screen_load", "menu_record_save", "meeting_save", "meeting_list", "meeting_read", "meeting_delete", "update_check", "update_install", "update_installer_open", "voice_speech"];

struct Args<'a>(&'a Map<String, Value>);

impl Args<'_> {
    fn req<T: DeserializeOwned>(&self, key: &str) -> Result<T, String> {
        let value = self.0.get(key).filter(|value| !value.is_null()).ok_or_else(|| format!("missing argument: {key}"))?;
        T::deserialize(value).map_err(|e| format!("argument {key}: {e}"))
    }

    fn opt<T: DeserializeOwned>(&self, key: &str) -> Result<Option<T>, String> {
        match self.0.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(value) => T::deserialize(value).map(Some).map_err(|e| format!("argument {key}: {e}")),
        }
    }
}

fn json(value: impl Serialize) -> Result<Reply, String> {
    serde_json::to_value(value).map(Reply::Json).map_err(|e| e.to_string())
}

/// Runs the call `command` of `window` on the core. `body` is the binary frame of the call.
pub fn run(
    core: &Core,
    clients: &Clients,
    window: &str,
    command: &str,
    args: &Map<String, Value>,
    body: Option<&[u8]>,
) -> Result<Reply, String> {
    let a = Args(args);
    match command {
        "pty_spawn" => {
            let id: String = a.req("id")?;
            let label: Option<String> = a.opt("label")?;
            if clients.spawn(window, &id)? == Spawn::Attached {
                // The terminal keeps the size of its last pane, and the pane of the page can have
                // another size now (a restart or a reconnect): the page compares and resizes.
                return json(clients.size_of(&id).map(|(cols, rows)| serde_json::json!({ "cols": cols, "rows": rows })));
            }
            let (cols, rows): (u16, u16) = (a.req("cols")?, a.req("rows")?);
            let started = pty::pty_spawn(
                core,
                id.clone(),
                a.req("shell")?,
                a.opt("cwd")?,
                cols,
                rows,
                a.opt("resume")?,
                a.opt("attach")?,
                a.opt("run")?,
                a.opt("model")?,
                a.opt("effort")?,
            );
            match &started {
                Ok(_) => {
                    clients.sized(&id, cols, rows);
                    if let Some(label) = &label {
                        clients.label(&id, label);
                    }
                }
                Err(_) => clients.spawn_failed(&id),
            }
            json(started?)
        }
        // A window shows the terminal of another window: a terminal of a project (ticket
        // why-are-there-two-chats). The reply is the size of the terminal.
        "pty_join" => {
            let (cols, rows) = clients.join(window, &a.req::<String>("id")?)?;
            json(serde_json::json!({ "cols": cols, "rows": rows }))
        }
        "pty_find" => json(clients.find(window, &a.req::<String>("label")?)),
        // The Terminal of a project on the phone (ticket i-need-a-terminal-access-on-mobile): the
        // running one, or with `start` a new Claude Code session with fixed arguments, the same
        // session that the Terminal switch of a window starts. The reply is `{ id, cols, rows, owner,
        // started }` or null: the owner answers the queries of the program, as the owner window does,
        // and `started` says that the output so far is new, not a replay.
        "phone_terminal" => {
            let cwd: String = a.req("cwd")?;
            let label = format!("{}{}", PROJECT_TERMINAL, cwd.trim_end_matches(['\\', '/']).to_lowercase());
            let shown = |(id, (cols, rows), owner): (String, (u16, u16), bool), started: bool| {
                json(serde_json::json!({ "id": id, "cols": cols, "rows": rows, "owner": owner, "started": started }))
            };
            if let Some(found) = clients.open_labeled(window, &label) {
                return shown(found, false);
            }
            if a.opt::<bool>("start")? != Some(true) {
                return json(());
            }
            // Two taps on Start, or two phones, start one session.
            let _one = PHONE_START.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(found) = clients.open_labeled(window, &label) {
                return shown(found, false);
            }
            let mut bytes = [0u8; 8];
            getrandom::fill(&mut bytes).map_err(|e| format!("no random bytes for the id: {e}"))?;
            let id = format!("phone-term-{}", bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>());
            let (cols, rows) = PHONE_TERMINAL_SIZE;
            clients.spawn(window, &id)?;
            let started = pty::pty_spawn(core, id.clone(), "powershell".into(), Some(cwd), cols, rows, None, None, Some("claude".into()), None, None);
            if let Err(error) = started {
                clients.spawn_failed(&id);
                return Err(error);
            }
            clients.sized(&id, cols, rows);
            clients.label(&id, &label);
            shown((id, (cols, rows), true), true)
        }
        "pty_leave" => {
            clients.leave(window, &a.req::<String>("id")?);
            json(())
        }
        // The terminals that show on the screen of the window (ticket
        // the-host-sends-live-output-only-for): the host sends live output only for them.
        "pty_shown" => {
            let ids: Vec<String> = a.req("ids")?;
            if ids.len() > SHOWN_LIMIT {
                return Err(format!("argument ids: more than {SHOWN_LIMIT} terminals"));
            }
            clients.shown(window, &ids);
            json(())
        }
        "pty_write" => {
            let id: String = a.req("id")?;
            clients.check_writer(window, &id)?;
            // Its output goes first to this window (ticket a-typed-key-does-not-wait-behind-old).
            clients.typed(window, &id);
            json(pty::pty_write(core, id, a.req("data")?)?)
        }
        // The mark of a typed sudo line: only a window that may type into the terminal sets it.
        "sudo_typed" => {
            let id: String = a.req("id")?;
            clients.check_writer(window, &id)?;
            json(sudo::sudo_typed(a.req("cwd")?, id)?)
        }
        "pty_resize" => {
            let id: String = a.req("id")?;
            clients.check_owner(window, &id)?;
            let (cols, rows): (u16, u16) = (a.req("cols")?, a.req("rows")?);
            let resized = pty::pty_resize(core, id.clone(), cols, rows)?;
            clients.sized(&id, cols, rows);
            json(resized)
        }
        "pty_kill" => {
            let id: String = a.req("id")?;
            clients.check_owner(window, &id)?;
            clients.killed(&id);
            json(pty::pty_kill(core, id))
        }
        "pane_info" => json(info::pane_info(core, a.req("id")?, a.opt("cwd")?)),
        "context_usage" => json(context::context_usage(a.req("cwd")?, a.req("session")?, a.opt("model")?)?),
        "pane_busy" => json(info::pane_busy(core, a.req("id")?)),
        "file_stat" => json(info::file_stat(a.opt("base")?, a.req("path")?)),
        "night_morning" => json(info::night_morning(a.req("root")?)),
        "file_read" => info::file_read(a.req("path")?).map(Reply::Bytes),
        "meeting_note" => json(store::meeting_note(core, a.req("name")?, a.req("text")?)?),
        "image_save" => json(info::image_save(core, body.ok_or("the request has no image bytes")?)?),
        "chat_list" => {
            // The pane of a chat that runs in a terminal of another window is not the caller's.
            // `foreignPane` names that terminal: the caller can join it (why-are-there-two-chats).
            let foreign = clients.foreign_terminals(window);
            let mut list = serde_json::to_value(chats::chat_list(core)).map_err(|e| e.to_string())?;
            for chat in list.as_array_mut().into_iter().flatten() {
                let pane = chat.get("pane").and_then(Value::as_str).filter(|pane| foreign.contains(*pane)).map(str::to_string);
                if let Some(pane) = pane {
                    chat["pane"] = Value::Null;
                    chat["foreignPane"] = Value::String(pane);
                }
            }
            Ok(Reply::Json(list))
        }
        "chat_view" => {
            json(chats::chat_view(core, a.req("pane")?, a.opt("shown")?, a.opt("from")?, a.opt("fallback")?)?)
        }
        "session_flow" => json(flow::session_flow(core, a.req("session")?, a.req::<HashMap<String, u64>>("from")?)?),
        "worker_list" => json(chats::worker_list(core)?),
        "worker_end" => json(chats::end_session(a.req("id")?)?),
        "worker_stop_command" => json(chats::stop_command(core, a.req("job")?, a.req("task")?)?),
        "worker_message" => json(message::send(core, a.req("job")?, a.req("text")?)?),
        "worker_message_state" => json(message::state(core, a.req("job")?, a.req("mark")?)?),
        "pipeline_plan" => json(pipeline::pipeline_plan_shared(a.req("cwd")?)?),
        "pipeline_apply" => json(pipeline::pipeline_apply(a.req("cwd")?, a.req("rules")?)?),
        "pipeline_commit" => json(pipeline::pipeline_commit(a.req("cwd")?)?),
        "task_commit_preview" => json(pipeline::task_commit_preview(a.req("cwd")?, a.req("id")?)?),
        "git_state" => json(info::git_state(a.req("cwd")?)?),
        "git_file_diff" => json(info::git_file_diff(a.req("cwd")?, a.req("path")?, a.req("untracked")?)?),
        "git_commit" => json(info::git_commit(a.req("cwd")?, a.req("hash")?)?),
        "git_commit_diff" => json(info::git_commit_diff(a.req("cwd")?, a.req("hash")?, a.req("path")?, a.opt("old")?)?),
        "task_commit_message" => json(pipeline::task_commit_message(a.req("cwd")?, a.req("id")?, a.req("files")?)?),
        "task_commit" => json(pipeline::task_commit(a.req("cwd")?, a.req("id")?, a.req("message")?, a.req("files")?)?),
        "set_project_options" => json(pipeline::set_project_options(a.req("cwd")?, a.req("options")?)?),
        "set_paused" => json(pipeline::set_paused(a.req("cwd")?, a.req("on")?)?),
        "set_measure_commands" => json(pipeline::set_measure_commands(a.req("cwd")?, a.req("text")?)?),
        "set_merge_gate" => json(pipeline::set_merge_gate(a.req("cwd")?, a.req("text")?)?),
        "set_plan_levels" => json(pipeline::set_plan_levels(a.req("cwd")?, a.req("levels")?)?),
        "set_work_setup" => json(pipeline::set_work_setup(a.req("cwd")?, a.req("text")?)?),
        "work_folder_size" => json(pipeline::work_folder_size(a.req("cwd")?)?),
        "set_checks" => json(pipeline::set_checks(a.req("cwd")?, a.req("text")?)?),
        "set_checks_all" => json(pipeline::set_checks_all(a.req("cwd")?, a.req("text")?)?),
        "find_checks" => json(pipeline::find_checks(a.req("cwd")?, a.req("text")?)?),
        // The kept list gives its text, built once (ticket the-host-stays-under-2-percent-of-one).
        "task_list" => pipeline::task_list_shared(a.req("cwd")?)?.text().map(Reply::Text),
        // The projects that the window shows: the host pushes their changes (ticket
        // the-host-tells-the-window-what-changed). `full`: each list again, after a connect.
        "task_watch" => {
            push::watch(window, a.req("cwds")?, a.opt("full")?.unwrap_or(false));
            json(())
        }
        "task_evidence" => json(pipeline::task_evidence(a.req("cwd")?, a.req("id")?)?),
        "task_opened" => json(pipeline::task_opened(a.req("cwd")?, a.req("id")?)?),
        "archive_old" => json(pipeline::archive_old(a.req("cwd")?)?),
        "archive_daily" => json(pipeline::archive_daily(a.req("cwd")?)?),
        "archive_months" => json(archive::months(a.req("cwd")?)?),
        "archive_tickets" => json(archive::month_list(a.req("cwd")?, a.req("month")?, a.req("search")?)?),
        "archive_task" => json(archive::task_view(a.req("cwd")?, a.req("name")?)?),
        "archive_back" => json(pipeline::archive_back(a.req("cwd")?, a.req("name")?)?),
        "ticket_add" => json(tickets::ticket_add_in(
            a.req("cwd")?,
            a.req("text")?,
            a.opt("kind")?,
            a.opt("level")?,
            a.opt("fields")?,
            a.opt("column")?,
        )?),
        "ticket_update" => json(tickets::ticket_update(
            a.req("cwd")?,
            a.req("id")?,
            a.opt("title")?,
            a.opt("kind")?,
            a.opt("task")?,
            a.opt("note")?,
            a.opt("level")?,
        )?),
        "ticket_move" => json(tickets::ticket_move(a.req("cwd")?, a.req("id")?, a.req("status")?, a.req("ids")?, a.opt("note")?)?),
        "ticket_claim" => json(tickets::ticket_claim(core, a.req("cwd")?, a.req("id")?, a.opt("release")?.unwrap_or(false))?),
        "ticket_move_all" => json(tickets::ticket_move_all(a.req("cwd")?, a.req("ids")?, a.req("status")?)?),
        "ticket_delete" => json(tickets::ticket_delete(a.req("cwd")?, a.req("id")?)?),
        "ticket_add_part" => json(tickets::ticket_add_part(
            a.req("cwd")?,
            a.req("parent")?,
            a.req("text")?,
            a.opt("title")?,
            a.opt("kind")?,
            a.opt("level")?,
            a.opt("fields")?,
        )?),
        "ticket_edit" => json(tickets::ticket_edit(
            a.req("cwd")?,
            a.req("id")?,
            a.opt("title")?,
            a.opt("summary")?,
            a.opt("kind")?,
            a.opt("level")?,
            a.opt("fields")?,
        )?),
        "ticket_parts" => json(tickets::ticket_parts(a.req("cwd")?, a.req("parent")?, a.req("ids")?)?),
        "ticket_night" => json(tickets::ticket_night(a.req("cwd")?, a.req("id")?, a.req("on")?)?),
        "task_approve" => json(pipeline::task_approve(a.req("cwd")?, a.req("id")?)?),
        "task_approve_queue" => {
            // A page from before this argument cannot say which plan it showed.
            let time = a.opt::<u64>("time")?.ok_or("this phone page is too old to approve a plan: update Dispatch and open the page again")?;
            json(pipeline::task_approve_queue(a.req("cwd")?, a.req("id")?, time, a.req("decisions")?, a.req("checks")?, a.opt("model")?, a.opt("effort")?)?)
        }
        "task_approve_cancel" => json(pipeline::task_approve_cancel(a.req("cwd")?, a.req("id")?)?),
        "task_approve_mark" => json(pipeline::task_approve_mark(a.req("cwd")?, a.req("id")?, a.req("time")?)?),
        "task_reply_cancel" => json(pipeline::task_reply_cancel(a.req("cwd")?, a.req("id")?)?),
        "report_pictures" => json(pictures::report_pictures_call(core, a.req("cwd")?, a.req("id")?)?),
        "report_files" => json(pipeline::report_files(a.req("path")?)),
        "task_pictures" => json(pictures::task_pictures_call(core, a.req("cwd")?, a.req("id")?)?),
        "find_picture" => json(pictures::find_picture_call(core, a.req("cwd")?, a.req("id")?, a.req("name")?)?),
        "picture_search" => json(pictures::picture_search_call(core, a.req("cwd")?, a.req("id")?, a.req("search")?, a.req("names")?, a.req("details")?, a.req("stop")?)?),
        "ticket_plan" => json(pipeline::ticket_plan(a.req("cwd")?, a.req("id")?, a.opt::<bool>("hand")?.unwrap_or(false))?),
        "task_work" => json(pipeline::task_work(a.req("cwd")?, a.req("id")?, a.req("model")?, a.req("effort")?)?),
        "task_run_choice" => json(pipeline::task_run_choice(a.req("cwd")?, a.req("id")?, a.req("run")?, a.req("model")?, a.req("effort")?)?),
        "ticket_adopt" => json(tickets::ticket_adopt(a.req("cwd")?, a.req("id")?)?),
        "plan_groups_load" => json(plangroups::plan_groups_load(a.req("cwd")?)?),
        "plan_groups_save" => json(plangroups::plan_groups_save(a.req("cwd")?, a.req("groups")?)?),
        "plan_groups_auto" => json(plangroups::plan_groups_auto(a.req("cwd")?)?),
        "plan_descriptions_load" => json(plandescriptions::plan_descriptions_load(a.req("cwd")?)?),
        "plan_describe" => json(plandescriptions::plan_describe(a.req("cwd")?)?),
        "plan_confirm" => json(tickets::plan_confirm(a.req("cwd")?, a.req("arrows")?, a.req("queue")?, a.req("added")?)?),
        "task_decide" => json(pipeline::task_decide(a.req("cwd")?, a.req("id")?, a.req("text")?)?),
        "task_checks" => json(pipeline::task_checks(a.req("cwd")?, a.req("id")?, a.req("names")?)?),
        "task_pick_checks" => json(pipeline::task_pick_checks(a.req("cwd")?, a.req("id")?)?),
        "task_pick_choice" => json(pipeline::task_pick_choice(a.req("cwd")?, a.req("id")?, a.req("names")?)?),
        "task_run_checks" => json(pipeline::task_run_checks(a.req("cwd")?, a.req("id")?)?),
        "full_check_run" => json(pipeline::full_check_run(a.req("cwd")?, a.req("offset")?)?),
        "task_take_done" => json(pipeline::task_take_done(a.req("cwd")?, a.req("id")?)?),
        "task_reject" => json(pipeline::task_reject(a.req("cwd")?, a.req("id")?, a.req("reason")?)?),
        "task_reply" => json(pipeline::task_reply(a.req("cwd")?, a.req("id")?, a.req("text")?)?),
        "task_stop" => json(pipeline::task_stop(a.req("cwd")?, a.req("id")?)?),
        "task_resume" => json(pipeline::task_resume(a.req("cwd")?, a.req("id")?)?),
        "task_replan" => json(pipeline::task_replan(a.req("cwd")?, a.req("id")?)?),
        "task_merge" => json(pipeline::task_merge(a.req("cwd")?, a.req("id")?)?),
        "task_auto_merge" => json(pipeline::task_auto_merge(a.req("cwd")?, a.req("id")?, a.opt("autonomous")?.unwrap_or(false))?),
        "task_merge_group" => json(pipeline::task_merge_group(a.req("cwd")?, a.req("ids")?, a.opt("autonomous")?.unwrap_or(false))?),
        "action_save" => json(actions::action_save(a.req("cwd")?, a.req("action")?)?),
        "action_delete" => json(actions::action_delete(a.req("cwd")?, a.req("id")?)?),
        "action_run" => json(actions::action_run(a.req("cwd")?, a.req("id")?)?),
        "action_step" => json(actions::action_step(a.req("cwd")?, a.req("run")?)?),
        "action_resume" => json(actions::action_resume(a.req("cwd")?, a.req("run")?, a.req("anyway")?)?),
        "action_schedule" => json(actions::action_schedule(a.req("cwd")?, a.req("id")?, a.req("at")?, a.req("days")?, a.req("on")?, a.req("offset")?)?),
        "action_schedule_run" => json(actions::action_schedule_run(a.req("cwd")?, a.req("offset")?)?),
        "project_root" => json(pipeline::project_root(a.req("cwd")?)?),
        "worker_flags" => json(pipeline::worker_flags(a.req("cwd")?)?),
        "set_worker_flags" => {
            json(pipeline::set_worker_flags(a.req("cwd")?, a.req("plan")?, a.req("work")?, a.req("agents")?)?)
        }
        "project_rules" => json(rules::project_rules(core, a.req("cwd")?)?),
        "set_rule" => json(rules::set_rule(
            core,
            a.req("cwd")?,
            a.req("file")?,
            a.req("group")?,
            a.req("text")?,
            a.req("state")?,
        )?),
        "update_rule" => json(rules::update_rule(
            core,
            a.req("cwd")?,
            a.req("file")?,
            a.req("group")?,
            a.req("text")?,
            a.req("newText")?,
        )?),
        "check_rules" => json(rules_check::check_rules(
            core,
            a.req("cwd")?,
            a.req("scope")?,
            a.req("limit")?,
            a.req("model")?,
            a.req("effort")?,
        )?),
        "status_info" => json(status::status_info(core)),
        "usage_info" => json(status::usage_info(core)),
        "decision_counts" => json(decisioncount::decision_counts(a.req("cwd")?)?),
        "token_report" => json(tokens::token_report(a.req("cwd")?, a.req("since")?)?),
        "usage_history" => json(tokens::usage_history(core)),
        "build_folders" => json(builds::build_folders(a.req("cwd")?)?),
        "build_clean" => json(builds::build_clean(a.req("cwd")?)?),
        "dir_list" => json(info::dir_list(core, a.opt("path")?)?),
        // The switches Night and "Fully autonomous" of each project and the board that all windows share (remote-shared-state).
        "shared_load" => json(store::shared_load(core)?),
        "shared_set" => json(store::shared_set(core, a.opt("nights")?, a.opt("autonomous")?, a.opt("board")?)?),
        // The merge numbers of one project, for the phone page.
        "merge_numbers" => json(store::merge_numbers(core, &a.req::<String>("cwd")?)?),
        // The open projects of each window: the phone page shows the union of the live windows.
        "workspaces_set" => json(store::workspaces_set(core, window, a.req("roots")?)?),
        "workspaces_get" => json(store::workspaces_get(core, &clients.live_windows())?),
        "driver_state" => json(serde_json::json!({ "driver": clients.driver_state(window, a.opt("active")?.unwrap_or(false)) })),
        other if WINDOW_ONLY.contains(&other) => Err("this command runs in the window, not on the host".into()),
        other => Err(format!("unknown command: {other}")),
    }
}
