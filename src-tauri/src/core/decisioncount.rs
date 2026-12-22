//! How the user answered the decisions of the plans (ticket count-how-often-the-user-changes-a):
//! per plan and per project, the answers that are the recommended option, another option or own
//! words. The record is the section `## User decisions` of each plan, live and archived, so no new
//! file exists and old plans count. The command runs only when the Overview asks; the 5 s task poll
//! does not call it.

use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;

use serde::Serialize;

use crate::core::archive::archive_dir;
use crate::core::pipeline::{decision_name, files_with, parse_decisions, Decision, Project, OWN_WORDS_MARK};

/// The counts of one plan.
#[derive(Serialize, Debug, PartialEq, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PlanCount {
    pub ticket: String,
    pub decisions: u32,
    pub recommended: u32,
    pub other: u32,
    pub own: u32,
    pub unclear: u32,
}

/// The reply of `decision_counts`: the totals of a project and the counts of each plan.
#[derive(Serialize, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct DecisionCounts {
    pub plans: u32,
    pub answered_plans: u32,
    pub decisions: u32,
    pub recommended: u32,
    pub other: u32,
    pub own: u32,
    pub unclear: u32,
    pub per_plan: Vec<PlanCount>,
}

/// The kind of an answer to the decision: `default` and `hold` count as recommended (user decision 1).
fn kind_of(decision: &Decision, answer: &str) -> Option<&'static str> {
    let own = answer.ends_with(OWN_WORDS_MARK);
    if own {
        return Some("own");
    }
    let answer = answer.trim().trim_end_matches('.');
    // The line is `N. <name>: <answer>`; a plan edited later may differ, so the line may end with the choice.
    let option = decision.options.iter().find(|option| {
        // A reason on the next line of the plan stays in the parsed choice, without a dot before it.
        let cut = [" Recommended:", " Not recommended:"].iter().filter_map(|mark| option.choice.find(mark)).min().unwrap_or(option.choice.len());
        let choice = option.choice[..cut].trim().trim_end_matches('.');
        !choice.is_empty() && (answer == choice || answer.ends_with(&format!(": {choice}")))
    })?;
    // The plan run moves a choice that had no steps to the first place, with `Steps: ready` (ticket
    // a-worker-asks-all-its-open-questions-at): it was another option when the user chose it.
    Some(if option.kind == "other" || option.steps { "other" } else { "recommended" })
}

/// Counts the answer lines of the section User decisions of one plan.
fn count_plan(ticket: &str, text: &str) -> PlanCount {
    let decisions = parse_decisions(text);
    let mut count = PlanCount { ticket: ticket.to_string(), ..PlanCount::default() };
    let mut in_section = false;
    for line in text.lines() {
        let line = line.trim();
        if let Some(heading) = line.strip_prefix("## ") {
            in_section = heading.trim().eq_ignore_ascii_case("User decisions");
            continue;
        }
        if !in_section {
            continue;
        }
        let Some((number, rest)) = line.split_once(". ") else { continue };
        let Ok(number) = number.parse::<u32>() else { continue };
        count.decisions += 1;
        let Some(decision) = decisions.iter().find(|decision| decision.number == number) else {
            count.unclear += 1;
            continue;
        };
        let prefix = format!("{}: ", decision_name(&decision.title));
        let answer = rest.strip_prefix(&prefix).unwrap_or(rest);
        match kind_of(decision, answer) {
            Some("own") => count.own += 1,
            Some("other") => count.other += 1,
            Some(_) => count.recommended += 1,
            None => count.unclear += 1,
        }
    }
    count
}

/// The plan files of a project: the live ones, then the archived ones; a ticket counts once.
fn plan_files(project: &Project) -> Vec<(String, PathBuf)> {
    let mut found: Vec<(String, PathBuf)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut add = |dir: PathBuf| {
        let mut files = files_with(&dir, "md");
        files.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, path, _) in files {
            if seen.insert(name.clone()) {
                found.push((name, path));
            }
        }
    };
    add(project.plans());
    for kind in ["tasks", "local"] {
        let Ok(folders) = fs::read_dir(archive_dir(project).join(kind)) else { continue };
        let mut folders: Vec<PathBuf> = folders.flatten().map(|entry| entry.path()).collect();
        folders.sort();
        for folder in folders {
            add(folder.join("plans"));
        }
    }
    found
}

fn counts_in(project: &Project) -> DecisionCounts {
    let mut totals = DecisionCounts::default();
    for (ticket, path) in plan_files(project) {
        let Ok(text) = fs::read_to_string(&path) else { continue };
        let plan = count_plan(&ticket, &text);
        totals.plans += 1;
        if plan.decisions > 0 {
            totals.answered_plans += 1;
        }
        totals.decisions += plan.decisions;
        totals.recommended += plan.recommended;
        totals.other += plan.other;
        totals.own += plan.own;
        totals.unclear += plan.unclear;
        totals.per_plan.push(plan);
    }
    totals
}

/// The decision counts of a project, live and archived plans.
pub fn decision_counts(cwd: String) -> Result<DecisionCounts, String> {
    let project = Project::find(&cwd)?;
    Ok(counts_in(&project))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("dispatch-decision-counts-{name}-{nanos}"));
        fs::create_dir_all(dir.join("proj").join(".dispatch").join("plans")).unwrap();
        dir
    }

    const DECISIONS: &str = "## Decisions\n1. First question?\n   - Default: Alpha\n     Recommended: x.\n   - Other: Beta\n     Not recommended: y.\n2. Second question.\n   - HOLD: Gamma\n   - Other: Delta\n3. Third question?\n   - Default: Eps\n   - Other: Zeta\n";

    fn plan(answers: &str) -> String {
        format!("# Plan\n\n{DECISIONS}\n## User decisions\n\nThe user took these decisions in Dispatch on 2026-12-13 11:42. Each replaces the Default.\n\n{answers}\n")
    }

    #[test]
    fn decision_counts_count_the_three_ways() {
        let base = scratch("three");
        let root = base.join("proj");
        let project = Project::find(&root.to_string_lossy()).unwrap();
        fs::write(project.plans().join("t-1.md"), plan("1. First question?: Alpha\n2. Second question: Delta\n3. Third question?: my own idea (the user's own words)")).unwrap();
        let counts = counts_in(&project);
        assert_eq!((counts.plans, counts.answered_plans, counts.decisions), (1, 1, 3));
        assert_eq!((counts.recommended, counts.other, counts.own, counts.unclear), (1, 1, 1, 0));
        assert_eq!(counts.per_plan[0].ticket, "t-1");
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn decision_counts_read_archived_plans_once() {
        let base = scratch("archive");
        let root = base.join("proj");
        let project = Project::find(&root.to_string_lossy()).unwrap();
        fs::write(project.plans().join("t-1.md"), plan("1. First question?: Alpha")).unwrap();
        let archived = archive_dir(&project).join("tasks");
        fs::create_dir_all(archived.join("t-1").join("plans")).unwrap();
        fs::create_dir_all(archived.join("t-2").join("plans")).unwrap();
        fs::write(archived.join("t-1").join("plans").join("t-1.md"), plan("1. First question?: Beta\n3. Third question?: Zeta")).unwrap();
        fs::write(archived.join("t-2").join("plans").join("t-2.md"), plan("1. First question?: Beta")).unwrap();
        let counts = counts_in(&project);
        assert_eq!((counts.plans, counts.decisions, counts.recommended, counts.other), (2, 2, 1, 1));
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn decision_counts_unclear_and_hold() {
        let base = scratch("unclear");
        let root = base.join("proj");
        let project = Project::find(&root.to_string_lossy()).unwrap();
        fs::write(project.plans().join("t-1.md"), plan("1. First question?: something else\n2. Second question: Gamma\n9. No such decision: Alpha")).unwrap();
        fs::write(project.plans().join("t-2.md"), format!("# Plan\n\n{DECISIONS}")).unwrap();
        let counts = counts_in(&project);
        assert_eq!((counts.plans, counts.answered_plans, counts.decisions), (2, 1, 3));
        assert_eq!((counts.recommended, counts.other, counts.own, counts.unclear), (1, 0, 0, 2));
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn decision_counts_choice_steps_moved_to_the_first_place_stays_another_option() {
        let text = "## Decisions\n1. First question?\n   - Default: Beta. Recommended: you chose it. Steps: ready. Source: ticket\n   - Other: Alpha. Not recommended: x.\n\n## User decisions\n\n1. First question?: Beta\n";
        let count = count_plan("t-1", text);
        assert_eq!((count.recommended, count.other, count.own, count.unclear), (0, 1, 0, 0));
    }
}
