//! The app: one window around the core. It builds the core with the folders of this computer and
//! the version of the app, hands the calls of the page to it (`commands`), and sends the events
//! of the core to the window.

pub mod core;
mod commands;

use std::path::Path;
use std::sync::{Arc, Mutex};

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use crate::core::{err, Core, EventSink};

/// Sends the events of the core to the window.
struct WindowSink(AppHandle);

impl EventSink for WindowSink {
    fn emit(&self, event: &str, payload: Value) {
        let _ = self.0.emit(event, payload);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    for name in core::pty::session_variables() {
        // SAFETY: no other thread runs at this time.
        unsafe { std::env::remove_var(name) };
    }
    #[cfg(not(windows))]
    core::pty::take_login_path();
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .invoke_handler(tauri::generate_handler![
            commands::pty_spawn,
            commands::pty_write,
            commands::pty_resize,
            commands::pty_kill,
            commands::state_load,
            commands::state_save,
            commands::screen_save,
            commands::screen_load,
            commands::menu_record_save,
            commands::meeting_note,
            commands::meeting_save,
            commands::meeting_list,
            commands::meeting_read,
            commands::meeting_delete,
            commands::shared_load,
            commands::shared_set,
            commands::pane_info,
            commands::context_usage,
            commands::pane_busy,
            commands::file_stat,
            commands::night_morning,
            commands::dir_list,
            commands::file_read,
            commands::image_save,
            commands::chat_list,
            commands::chat_view,
            commands::session_flow,
            commands::worker_list,
            commands::worker_end,
            commands::worker_stop_command,
            commands::worker_message,
            commands::worker_message_state,
            commands::pipeline_plan,
            commands::pipeline_apply,
            commands::pipeline_commit,
            commands::task_commit_preview,
            commands::git_state,
            commands::git_file_diff,
            commands::git_commit,
            commands::git_commit_diff,
            commands::task_commit_message,
            commands::task_commit,
            commands::set_project_options,
            commands::set_paused,
            commands::set_measure_commands,
            commands::set_merge_gate,
            commands::set_plan_levels,
            commands::set_work_setup,
            commands::work_folder_size,
            commands::set_checks,
            commands::set_checks_all,
            commands::find_checks,
            commands::task_list,
            commands::task_watch,
            commands::task_evidence,
            commands::task_opened,
            commands::archive_old,
            commands::archive_daily,
            commands::archive_months,
            commands::archive_tickets,
            commands::archive_task,
            commands::archive_back,
            commands::ticket_add,
            commands::ticket_update,
            commands::ticket_move,
            commands::ticket_claim,
            commands::ticket_move_all,
            commands::ticket_delete,
            commands::ticket_add_part,
            commands::ticket_edit,
            commands::ticket_parts,
            commands::ticket_night,
            commands::task_approve,
            commands::task_approve_cancel,
            commands::task_approve_mark,
            commands::task_reply_cancel,
            commands::sudo_typed,
            commands::report_pictures,
            commands::report_files,
            commands::task_pictures,
            commands::find_picture,
            commands::picture_search,
            commands::ticket_plan,
            commands::task_work,
            commands::task_run_choice,
            commands::ticket_adopt,
            commands::plan_groups_load,
            commands::plan_groups_save,
            commands::plan_groups_auto,
            commands::plan_descriptions_load,
            commands::plan_describe,
            commands::plan_confirm,
            commands::task_decide,
            commands::task_checks,
            commands::task_pick_checks,
            commands::task_pick_choice,
            commands::task_run_checks,
            commands::full_check_run,
            commands::task_take_done,
            commands::task_reject,
            commands::task_reply,
            commands::task_stop,
            commands::task_resume,
            commands::task_replan,
            commands::task_merge,
            commands::task_auto_merge,
            commands::task_merge_group,
            commands::action_save,
            commands::action_delete,
            commands::action_run,
            commands::action_step,
            commands::action_resume,
            commands::action_schedule,
            commands::action_schedule_run,
            commands::project_root,
            commands::worker_flags,
            commands::set_worker_flags,
            commands::project_rules,
            commands::set_rule,
            commands::update_rule,
            commands::check_rules,
            commands::status_info,
            commands::usage_info,
            commands::token_report,
            commands::decision_counts,
            commands::usage_history,
            commands::build_folders,
            commands::build_clean,
            commands::update_check,
            commands::voice_speech,
            commands::update_install,
            commands::update_installer_open,
            commands::host_run_status,
            commands::host_run_start,
            commands::host_run_stop,
            commands::host_run_new_key,
            commands::host_run_new_phone_key,
            commands::host_run_set_phone_pin,
            commands::host_run_unlock_phone,
            commands::host_run_autostart,
            commands::app_restart
        ])
        .setup(|app| {
            let sink: Arc<dyn EventSink> = Arc::new(WindowSink(app.handle().clone()));
            let core = Core::new(
                app.path().app_data_dir().map_err(err),
                app.path().home_dir().map_err(err),
                app.package_info().version.to_string(),
                sink.clone(),
            );
            // The push of the changed task lists to the window (ticket the-host-tells-the-window-what-changed).
            core::push::start(sink);
            app.manage(core);
            if let Ok(dir) = app.state::<Core>().app_data_dir() {
                open_app_log(&dir, &app.package_info().version.to_string());
            }
            // A host that the update stopped starts again with the new version.
            if let Err(error) = core::hostrun::resume_after_update(&app.state::<Core>()) {
                eprintln!("the host did not start again after the update: {error}");
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| match event {
            tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::CloseRequested { .. }, .. } => {
                set_end_cause("the user: window closed", false);
            }
            tauri::RunEvent::ExitRequested { code, .. } => match code {
                Some(tauri::RESTART_EXIT_CODE) => set_end_cause("a restart", true),
                Some(code) => set_end_cause(&format!("exit code {code}"), true),
                None => set_end_cause("the last window closed", false),
            },
            tauri::RunEvent::Exit => {
                // The end line comes first: the terminals can take up to `CLOSE_WAIT` to end, and a
                // kill in that time must not lose it.
                if let Ok(dir) = app.state::<Core>().app_data_dir() {
                    let cause = END_CAUSE.lock().ok().and_then(|cause| cause.clone()).unwrap_or_else(|| "the app".into());
                    let _ = core::endlog::append(&dir, core::endlog::APP_LOG, &core::endlog::end_line(core::endlog::now(), &cause));
                }
                core::pty::close_terminals(&app.state::<Core>());
            }
            _ => {}
        });
}

/// The cause of the end of the window, from the close events before `RunEvent::Exit`.
static END_CAUSE: Mutex<Option<String>> = Mutex::new(None);

/// Keeps `cause` for the end line. A weak cause does not replace a cause that is already known.
fn set_end_cause(cause: &str, strong: bool) {
    if let Ok(mut known) = END_CAUSE.lock() {
        if strong || known.is_none() {
            *known = Some(cause.to_string());
        }
    }
}

/// Opens `app.log` of the data folder for this start (the verdict of the run before, then the start
/// line with the version and the process id), writes `app.alive` each minute and writes a panic
/// line into `app.log`.
fn open_app_log(dir: &Path, version: &str) {
    let window_runs = |pid: u32| {
        core::hostrun::processes()
            .get(&pid)
            .is_some_and(|(_, name)| matches!(name.to_ascii_lowercase().as_str(), "dispatch.exe" | "dispatch"))
    };
    let start = core::endlog::window_start(version, std::process::id());
    if let Err(error) = core::endlog::open(dir, core::endlog::APP_LOG, core::endlog::APP_ALIVE, &start, Some(version), &window_runs) {
        eprintln!("no app log: {error}");
    }
    core::endlog::start_alive(dir.to_path_buf(), core::endlog::APP_ALIVE);
    core::endlog::set_panic_hook(Some(dir.join(core::endlog::APP_LOG)));
}
