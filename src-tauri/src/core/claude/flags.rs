//! The flags of Claude Code in the plan and work option files (`plan-flags.txt`, `work-flags.txt`)
//! and in the start lines of a terminal. Each flag of this file stands in `FLAGS` of the module.

/// The model of a session.
pub(crate) const MODEL: &str = "--model";
/// The effort of a session.
pub(crate) const EFFORT: &str = "--effort";
/// The permission mode of a plan run and a work run.
pub(crate) const PERMISSION_MODE: &str = "--permission-mode";
/// The tools of a plan run and a work run.
pub(crate) const TOOLS: &str = "--tools";
/// The allowed tool rules of a plan run.
pub(crate) const ALLOWED_TOOLS: &str = "--allowedTools";
/// The refused tools of a plan run and a work run.
pub(crate) const DISALLOWED_TOOLS: &str = "--disallowedTools";
/// The context size at which a work run compacts.
pub(crate) const AUTOCOMPACT: &str = "--autocompact";
/// The settings file of the workers.
pub(crate) const SETTINGS: &str = "--settings";

/// The effort levels that Claude Code accepts.
const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// The `--model` and `--effort` options of Claude Code for a model and an effort.
/// An empty value or no value gives no option: Claude Code then uses the settings of the user.
pub(crate) fn session_flags(model: Option<&str>, effort: Option<&str>) -> Result<String, String> {
    let mut flags = String::new();
    if let Some(model) = model.filter(|model| !model.is_empty()) {
        if !model.chars().all(|c| c.is_ascii_alphanumeric() || "-._[]".contains(c)) {
            return Err(format!("invalid model: {model}"));
        }
        flags.push_str(&format!(" {MODEL} {model}"));
    }
    if let Some(effort) = effort.filter(|effort| !effort.is_empty()) {
        if !EFFORTS.contains(&effort) {
            return Err(format!("invalid effort: {effort}"));
        }
        flags.push_str(&format!(" {EFFORT} {effort}"));
    }
    Ok(flags)
}
