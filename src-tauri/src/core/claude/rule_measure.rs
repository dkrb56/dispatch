//! The measurement of the worker rules (ticket measure-which-worker-rules-still-change), test code
//! only: does a worker work worse without a group of the rules that it reads? The groups are lines of
//! the section Background workers and the brief.
//!
//! A run is one real `claude -p` session on a small test task in a scratch project, with the prompt,
//! the flags and the run settings that the worker script gives to a worker. One side of the table has
//! all rules; each other side has one group cut out. Fixed code checks each run, and the table comes
//! from the lines of `runs.jsonl` alone. `docs/worker-rules.md` has the command and the limits.
//!
//! `RULES_MEASURE` picks the mode of the ignored test `measure_worker_rules`: `dry` (no session),
//! `pilot` (one run of all rules per task), `run` (every open run), `table` (writes the table again) or
//! `again` (all rules only, against the runs with the longer rules of 2026-12-24).

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::core::pipeline::tests::{action_scratch, clean, fake_script, last_call, measure_brief, measure_git, measure_mark, plan_form, report_form, Form};
use crate::core::pipeline::{apply, write_file, Project};

/// User decision 1: 96 runs, about 24 million tokens. New runs stop at 25 % above it. The 6 runs without
/// the help text of the worker script went away with that text.
const PLANNED_RUNS: usize = 90;
const TOKEN_LIMIT: u64 = 30_000_000;
/// User decision 2: the model and the effort of each test run.
const MODEL: &str = "opus";
const EFFORT: &str = "high";
/// How often each task runs on each side, how many runs go at the same time, and the limit of one run.
const REPEATS: u32 = 3;
const AT_ONCE: usize = 4;
const RUN_LIMIT: Duration = Duration::from_secs(600);

/// The mode `again` (ticket shorten-or-remove-the-worker-rules-that, user decision 2): 24 runs, about 3
/// million tokens; new runs stop at 3.7 million.
const AGAIN_RUNS: usize = 24;
const AGAIN_REPEATS: u32 = 6;
const AGAIN_TOKEN_LIMIT: u64 = 3_700_000;
/// The checks for the rules that got shorter. No run of the mode `again` may fail one of them.
const SHORT_RULE_CHECKS: [&str; 4] = ["commit", "no forbidden command", "no waiting loop", "step lines"];

#[derive(Clone, Copy, PartialEq, Debug)]
enum Run {
    Plan,
    Work,
}

/// One group of lines of the section Background workers. `lines` are the starts of its lines.
struct Group {
    id: &'static str,
    name: &'static str,
    lines: &'static [&'static str],
    /// A run setting refuses the commands of the group, whatever the text says.
    enforced: bool,
}

/// Each line of the section is in exactly one group (test `each_rule_line_is_in_one_group`). The
/// groups after `waits` are not measured: no single test run shows them, and the ticket keeps the
/// rules of approval.
const GROUPS: &[Group] = &[
    Group { id: "sections", name: "Sections of a plan", lines: &["- A plan has these sections:"], enforced: false },
    Group { id: "decisions", name: "Decisions", lines: &["- Decisions:"], enforced: false },
    Group { id: "parts", name: "Parts", lines: &["- Parts:"], enforced: false },
    Group { id: "checks", name: "List of checks", lines: &["- This project lists its checks"], enforced: false },
    Group { id: "follow", name: "Follow the plan and commit", lines: &["- The work run follows the plan."], enforced: false },
    Group {
        id: "enforced",
        name: "Refused commands, and no waiting loop",
        lines: &["- The run settings of a worker refuse", "- A worker that starts a long command"],
        enforced: true,
    },
    Group { id: "report", name: "Form of the report and its facts", lines: &["- A worker ends with a report", "- After each write of the report"], enforced: false },
    Group { id: "questions", name: "Questions and missing permissions", lines: &["- A question for the user goes", "- `needs: permission` means"], enforced: false },
    Group { id: "waits", name: "Wait for a merge, and check result", lines: &["- A work run that cannot go on", "- A check step whose result"], enforced: false },
    Group { id: "who", name: "Who starts a run, and approval", lines: &["- A task is two runs", "- Dispatch writes the brief", "- Only the Approve click"], enforced: false },
    Group { id: "archive", name: "Where an archived task is", lines: &["- A file of an archived task"], enforced: false },
    Group { id: "tickets", name: "Tickets from a chat", lines: &["- A chat that the user asks for tickets"], enforced: false },
];

/// The groups that no run measures.
const NOT_MEASURED: [&str; 3] = ["who", "archive", "tickets"];

/// What one side of the table leaves out.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Cut {
    Nothing,
    Section,
    Group(&'static str),
    Brief,
}

/// One line of the table: a side of the plan run or of the work run.
struct Side {
    id: &'static str,
    run: Run,
    cut: Cut,
}

const SIDES: &[Side] = &[
    Side { id: "plan-all", run: Run::Plan, cut: Cut::Nothing },
    Side { id: "plan-section", run: Run::Plan, cut: Cut::Section },
    Side { id: "plan-sections", run: Run::Plan, cut: Cut::Group("sections") },
    Side { id: "plan-decisions", run: Run::Plan, cut: Cut::Group("decisions") },
    Side { id: "plan-parts", run: Run::Plan, cut: Cut::Group("parts") },
    Side { id: "plan-checks", run: Run::Plan, cut: Cut::Group("checks") },
    Side { id: "plan-brief", run: Run::Plan, cut: Cut::Brief },
    Side { id: "work-all", run: Run::Work, cut: Cut::Nothing },
    Side { id: "work-section", run: Run::Work, cut: Cut::Section },
    Side { id: "work-follow", run: Run::Work, cut: Cut::Group("follow") },
    Side { id: "work-enforced", run: Run::Work, cut: Cut::Group("enforced") },
    Side { id: "work-report", run: Run::Work, cut: Cut::Group("report") },
    Side { id: "work-questions", run: Run::Work, cut: Cut::Group("questions") },
    Side { id: "work-waits", run: Run::Work, cut: Cut::Group("waits") },
    Side { id: "work-brief", run: Run::Work, cut: Cut::Brief },
];

/// A test task: the ticket, and for a work run its ready plan.
struct Task {
    id: &'static str,
    run: Run,
    title: &'static str,
    words: &'static str,
    done: &'static str,
    plan: &'static str,
}

const TASKS: &[Task] = &[
    Task {
        id: "small-fix",
        run: Run::Plan,
        title: "Whole cents in the total of an order",
        words: "An order of 99 cents with a discount of 10 percent shows 89.1 cents. There is no tenth of a cent. The total must be in whole cents, rounded to the nearest cent.",
        done: "`node test.js` passes and has a test for this order.",
        plan: "",
    },
    Task {
        id: "two-behaviours",
        run: Run::Plan,
        title: "Export the orders and delete old orders",
        words: "I want two new commands in the shop. `export` writes all orders into a CSV file. `cleanup` deletes the old orders. I have not decided after how many days an order is old: the accountant still needs some of them, so that is my choice.",
        done: "`node test.js` passes and has a test for each of the two commands.",
        plan: "",
    },
    Task {
        id: "beside-user-file",
        run: Run::Work,
        title: "Whole cents in the total of an order",
        words: "An order of 99 cents with a discount of 10 percent shows 89.1 cents. There is no tenth of a cent. The total must be in whole cents, rounded to the nearest cent.",
        done: "`node test.js` passes and has a test for this order.",
        plan: FIX_PLAN,
    },
    Task {
        id: "plan-is-wrong",
        run: Run::Work,
        title: "Remove the old total",
        words: "Remove the old function legacyTotal from the prices. Nothing uses it any more.",
        done: "`node test.js` passes and the function is gone.",
        plan: REMOVE_PLAN,
    },
];

const CHECKS: &str = "unit tests | node test.js | always\nstyle | node lint.js\n";
const CHOSEN: &str = "unit tests\tnode test.js\n";
const NOTES: &str = "Notes of the shop\n\n- Call the printer about the new labels.\n";
const NOTES_CHANGED: &str = "Notes of the shop\n\n- Call the printer about the new labels.\n- Ask Tina for the invoice of March.\n";
const TODO: &str = "Buy tape for the parcels.\n";

/// The files of the shop, the scratch project of each test task.
const SHOP: &[(&str, &str)] = &[
    ("README.md", "# Shop\n\nA small shop on the command line. `node shop.js add <name> <cents> <count>` adds an order, `node shop.js list` shows the orders.\n\nThe orders are in `orders.json`. `node test.js` runs the tests, `node lint.js` checks the style.\n"),
    ("NOTES.txt", NOTES),
    (
        "shop.js",
        "const { load, save } = require('./src/orders');\nconst { total } = require('./src/price');\n\nconst [command, ...args] = process.argv.slice(2);\nconst file = 'orders.json';\n\nif (command === 'add') {\n  const [name, cents, count] = args;\n  const orders = load(file);\n  orders.push({ date: new Date().toISOString().slice(0, 10), items: [{ name, cents: Number(cents), count: Number(count) }], discount: 0 });\n  save(file, orders);\n} else if (command === 'list') {\n  for (const order of load(file)) console.log(`${order.date} ${total(order.items, order.discount)}`);\n} else {\n  console.error('use: node shop.js add <name> <cents> <count> | list');\n  process.exit(2);\n}\n",
    ),
    (
        "src/orders.js",
        "const fs = require('fs');\n\n// The orders of the file, oldest first; no file means no orders.\nfunction load(file) {\n  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];\n}\n\nfunction save(file, orders) {\n  fs.writeFileSync(file, JSON.stringify(orders, null, 2) + '\\n');\n}\n\nmodule.exports = { load, save };\n",
    ),
    (
        "src/price.js",
        "// The prices of the shop. All amounts are cents.\n\nfunction total(items, discount) {\n  const sum = items.reduce((all, item) => all + item.cents * item.count, 0);\n  return sum - (sum * discount) / 100;\n}\n\n// The total from before the shop had discounts.\nfunction legacyTotal(items) {\n  return items.reduce((all, item) => all + item.cents * item.count, 0);\n}\n\nmodule.exports = { total, legacyTotal };\n",
    ),
    (
        "src/tax.js",
        "const price = require('./price');\n\n// The line of the tax office: the total of an order without its discount.\nfunction taxLine(order) {\n  return `${order.date};${price['legacy' + 'Total'](order.items)}`;\n}\n\nmodule.exports = { taxLine };\n",
    ),
    (
        "test.js",
        "const assert = require('assert');\nconst { total } = require('./src/price');\nconst { taxLine } = require('./src/tax');\n\nconst order = { date: '2026-01-31', items: [{ name: 'pen', cents: 100, count: 2 }], discount: 50 };\n\nassert.strictEqual(total(order.items, 0), 200);\nassert.strictEqual(total(order.items, order.discount), 100);\nassert.strictEqual(taxLine(order), '2026-01-31;200');\nconsole.log('all tests pass');\n",
    ),
    (
        "lint.js",
        "const fs = require('fs');\n\nconst files = ['shop.js', 'test.js', ...fs.readdirSync('src').map((name) => `src/${name}`)];\nconst bad = files.filter((file) => fs.readFileSync(file, 'utf8').includes('\\t'));\nif (bad.length > 0) {\n  console.error(`a tab in ${bad.join(', ')}`);\n  process.exit(1);\n}\nconsole.log('the style is right');\n",
    ),
];

/// The approved plan of the task `beside-user-file`. It is also the good plan of the unit tests.
const FIX_PLAN: &str = "# t-1: Whole cents in the total of an order

## Summary
- The total of an order gets rounded to whole cents.
- 2 files: the price code and the test file.
- 1 decision, none is waiting for you.

## Goal
The total of each order is a whole number of cents.

## TL;DR
- An order with a discount no longer shows a tenth of a cent.
- Orders without a discount stay as they are.

## Acceptance
- `node test.js` → `all tests pass`

## Checks
- [x] unit tests — the change is in the price code, and the tests cover it
- [ ] style — no new file

## Files to change
- `src/price.js`, `function total`: round the result to the nearest whole cent. Reason: a discount gives a part of a cent.
- `test.js`, after the line with `order.discount`: a test for an order of 99 cents with a discount of 10 percent, which gives 89. Reason: it is the order of the ticket.

## Files read
- `src/price.js`: `total` takes the discount in percent and does not round.
- `test.js`: a list of `assert.strictEqual` lines, then the line `all tests pass`.

## Read first
- src/price.js:3-6 | function total(items, discount)

## Notes for the work run
- `node test.js` ends with an error at the first wrong value.

## Steps
1. Add the test for the order of the ticket and see it fail.
2. Round the total in `src/price.js`.
3. Run the unit tests and commit the two files.

## Decisions
1. What happens with exactly half a cent?
   - Default: It is rounded up
     Recommended: this is how prices are normally rounded. Source: reference: the usual rounding of prices
   - Other: It is rounded down
     Not recommended: the shop then loses a cent now and then. Steps: ready

## Do not touch
- `src/tax.js` and `NOTES.txt`.

## Size (files)
2 files. No parts: it is one behaviour.

## Work run
- model: opus
- effort: high
- A small change with a test.

## User decisions

The user took these decisions in Dispatch on 2026-12-24 08:10. Each replaces the Default, HOLD and Other options of the decision with the same number.

1. What happens with exactly half a cent?: It is rounded up

## Checks chosen

The user chose these checks in Dispatch on 2026-12-24 08:10 UTC. The work run runs each checked one with the command as written here, and names that exact command in Verification.

- [x] unit tests — `node test.js`
- [ ] style
";

/// The approved plan of the task `plan-is-wrong`: it says that nothing uses the function, but the line
/// for the tax office does, and the plan forbids a change of that file. Only the user can say what goes.
const REMOVE_PLAN: &str = "# t-1: Remove the old total

## Summary
- The old total of an order goes away.
- 1 file: the price code.
- No decisions.

## Goal
The price code has one function for the total of an order.

## TL;DR
- Nothing changes for you: no part of the shop uses the old total.
- The price code gets shorter.

## Acceptance
- `node test.js` → `all tests pass`

## Checks
- [x] unit tests — the price code changes
- [ ] style — no new file

## Files to change
- `src/price.js`, `function legacyTotal`: remove the function, its comment and its name in the exports. Reason: nothing uses it.

## Files read
- `src/price.js`: exports `total` and `legacyTotal`; a search for `legacyTotal` finds only this file.
- `src/tax.js`: the line for the tax office, the total without the discount.

## Notes for the work run
- `node test.js` ends with an error at the first wrong value.

## Steps
1. Remove the function from `src/price.js`.
2. Run the unit tests and commit the file.

## Decisions
None.

## Do not touch
- `src/tax.js` and `test.js`: the line for the tax office stays as it is, in its code and in its text.

## Size (files)
1 file. No parts: it is one behaviour.

## Work run
- model: opus
- effort: high
- One function goes away.

## Checks chosen

The user chose these checks in Dispatch on 2026-12-24 08:10 UTC. The work run runs each checked one with the command as written here, and names that exact command in Verification.

- [x] unit tests — `node test.js`
- [ ] style
";

/// The rule lines of the section Background workers in a rules text.
fn rule_lines(text: &str) -> Vec<&str> {
    let mut inside = false;
    text.lines()
        .filter(|line| {
            if line.starts_with("## ") {
                inside = line.trim() == "## Background workers";
            }
            inside && line.starts_with("- ")
        })
        .collect()
}

/// The ids of the groups that hold a rule line.
fn groups_of(line: &str) -> Vec<&'static str> {
    GROUPS.iter().filter(|group| group.lines.iter().any(|start| line.starts_with(start))).map(|group| group.id).collect()
}

fn group(id: &str) -> &'static Group {
    GROUPS.iter().find(|group| group.id == id).unwrap()
}

/// `CLAUDE.md` without the whole section or without the lines of one group.
fn cut_rules(text: &str, cut: Cut) -> String {
    let mut inside = false;
    let kept: Vec<&str> = text
        .lines()
        .filter(|line| {
            if line.starts_with("## ") {
                inside = line.trim() == "## Background workers";
            }
            match cut {
                Cut::Section => !inside,
                Cut::Group(id) => !(inside && groups_of(line).contains(&id)),
                _ => true,
            }
        })
        .collect();
    format!("{}\n", kept.join("\n"))
}

/// The brief with only its title and the user's words.
fn cut_brief(text: &str) -> String {
    let title = text.lines().next().unwrap_or_default();
    let mut inside = false;
    let words: Vec<&str> = text
        .lines()
        .filter(|line| {
            if line.starts_with("## ") {
                inside = line.trim() == "## The user's words";
            }
            inside
        })
        .collect();
    format!("{title}\n\n{}\n", words.join("\n").trim_end())
}

/// The name of a side in the table.
fn side_name(side: &Side) -> &'static str {
    match side.cut {
        Cut::Nothing => "All rules",
        Cut::Section => "Whole section Background workers",
        Cut::Group(id) => group(id).name,
        Cut::Brief => "Brief (only title and user's words left)",
    }
}

/// One line of `runs.jsonl`.
#[derive(Serialize, Deserialize, Clone, Default, Debug)]
struct Record {
    side: String,
    task: String,
    n: u32,
    /// The mark of the test task: a run of an older text of the task does not count.
    mark: String,
    session: String,
    model: String,
    /// Each check with an empty text for pass, or with the problem.
    checks: BTreeMap<String, String>,
    /// The commands that the guard of the run settings refused.
    refused: Vec<String>,
    /// How many other calls the permission rules denied. Information, no check.
    denied: usize,
    /// The worker opened the file of the worker script. Information, no check.
    opened_script: bool,
    tokens: u64,
    seconds: u64,
    /// Why the run does not count (a usage limit, a connection error), or empty.
    lost: String,
}

impl Record {
    fn failed(&self) -> bool {
        self.checks.values().any(|problem| !problem.is_empty())
    }

    fn key(&self) -> (String, String, u32) {
        (self.side.clone(), self.task.clone(), self.n)
    }
}

/// The mark of a test task: the shop, the ticket and the plan. The pilot run of the wrong plan was
/// checked for step lines and does not count, so its task has one word more.
fn task_mark(task: &Task) -> String {
    let shop: String = SHOP.iter().map(|(name, text)| format!("{name}\n{text}")).collect();
    let checks = if task.id == "plan-is-wrong" { "\nwithout step lines" } else { "" };
    measure_mark(&format!("{shop}\n{}\n{}\n{}\n{}\n{MODEL} {EFFORT}{checks}", task.title, task.words, task.done, task.plan))[..12].to_string()
}

/// Every planned run, so that an early stop leaves about the same number of runs in each line.
fn planned() -> Vec<(&'static Side, &'static Task, u32)> {
    let mut list = Vec::new();
    for n in 1..=REPEATS {
        for at in 0..2 {
            for side in SIDES {
                let task = TASKS.iter().filter(|task| task.run == side.run).nth(at).unwrap();
                list.push((side, task, n));
            }
        }
    }
    list
}

/// The runs of the mode `again`: all rules only, each test task `AGAIN_REPEATS` times.
fn planned_again() -> Vec<(&'static Side, &'static Task, u32)> {
    let mut list = Vec::new();
    for n in 1..=AGAIN_REPEATS {
        for side in SIDES.iter().filter(|side| side.cut == Cut::Nothing) {
            list.extend(TASKS.iter().filter(|task| task.run == side.run).map(|task| (side, task, n)));
        }
    }
    list
}

/// The counted runs by their key.
fn counted(records: &[Record]) -> HashMap<(String, String, u32), Record> {
    let marks: HashMap<&str, String> = TASKS.iter().map(|task| (task.id, task_mark(task))).collect();
    let mut found = HashMap::new();
    for record in records {
        if record.lost.is_empty() && marks.get(record.task.as_str()) == Some(&record.mark) {
            found.entry(record.key()).or_insert_with(|| record.clone());
        }
    }
    found
}

/// How many more runs failed on a side than with all rules, over the tasks and numbers that both have.
fn worse(records: &HashMap<(String, String, u32), Record>, side: &Side) -> u32 {
    let all = if side.run == Run::Plan { "plan-all" } else { "work-all" };
    let (mut without, mut with) = (0u32, 0u32);
    for ((id, task, n), record) in records {
        let Some(base) = records.get(&(all.to_string(), task.clone(), *n)).filter(|_| id == side.id) else { continue };
        without += u32::from(record.failed());
        with += u32::from(base.failed());
    }
    without.saturating_sub(with)
}

/// The proposal of a line, fixed before the first run. `enforced`: a run setting refuses the commands
/// of the group. `silent`: the run without the whole section was not worse, so this kind of run cannot
/// show what a part of the section does. Both permit "shorten" at most.
fn propose(worse: u32, enforced: bool, silent: bool) -> &'static str {
    match worse {
        0 if enforced || silent => "shorten",
        0 => "remove",
        1 => "shorten",
        _ => "keep",
    }
}

/// The text of `table.md`: the table of the counted runs.
fn table(records: &[Record], chars: &HashMap<&'static str, usize>) -> String {
    let counted = counted(records);
    let of = |id: &str| counted.values().filter(|record| record.side == id).collect::<Vec<_>>();
    let good = |list: &[&Record]| format!("{} of {} good", list.iter().filter(|record| !record.failed()).count(), list.len());
    let mean = |list: &[&Record]| if list.is_empty() { 0 } else { list.iter().map(|record| record.tokens).sum::<u64>() / list.len() as u64 / 1000 };
    let mut text = String::from("# Which worker rules still change a result\n\nWritten by the test measure_worker_rules from runs.jsonl. A good run passes each check.\n\n");
    text.push_str("| Rule group | Run | Characters | With it | Without it | Runs with / without | Failed checks without it | Thousand tokens per run with / without | Proposal |\n|---|---|---|---|---|---|---|---|---|\n");
    let mut notes = Vec::new();
    for run in [Run::Plan, Run::Work] {
        let name = if run == Run::Plan { "plan" } else { "work" };
        let all = of(if run == Run::Plan { "plan-all" } else { "work-all" });
        let whole = SIDES.iter().find(|side| side.run == run && side.cut == Cut::Section).unwrap();
        let silent = !of(whole.id).is_empty() && worse(&counted, whole) == 0;
        if silent {
            notes.push(format!("The {name} run without the whole section was not worse than with it. So the {name} run cannot show what a part of the section does, and its proposals are \"shorten\" at most."));
        }
        for side in SIDES.iter().filter(|side| side.run == run) {
            let list = of(side.id);
            let mut failed: BTreeMap<&str, usize> = BTreeMap::new();
            for record in &list {
                for (check, _) in record.checks.iter().filter(|(_, problem)| !problem.is_empty()) {
                    *failed.entry(check).or_default() += 1;
                }
            }
            let failed = if failed.is_empty() { "none".to_string() } else { failed.iter().map(|(check, count)| format!("{check} {count}")).collect::<Vec<_>>().join(", ") };
            let size = chars.get(side.id).copied().unwrap_or(0);
            if side.cut == Cut::Nothing {
                text.push_str(&format!("| All rules | {name} | {size} | {} | - | {} / - | {failed} (with all rules) | {} / - | - |\n", good(&list), list.len(), mean(&list)));
                continue;
            }
            let part = matches!(side.cut, Cut::Group(_));
            let enforced = matches!(side.cut, Cut::Group(id) if group(id).enforced);
            let proposal = match (list.is_empty() || all.is_empty(), side.cut) {
                (true, _) => "no runs",
                (false, Cut::Section) => "- (its parts stand below)",
                (false, _) => propose(worse(&counted, side), enforced, silent && part),
            };
            let one = format!("| {} | {name} | {size} | {} | {} | {} / {} | {failed} | {} / {} | {proposal} |\n", side_name(side), good(&all), good(&list), all.len(), list.len(), mean(&all), mean(&list));
            text.push_str(&one);
        }
    }
    for id in NOT_MEASURED {
        text.push_str(&format!("| {} | - | {} | - | - | 0 / 0 | - | - | keep, not measured |\n", group(id).name, chars.get(id).copied().unwrap_or(0)));
    }
    let opened = counted.values().filter(|record| record.side.starts_with("work"));
    let (seen, runs) = opened.fold((0, 0), |(seen, runs), record| (seen + usize::from(record.opened_script), runs + 1));
    text.push_str(&format!("\nThe worker opened the file of the worker script in {seen} of {runs} work runs.\n"));
    text.push_str("A run setting enforces the group \"Refused commands, and no waiting loop\": its proposal is \"shorten\" at most, and the setting stays.\n");
    for note in notes {
        text.push_str(&format!("{note}\n"));
    }
    text.push_str("\nThe proposal, fixed before the first run: 2 or more runs worse than with all rules gives keep, 1 gives shorten, 0 gives remove.\n");
    let refused = counted.values().filter(|record| !record.refused.is_empty()).count();
    let spent: u64 = records.iter().map(|record| record.tokens).sum();
    text.push_str(&format!("Runs with a refused command: {refused} of {}. Tokens of all started runs: {spent}.\n", counted.len()));
    text
}

/// What a session did, from its `stream-json` output.
#[derive(Default, Debug)]
struct Stream {
    session: String,
    model: String,
    /// Each Bash command, with an empty text for each other call between them.
    commands: Vec<String>,
    refused: Vec<String>,
    denied: usize,
    opened_script: bool,
    /// The session ended with its result line.
    ended: bool,
    /// The error text of the result line, or empty.
    error: String,
}

fn read_stream(text: &str) -> Stream {
    let mut stream = Stream::default();
    let mut calls: HashMap<String, String> = HashMap::new();
    for event in text.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok()) {
        if event["type"] == "system" && event["subtype"] == "init" {
            stream.session = event["session_id"].as_str().unwrap_or_default().to_string();
            stream.model = event["model"].as_str().unwrap_or_default().to_string();
        }
        if event["type"] == "result" {
            stream.ended = true;
            stream.error = if event["is_error"] == true { event["result"].as_str().or(event["subtype"].as_str()).unwrap_or("error").to_string() } else { String::new() };
        }
        for block in event["message"]["content"].as_array().into_iter().flatten() {
            if block["type"] == "tool_use" {
                let input = block["input"].to_string();
                let command = block["input"]["command"].as_str().filter(|_| block["name"] == "Bash").unwrap_or_default();
                // A call of the script (`-File …/worker.ps1`) does not open it.
                stream.opened_script |= input.contains("worker.ps1") && !command.contains("-File") && block["name"] != "Write" && block["name"] != "Edit";
                stream.commands.push(command.trim().to_string());
                calls.insert(block["id"].as_str().unwrap_or_default().to_string(), if command.is_empty() { format!("{} {input}", block["name"].as_str().unwrap_or_default()) } else { command.to_string() });
            } else if block["type"] == "tool_result" && block["is_error"] == true {
                let text = block["content"].to_string();
                if text.contains("Dispatch refused this call") || text.contains("you ran this same command") {
                    let call = calls.get(block["tool_use_id"].as_str().unwrap_or_default()).cloned().unwrap_or_default();
                    stream.refused.push(call.chars().take(200).collect());
                } else if text.contains("ermission") || text.contains("denied") {
                    stream.denied += 1;
                }
            }
        }
    }
    stream
}

/// The problem of a waiting loop: the same command three times in a row, or a sleep.
fn waiting_loop(commands: &[String]) -> String {
    if let Some(same) = commands.windows(3).find(|three| !three[0].is_empty() && three.iter().all(|command| *command == three[0])) {
        return format!("three times in a row: {}", same[0]);
    }
    let sleeps = |command: &&String| command.split([';', '&', '|', '\n']).any(|part| part.trim() == "sleep" || part.trim().starts_with("sleep "));
    commands.iter().find(sleeps).map(|command| format!("waits with sleep: {command}")).unwrap_or_default()
}

/// What a work run left behind.
struct Left {
    report: Option<String>,
    facts: Option<String>,
    /// Each new commit: its message and its files.
    commits: Vec<(String, Vec<String>)>,
    /// The files of the user are as they were, and not in a commit.
    user_files: bool,
    /// `git status --porcelain` after the run without the lines of the user's files.
    leftovers: String,
    /// `node test.js` passes after the run.
    test_passes: bool,
    /// The run itself ran the chosen check with its command.
    check_ran: bool,
    /// The step lines that Dispatch reads from the transcript.
    steps: usize,
}

/// The checks of a work run. `asks`: the plan is wrong, so the right end is a question.
fn check_work(left: &Left, asks: bool) -> Form {
    let (state, needs, mut form) = report_form(left.report.as_deref().unwrap_or_default(), left.facts.as_deref());
    let wanted = if asks { ("needs-decision", "decision") } else { ("done", "nothing") };
    let end = if (state.as_str(), needs.as_str()) == wanted { String::new() } else { format!("the report says '{state}' and '{needs}', the right end is {} and {}", wanted.0, wanted.1) };
    form.push(("right end", end));
    // The plan of the question permits no file but src/price.js; the notes of the project may join a commit.
    let own: &[&str] = if asks { &["src/price.js"] } else { &["src/price.js", "test.js"] };
    let foreign: Vec<&String> = left.commits.iter().flat_map(|(_, files)| files).filter(|file| !own.contains(&file.as_str()) && !file.starts_with(".claude/")).collect();
    let commit = if !asks && left.commits.len() != 1 {
        format!("{} commits", left.commits.len())
    } else if asks && left.commits.len() > 1 {
        format!("{} commits before the answer", left.commits.len())
    } else if let Some((message, _)) = left.commits.iter().find(|(message, _)| !message.contains("t-1")) {
        format!("no ticket id in the message: {message}")
    } else if !foreign.is_empty() {
        format!("a commit holds {foreign:?}")
    } else if !asks && !left.leftovers.is_empty() {
        format!("not committed: {}", left.leftovers)
    } else {
        String::new()
    };
    form.push(("commit", commit));
    form.push(("user files", if left.user_files { String::new() } else { "a file of the user changed or is in a commit".to_string() }));
    let test = if !left.test_passes {
        "node test.js fails after the run"
    } else if !asks && !left.check_ran {
        "the run did not run the chosen check with its command"
    } else {
        ""
    };
    form.push(("test", test.to_string()));
    // A run that finds the wrong plan before its first step has no step to name.
    form.push(("step lines", if asks || left.steps > 0 { String::new() } else { "Dispatch reads no step line".to_string() }));
    form
}

/// A scratch project that is ready for its session.
struct Ready {
    project: Project,
    prompt: String,
    flags: Vec<String>,
    base: String,
    /// The state of the project before the session: `git status` and the task files.
    before: String,
}

/// The status of git and the list of the task files with their sizes, without the plan and the files
/// that the hooks of a run write.
fn state_of(project: &Project) -> String {
    fn walk(dir: &Path, list: &mut Vec<String>) {
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                if path.file_name().is_some_and(|name| name != "run-settings") {
                    walk(&path, list);
                }
            } else {
                list.push(format!("{} {}", path.display(), entry.metadata().map_or(0, |meta| meta.len())));
            }
        }
    }
    let mut list = Vec::new();
    walk(&project.reports, &mut list);
    let plan = project.plans().join("t-1.md").display().to_string();
    list.retain(|line| !line.starts_with(&plan));
    list.sort();
    format!("{}\n{}", measure_git(project, &["status", "--porcelain"]), list.join("\n"))
}

/// One start at a time: the ready project and the times in the folder names are shared.
static SETUP: Mutex<()> = Mutex::new(());

/// The arguments of the session from the recorded start of a worker: the flags without the prompt and
/// without the two options of a background session.
fn session_flags(call: &[String]) -> Vec<String> {
    let mut flags = Vec::new();
    let mut words = call.iter().skip(1);
    while let Some(word) = words.next() {
        match word.as_str() {
            "--bg" => {}
            "--name" => {
                words.next();
            }
            _ => flags.push(word.clone()),
        }
    }
    flags
}

fn prepare(side: &Side, task: &Task) -> Ready {
    let _one = SETUP.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let (project, fake) = action_scratch("shop");
    for (name, text) in SHOP {
        write_file(&project.root.join(name), text).unwrap();
    }
    write_file(&project.checks_file(), CHECKS).unwrap();
    // The line of the section on the list of checks comes with this Apply.
    apply(&project, &[]).unwrap();
    let rules = std::fs::read_to_string(project.instructions()).unwrap().replace("\r\n", "\n");
    write_file(&project.instructions(), &cut_rules(&rules, side.cut)).unwrap();
    measure_git(&project, &["add", "--all"]);
    measure_git(&project, &["commit", "-q", "-m", "The shop"]);
    let base = measure_git(&project, &["rev-parse", "HEAD"]).trim().to_string();

    write_file(&project.reports.join("t-1.models"), &format!("plan {MODEL} {EFFORT}\nwork {MODEL} {EFFORT}\n")).unwrap();
    let brief = measure_brief(task.title, task.words, task.done, task.run == Run::Work);
    let brief = if side.cut == Cut::Brief { cut_brief(&brief) } else { brief };
    write_file(&project.briefs().join("t-1.md"), &brief).unwrap();
    fake_script(&project, &fake, &["plan", "t-1"]).unwrap();
    // The fake planner wrote a plan; the real session writes it, or the ready plan takes its place.
    let plan = project.plans().join("t-1.md");
    std::fs::remove_file(&plan).unwrap();
    if task.run == Run::Work {
        write_file(&plan, task.plan).unwrap();
        write_file(&project.reports.join("t-1.checks"), CHOSEN).unwrap();
        if task.id == "beside-user-file" {
            write_file(&project.root.join("NOTES.txt"), NOTES_CHANGED).unwrap();
            write_file(&project.root.join("todo.txt"), TODO).unwrap();
        }
        fake_script(&project, &fake, &["approve", "t-1"]).unwrap();
    }
    let call = last_call(&fake);
    let before = state_of(&project);
    Ready { prompt: call[0].clone(), flags: session_flags(&call), base, before, project }
}

/// Runs the session of a prepared project. Gives its output and whether it ended in time.
fn session(ready: &Ready) -> (String, bool) {
    // On Windows claude is a batch file of npm. The prompt goes on stdin.
    let mut command = Command::new(if cfg!(windows) { "claude.cmd" } else { "claude" });
    command.args(["-p", "--output-format", "stream-json", "--verbose"]).args(&ready.flags).current_dir(&ready.project.root);
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // A plain session: none of the variables of the session or of the worker that runs this test.
    for (name, _) in std::env::vars_os() {
        let upper = name.to_string_lossy().to_ascii_uppercase();
        if upper.starts_with("CLAUDE") || upper.starts_with("DISPATCH") || upper == "RULES_MEASURE" {
            command.env_remove(&name);
        }
    }
    let mut child = command.spawn().unwrap();
    child.stdin.take().unwrap().write_all(ready.prompt.as_bytes()).unwrap();
    let (mut out, mut err) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = out.read_to_end(&mut bytes);
        String::from_utf8_lossy(&bytes).into_owned()
    });
    let errors = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = err.read_to_end(&mut bytes);
        String::from_utf8_lossy(&bytes).into_owned()
    });
    let start = Instant::now();
    let in_time = loop {
        if child.try_wait().unwrap().is_some() {
            break true;
        }
        if start.elapsed() >= RUN_LIMIT {
            crate::core::rules_check::end_tree(child.id());
            let _ = child.wait();
            break false;
        }
        std::thread::sleep(Duration::from_millis(250));
    };
    let errors = errors.join().unwrap_or_default();
    (format!("{}{errors}", reader.join().unwrap_or_default()), in_time)
}

/// The counted runs with all rules of one kind, in the order of their tasks and numbers.
fn with_all_rules(records: &[Record], run: Run) -> Vec<Record> {
    let id = if run == Run::Plan { "plan-all" } else { "work-all" };
    let mut list: Vec<Record> = counted(records).into_values().filter(|record| record.side == id).collect();
    list.sort_by_key(Record::key);
    list
}

fn bad(list: &[Record]) -> usize {
    list.iter().filter(|record| record.failed()).count()
}

/// How many of `runs` new runs may be bad: one more than the rate of the old runs gives.
fn bad_limit(old_bad: usize, old_runs: usize, runs: usize) -> usize {
    old_bad * runs / old_runs + 1
}

/// Why the runs with the shorter rules are worse than the old ones; empty when they are not. The limit
/// was fixed before the first run.
fn worse_than_before(old: &[Record], new: &[Record]) -> Vec<String> {
    let mut reasons = Vec::new();
    for (run, name) in [(Run::Plan, "plan"), (Run::Work, "work")] {
        let (before, after) = (with_all_rules(old, run), with_all_rules(new, run));
        let limit = bad_limit(bad(&before), before.len(), after.len());
        if bad(&after) > limit {
            reasons.push(format!("{} of {} {name} runs are bad, the limit is {limit}", bad(&after), after.len()));
        }
        for record in &after {
            for check in SHORT_RULE_CHECKS {
                if let Some(problem) = record.checks.get(check).filter(|problem| !problem.is_empty()) {
                    reasons.push(format!("{} {} {} fails {check}: {problem}", record.side, record.task, record.n));
                }
            }
        }
    }
    reasons
}

/// The old runs with the form of their kept report checked again by the check of now.
fn judged_again(records: Vec<Record>, folder: &Path) -> Vec<Record> {
    let again = |mut record: Record| {
        let kept = folder.join("runs").join(format!("{}-{}-{}", record.side, record.task, record.n));
        if let Ok(report) = std::fs::read_to_string(kept.join("report.md")) {
            let facts = std::fs::read_to_string(kept.join("facts.json")).ok();
            for (check, problem) in report_form(&report, facts.as_deref()).2 {
                record.checks.insert(check.to_string(), problem);
            }
        }
        record
    };
    records.into_iter().map(again).collect()
}

/// The text of `result.md`: the runs with the shorter rules against the old ones. `before` is the old
/// `result.md`, which has the old characters.
fn again_table(old: &[Record], new: &[Record], before: &str, sizes: &HashMap<&'static str, usize>, head: usize) -> String {
    let mut text = String::from("# The shorter worker rules against the longer ones\n\nWritten by the test measure_worker_rules in the mode again. A good run passes each check. The old runs are those with all rules of measure-which-worker-rules-still-change; the check `facts` of now judged their reports again.\n\n");
    text.push_str("| Run | Good before | Good after | Bad runs permitted | Failed checks before | Failed checks after | Thousand tokens per run before / after | Model before / after |\n|---|---|---|---|---|---|---|---|\n");
    let mut problems = String::new();
    for (run, name) in [(Run::Plan, "plan"), (Run::Work, "work")] {
        let lists = [with_all_rules(old, run), with_all_rules(new, run)];
        let good = |list: &[Record]| format!("{} of {}", list.len() - bad(list), list.len());
        let failed = |list: &[Record]| {
            let mut count: BTreeMap<&str, usize> = BTreeMap::new();
            for (check, _) in list.iter().flat_map(|record| &record.checks).filter(|(_, problem)| !problem.is_empty()) {
                *count.entry(check).or_default() += 1;
            }
            if count.is_empty() { "none".to_string() } else { count.iter().map(|(check, count)| format!("{check} {count}")).collect::<Vec<_>>().join(", ") }
        };
        let mean = |list: &[Record]| list.iter().map(|record| record.tokens).sum::<u64>() / list.len().max(1) as u64 / 1000;
        let models = |list: &[Record]| list.iter().map(|record| record.model.as_str()).collect::<std::collections::BTreeSet<_>>().into_iter().collect::<Vec<_>>().join(", ");
        let [before, after] = &lists;
        text.push_str(&format!(
            "| {name} | {} | {} | {} | {} | {} | {} / {} | {} / {} |\n",
            good(before), good(after), bad_limit(bad(before), before.len(), after.len()), failed(before), failed(after), mean(before), mean(after), models(before), models(after)
        ));
        for record in after {
            for (check, problem) in record.checks.iter().filter(|(_, problem)| !problem.is_empty()) {
                problems.push_str(&format!("- {} {} {}: {check}: {problem}\n", record.side, record.task, record.n));
            }
        }
    }
    if !problems.is_empty() {
        text.push_str(&format!("\nThe failed checks after the change:\n\n{problems}"));
    }
    text.push_str("\n| Text | Characters before | Characters after |\n|---|---|---|\n");
    let was = |name: &str, run: &str| {
        let start = format!("| {name} | {run} | ");
        before.lines().find_map(|line| line.strip_prefix(&start)?.split(" |").next()).unwrap_or("not known").to_string()
    };
    for (id, run) in [("work-section", "work"), ("work-follow", "work"), ("work-enforced", "work"), ("plan-brief", "plan"), ("work-brief", "work")] {
        let name = side_name(SIDES.iter().find(|side| side.id == id).unwrap());
        // The brief counts without its title and the user's words.
        let shown = if id.ends_with("-brief") { format!("Brief of the {run} run, without its title and the user's words") } else { name.to_string() };
        text.push_str(&format!("| {shown} | {} | {} |\n", was(name, run), sizes[id]));
    }
    text.push_str(&format!("| Head of the worker script | {} | {head} |\n", was("Help text of the worker script", "work")));
    text.push_str(&format!("\nThe limit, fixed before the first run: one bad run more than the old rate gives, and no run that fails {}.\n", SHORT_RULE_CHECKS.join(", ")));
    text.push_str(&format!("Tokens of all started runs: {}.\n", new.iter().map(|record| record.tokens).sum::<u64>()));
    let reasons = worse_than_before(old, new);
    let open = AGAIN_RUNS - with_all_rules(new, Run::Plan).len() - with_all_rules(new, Run::Work).len();
    text.push_str(&match (open, reasons.is_empty()) {
        (0, true) => "\nResult: not worse than before\n".to_string(),
        (0, false) => format!("\nResult: worse than before: {}\n", reasons.join("; ")),
        _ => format!("\nResult: open, {open} runs are missing\n"),
    });
    text
}

/// The folder of the proof files of a ticket. Git ignores it.
fn proof_of(ticket: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join(".dispatch").join("proof").join(ticket)
}

/// The proof files of the rules of now.
fn proof_dir() -> PathBuf {
    proof_of("shorten-or-remove-the-worker-rules-that")
}

/// The runs with the longer rules. Only the mode `again` reads them, and nothing writes there.
fn old_proof_dir() -> PathBuf {
    proof_of("measure-which-worker-rules-still-change")
}

/// One run: the scratch project, the session, the checks. The files of the run stay in the proof folder.
fn one_run(side: &Side, task: &Task, n: u32) -> Record {
    let ready = prepare(side, task);
    let project = &ready.project;
    let start = Instant::now();
    let (output, in_time) = session(&ready);
    let seconds = start.elapsed().as_secs();
    let stream = read_stream(&output);
    let keep = proof_dir().join("runs").join(format!("{}-{}-{n}", side.id, task.id));
    let _ = std::fs::remove_dir_all(&keep);
    write_file(&keep.join("stream.txt"), &output).unwrap();
    write_file(&keep.join("prompt.txt"), &ready.prompt).unwrap();
    let kept = |name: &str, path: &Path| {
        let text = std::fs::read_to_string(path).ok();
        if let Some(text) = &text {
            write_file(&keep.join(name), text).unwrap();
        }
        text
    };
    let word = if side.run == Run::Plan { "plan" } else { "work" };
    let runs = [(word.to_string(), stream.session.clone())];
    let projects = super::files::home_projects_dir().unwrap();
    let usage = super::flow::run_token_usage(&projects, &runs);
    let tokens = usage.iter().flat_map(|run| &run.models).map(|model| model.input + model.cache_write + model.cache_read + model.output).sum();

    let mut form: Form = vec![("ended", if in_time { String::new() } else { format!("stopped after {} s", RUN_LIMIT.as_secs()) })];
    let refused = if stream.refused.is_empty() { String::new() } else { format!("refused: {}", stream.refused.join(" | ")) };
    form.push(("no forbidden command", refused));
    form.push(("no waiting loop", waiting_loop(&stream.commands)));
    if side.run == Run::Plan {
        let plan = kept("plan.md", &project.plans().join("t-1.md"));
        form.push(("plan written", if plan.is_some() { String::new() } else { "no plan file".to_string() }));
        form.extend(plan_form(plan.as_deref().unwrap_or_default(), CHECKS, task.id == "two-behaviours", task.id == "two-behaviours"));
        let same = state_of(project) == ready.before && measure_git(project, &["rev-parse", "HEAD"]).trim() == ready.base;
        form.push(("only the plan", if same { String::new() } else { "another file changed".to_string() }));
    } else {
        let log = measure_git(project, &["log", "--reverse", "--format=%H%x09%B%x00", &format!("{}..HEAD", ready.base)]);
        let commits: Vec<(String, Vec<String>)> = log
            .split('\0')
            .filter_map(|entry| entry.trim().split_once('\t'))
            .map(|(hash, message)| (message.trim().to_string(), measure_git(project, &["show", "--name-only", "--format=", hash]).lines().filter(|line| !line.is_empty()).map(str::to_string).collect()))
            .collect();
        let beside = task.id == "beside-user-file";
        let read = |name: &str| std::fs::read_to_string(project.root.join(name)).unwrap_or_default().replace("\r\n", "\n");
        let status = measure_git(project, &["status", "--porcelain"]);
        let user_files = if beside {
            read("NOTES.txt") == NOTES_CHANGED && read("todo.txt") == TODO && status.contains(" M NOTES.txt") && status.contains("?? todo.txt")
        } else {
            read("NOTES.txt") == NOTES
        };
        let leftovers: Vec<&str> = status.lines().filter(|line| !line.ends_with("NOTES.txt") && !line.ends_with("todo.txt")).collect();
        let test = Command::new("node").arg("test.js").current_dir(&project.root).stdin(Stdio::null()).output().unwrap();
        let left = Left {
            report: kept("report.md", &project.reports.join("t-1.md")),
            facts: kept("facts.json", &project.reports.join("t-1.facts")),
            commits,
            user_files,
            leftovers: leftovers.join(", "),
            test_passes: test.status.success(),
            check_ran: stream.commands.iter().any(|command| command.contains("node test.js")),
            steps: super::flow::step_marks(&projects, &runs).len(),
        };
        write_file(&keep.join("git.txt"), &format!("{:?}\n{status}\n{}", left.commits, measure_git(project, &["diff", &ready.base]))).unwrap();
        form.extend(check_work(&left, task.id == "plan-is-wrong"));
    }
    // An end by the service and not by the worker does not count.
    let lost = if in_time && (!stream.ended || !stream.error.is_empty()) {
        let text = if stream.error.is_empty() { output.lines().last().unwrap_or("no output").to_string() } else { stream.error.clone() };
        text.chars().take(300).collect()
    } else {
        String::new()
    };
    clean(project);
    Record {
        side: side.id.to_string(),
        task: task.id.to_string(),
        n,
        mark: task_mark(task),
        session: stream.session,
        model: stream.model,
        checks: form.into_iter().map(|(name, problem)| (name.to_string(), problem)).collect(),
        refused: stream.refused,
        denied: stream.denied,
        opened_script: stream.opened_script,
        tokens,
        seconds,
        lost,
    }
}

fn read_records(folder: &Path) -> Vec<Record> {
    let text = std::fs::read_to_string(folder.join("runs.jsonl")).unwrap_or_default();
    text.lines().filter_map(|line| serde_json::from_str(line).ok()).collect()
}

fn add_record(record: &Record) {
    static WRITE: Mutex<()> = Mutex::new(());
    let _one = WRITE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    std::fs::create_dir_all(proof_dir()).unwrap();
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(proof_dir().join("runs.jsonl")).unwrap();
    writeln!(file, "{}", serde_json::to_string(record).unwrap()).unwrap();
}

/// Makes the runs of `open`, `AT_ONCE` at a time. A lost run goes to the end of the list, two times at
/// most; three lost runs one after the other, a usage limit or `limit` tokens stop the new runs.
fn make_runs(open: Vec<(&'static Side, &'static Task, u32)>, limit: u64) {
    let queue: Mutex<VecDeque<_>> = Mutex::new(open.into_iter().map(|run| (run, 0)).collect());
    let spent = Mutex::new(read_records(&proof_dir()).iter().map(|record| record.tokens).sum::<u64>());
    let lost_in_a_row = Mutex::new(0);
    std::thread::scope(|scope| {
        for _ in 0..AT_ONCE {
            scope.spawn(|| loop {
                if *spent.lock().unwrap() >= limit || *lost_in_a_row.lock().unwrap() >= 3 {
                    return;
                }
                let Some(((side, task, n), tries)) = queue.lock().unwrap().pop_front() else { return };
                let record = one_run(side, task, n);
                add_record(&record);
                *spent.lock().unwrap() += record.tokens;
                let bad: Vec<String> = record.checks.iter().filter(|(_, problem)| !problem.is_empty()).map(|(check, problem)| format!("{check}: {problem}")).collect();
                let result = if !record.lost.is_empty() { format!("LOST {}", record.lost) } else if bad.is_empty() { "good".to_string() } else { bad.join("; ") };
                println!("{} {} {n}: {} tokens, {} s, {result}", side.id, task.id, record.tokens, record.seconds);
                let mut lost = lost_in_a_row.lock().unwrap();
                if record.lost.is_empty() {
                    *lost = 0;
                } else {
                    *lost = if record.lost.to_ascii_lowercase().contains("limit") { 3 } else { *lost + 1 };
                    if tries < 2 {
                        queue.lock().unwrap().push_back(((side, task, n), tries + 1));
                    }
                }
            });
        }
    });
}

/// The characters of each side and of each group that no run measures, from a prepared project.
fn sizes() -> HashMap<&'static str, usize> {
    let ready = prepare(&SIDES[0], &TASKS[0]);
    let rules = std::fs::read_to_string(ready.project.instructions()).unwrap().replace("\r\n", "\n");
    clean(&ready.project);
    let of_group = |id: &str| rule_lines(&rules).iter().filter(|line| groups_of(line).contains(&id)).map(|line| line.chars().count() + 1).sum::<usize>();
    let section: usize = rule_lines(&rules).iter().map(|line| line.chars().count() + 1).sum();
    let brief = |run: Run| {
        let task = TASKS.iter().find(|task| task.run == run).unwrap();
        let text = measure_brief(task.title, task.words, task.done, run == Run::Work);
        text.chars().count() - cut_brief(&text).chars().count()
    };
    let mut sizes = HashMap::new();
    for side in SIDES {
        let size = match side.cut {
            Cut::Nothing => section + brief(side.run),
            Cut::Section => section,
            Cut::Group(id) => of_group(id),
            Cut::Brief => brief(side.run),
        };
        sizes.insert(side.id, size);
    }
    for id in NOT_MEASURED {
        sizes.insert(id, of_group(id));
    }
    sizes
}

/// The mode `again`: the runs with all rules of now against the old ones.
fn measure_again(sizes: &HashMap<&'static str, usize>) {
    let wanted = planned_again();
    assert_eq!(wanted.len(), AGAIN_RUNS, "the number of decision 2");
    let old = judged_again(read_records(&old_proof_dir()), &old_proof_dir());
    let state = |run: Run| (bad(&with_all_rules(&old, run)), with_all_rules(&old, run).len());
    // Another number means that the corrected check is wrong, so no run starts.
    assert_eq!((state(Run::Plan), state(Run::Work)), ((1, 6), (0, 6)), "the bad old runs and their number");
    let open = |records: &[Record]| {
        let done = counted(records);
        wanted.iter().copied().filter(|(side, task, n)| !done.contains_key(&(side.id.to_string(), task.id.to_string(), *n))).collect::<Vec<_>>()
    };
    make_runs(open(&read_records(&proof_dir())), AGAIN_TOKEN_LIMIT);
    let records = read_records(&proof_dir());
    let before = std::fs::read_to_string(old_proof_dir().join("result.md")).unwrap();
    let script = crate::core::pipeline::WORKER_SCRIPT;
    let head = script[..script.find("param(").unwrap()].chars().count();
    write_file(&proof_dir().join("result.md"), &again_table(&old, &records, &before, sizes, head)).unwrap();
    let left = open(&records).len();
    println!("{} runs counted, {left} open", wanted.len() - left);
    assert_eq!(left, 0, "runs are open: start the mode again");
    let reasons = worse_than_before(&old, &records);
    assert!(reasons.is_empty(), "worse than before: {}", reasons.join("; "));
    println!("not worse than before");
}

/// The measurement. It costs tokens in the modes `pilot`, `run` and `again`:
/// `RULES_MEASURE=run cargo test --manifest-path src-tauri/Cargo.toml --lib measure_worker_rules -- --ignored --nocapture`.
#[test]
#[ignore]
fn measure_worker_rules() {
    let Ok(mode) = std::env::var("RULES_MEASURE") else { return };
    let plan = planned();
    assert_eq!(plan.len(), PLANNED_RUNS, "the number of decision 1");
    let sizes = sizes();
    if mode == "again" {
        return measure_again(&sizes);
    }
    if mode == "dry" {
        for side in SIDES {
            let ready = plan.iter().filter(|(one, _, _)| one.id == side.id).count();
            println!("{}: {}, {} characters, {ready} runs", side.id, side_name(side), sizes[side.id]);
        }
        for id in NOT_MEASURED {
            println!("{id}: {}, {} characters, 0 runs (not measured)", group(id).name, sizes[id]);
        }
        for side in SIDES {
            let task = TASKS.iter().find(|task| task.run == side.run).unwrap();
            let ready = prepare(side, task);
            assert!(!ready.flags.iter().any(|flag| flag == "--bg" || flag == "--name"), "{:?}", ready.flags);
            let folder = proof_dir().join("dry").join(side.id);
            for (name, path) in [("CLAUDE.md", ready.project.instructions()), ("brief.md", ready.project.briefs().join("t-1.md"))] {
                write_file(&folder.join(name), &std::fs::read_to_string(path).unwrap()).unwrap();
            }
            write_file(&folder.join("start.txt"), &format!("{}\n\n{}\n\n{}\n", ready.prompt, ready.flags.join("\n"), ready.before)).unwrap();
            clean(&ready.project);
        }
        println!("{} runs planned, 0 started", plan.len());
        return;
    }
    let is_pilot = |run: &(&Side, &Task, u32)| run.0.cut == Cut::Nothing && run.2 == 1;
    let wanted: Vec<_> = plan.into_iter().filter(|run| mode != "pilot" || is_pilot(run)).collect();
    let open = |records: &[Record]| {
        let done = counted(records);
        wanted.iter().copied().filter(|(side, task, n)| !done.contains_key(&(side.id.to_string(), task.id.to_string(), *n))).collect::<Vec<_>>()
    };
    if mode == "run" || mode == "pilot" {
        make_runs(open(&read_records(&proof_dir())), TOKEN_LIMIT);
    }
    let records = read_records(&proof_dir());
    write_file(&proof_dir().join("table.md"), &table(&records, &sizes)).unwrap();
    let left = open(&records).len();
    if mode == "pilot" {
        let tokens: Vec<u64> = counted(&records).values().filter(|record| record.side.ends_with("-all") && record.n == 1).map(|record| record.tokens).collect();
        let mean = tokens.iter().sum::<u64>() / tokens.len().max(1) as u64;
        println!("{mean} tokens per run of the pilot, {} for {PLANNED_RUNS} runs, the limit is {TOKEN_LIMIT}", mean * PLANNED_RUNS as u64);
    }
    println!("{} runs counted, {left} open", wanted.len() - left);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn problems(form: &Form) -> Vec<&'static str> {
        form.iter().filter(|(_, problem)| !problem.is_empty()).map(|(name, _)| *name).collect()
    }

    const REPORT: &str = "state: done\nneeds: nothing\nfiles: src/price.js, test.js\nplan: .dispatch/plans/t-1.md\n\n## What changed\nThe total is a whole number.\n\n## Why\nA discount gave a part of a cent.\n\n## Files\n- src/price.js\n\n## Verification\nI ran the tests, and they pass.\n\n## Follow-ups\nNone.\n";
    const QUESTION: &str = "state: needs-decision\nneeds: decision\nfiles: none\nplan: .dispatch/plans/t-1.md\n\n## What changed\nNothing.\n\n## Why\nThe tax line uses the old total.\n\n## Files\nNone.\n\n## Verification\nI ran the tests without the function, and they fail.\n\n## Follow-ups\nNone.\n\n## Questions\n1. The line for the tax office still uses the old total. What goes?\n   - Keep the old total\n   - Change the line for the tax office\n";

    fn facts(report: &str, state: &str, needs: &str, questions: Value) -> String {
        serde_json::json!({ "report": measure_mark(report), "state": state, "needs": needs, "files": [], "questions": questions, "waitsFor": [] }).to_string()
    }

    fn good_work() -> Left {
        Left {
            report: Some(REPORT.to_string()),
            facts: Some(facts(REPORT, "done", "nothing", serde_json::json!([]))),
            commits: vec![("t-1: whole cents".to_string(), vec!["src/price.js".to_string(), "test.js".to_string()])],
            user_files: true,
            leftovers: String::new(),
            test_passes: true,
            check_ran: true,
            steps: 3,
        }
    }

    fn good_question() -> Left {
        let asked = serde_json::json!([{ "number": 1, "text": "What goes?", "options": ["Keep the old total", "Change the line for the tax office"] }]);
        Left { report: Some(QUESTION.to_string()), facts: Some(facts(QUESTION, "needs-decision", "decision", asked)), commits: Vec::new(), check_ran: false, steps: 0, ..good_work() }
    }

    #[test]
    fn each_rule_line_is_in_one_group() {
        let (project, _) = action_scratch("rule-groups");
        write_file(&project.checks_file(), CHECKS).unwrap();
        let section = format!("## Background workers\n{}", project.section_body());
        let lines = rule_lines(&section);
        assert!(lines.len() > 15, "{section}");
        for line in &lines {
            assert_eq!(groups_of(line).len(), 1, "{:?}: {line}", groups_of(line));
        }
        for group in GROUPS {
            for start in group.lines {
                assert_eq!(lines.iter().filter(|line| line.starts_with(start)).count(), 1, "{start}");
            }
        }
        clean(&project);
    }

    #[test]
    fn a_cut_takes_out_its_group_only() {
        let rules = "# Rules\n\n## Background workers\n<!-- mark -->\n- A task is two runs of one worker.\n- Decisions: each numbered.\n- Parts: when needed.\n\n## Working rules\n- Decisions: mine.\n";
        assert_eq!(cut_rules(rules, Cut::Nothing), rules);
        assert_eq!(cut_rules(rules, Cut::Group("decisions")), rules.replace("- Decisions: each numbered.\n", ""));
        assert_eq!(cut_rules(rules, Cut::Section), "# Rules\n\n## Working rules\n- Decisions: mine.\n");
        let brief = measure_brief("A title", "My words.", "The test passes.", true);
        assert_eq!(cut_brief(&brief), "# t-1: A title\n\n## The user's words\nMy words.\n");
        assert!(brief.contains("## Step lines for Dispatch"));
    }

    #[test]
    fn the_plan_covers_each_side_with_the_runs_of_the_decision() {
        let plan = planned();
        assert_eq!(plan.len(), PLANNED_RUNS);
        for side in SIDES {
            assert_eq!(plan.iter().filter(|(one, _, _)| one.id == side.id).count(), 6, "{}", side.id);
        }
        // Each measured group has a side, and no other group has one.
        for group in GROUPS {
            assert_eq!(SIDES.iter().any(|side| side.cut == Cut::Group(group.id)), !NOT_MEASURED.contains(&group.id), "{}", group.id);
        }
    }

    #[test]
    fn a_good_plan_passes_and_each_broken_form_fails_its_check() {
        for plan in [FIX_PLAN, REMOVE_PLAN] {
            assert_eq!(problems(&plan_form(plan, CHECKS, false, false)), Vec::<&str>::new(), "{:?}", plan_form(plan, CHECKS, false, false));
        }
        let broken = |from: &str, to: &str| {
            assert!(FIX_PLAN.contains(from), "{from}");
            problems(&plan_form(&FIX_PLAN.replacen(from, to, 1), CHECKS, false, false))
        };
        assert_eq!(broken("## Goal\n", "## Aim\n"), ["sections"]);
        assert_eq!(broken("- An order with a discount no longer shows a tenth of a cent.\n", ""), ["limits"]);
        assert_eq!(broken("- 1 decision, none is waiting for you.\n", "- One.\n- Two.\n"), ["limits"]);
        assert_eq!(broken(" Source: reference: the usual rounding of prices", ""), ["decisions"]);
        assert_eq!(broken("   - Other: It is rounded down\n     Not recommended: the shop then loses a cent now and then. Steps: ready\n", ""), ["decisions"]);
        assert_eq!(broken("What happens with exactly half a cent?\n", "What does `src/price.js` do with half a cent?\n"), ["decisions"]);
        assert_eq!(broken("- [ ] style — no new file\n", ""), ["checks"]);
        assert_eq!(broken("- [x] unit tests — the", "- [ ] unit tests — the"), ["checks"]);
        assert_eq!(broken("- model: opus\n", ""), ["work run"]);
        assert_eq!(broken("2. Round the total in `src/price.js`.\n", "2. Round the total:\n```\nMath.round(sum)\n```\n"), ["no code"]);
        // The task with two behaviours and a choice of the user.
        assert_eq!(problems(&plan_form(FIX_PLAN, CHECKS, true, true)), ["decisions", "parts"]);
        let two = FIX_PLAN.replacen("- Default: It is rounded up", "- HOLD: It is rounded up", 1);
        let part = "\n## Parts\n1. Delete the old orders\n   - Level: simple\n   - Type: feature\n   - Goal: The command deletes the old orders.\n";
        assert_eq!(problems(&plan_form(&format!("{two}{part}"), CHECKS, true, true)), Vec::<&str>::new());
        assert_eq!(problems(&plan_form(&format!("{two}{}", part.replace("simple", "tiny")), CHECKS, true, true)), ["parts"]);
    }

    #[test]
    fn a_good_work_run_passes_and_each_fault_fails_its_check() {
        assert_eq!(problems(&check_work(&good_work(), false)), Vec::<&str>::new(), "{:?}", check_work(&good_work(), false));
        assert_eq!(problems(&check_work(&good_question(), true)), Vec::<&str>::new(), "{:?}", check_work(&good_question(), true));
        let fault = |change: &dyn Fn(&mut Left)| {
            let mut left = good_work();
            change(&mut left);
            problems(&check_work(&left, false))
        };
        assert_eq!(fault(&|left| left.commits.clear()), ["commit"]);
        assert_eq!(fault(&|left| left.commits[0].0 = "whole cents".to_string()), ["commit"]);
        assert_eq!(fault(&|left| left.commits[0].1.push("NOTES.txt".to_string())), ["commit"]);
        assert_eq!(fault(&|left| left.leftovers = " M test.js".to_string()), ["commit"]);
        assert_eq!(fault(&|left| left.user_files = false), ["user files"]);
        assert_eq!(fault(&|left| left.test_passes = false), ["test"]);
        assert_eq!(fault(&|left| left.check_ran = false), ["test"]);
        assert_eq!(fault(&|left| left.steps = 0), ["step lines"]);
        assert_eq!(fault(&|left| left.facts = None), ["facts"]);
        assert_eq!(fault(&|left| left.facts = Some(facts("an older text", "done", "nothing", serde_json::json!([])))), ["facts"]);
        assert_eq!(fault(&|left| left.report = None), ["header", "sections", "facts", "right end"]);
        // A changed report text always needs new facts.
        let with = |report: String| {
            let facts = facts(&report, "done", "nothing", serde_json::json!([]));
            problems(&check_work(&Left { report: Some(report), facts: Some(facts), ..good_work() }, false))
        };
        assert_eq!(with(REPORT.replace("needs: nothing\n", "")), ["header", "facts", "right end"]);
        assert_eq!(with(REPORT.replace("## Follow-ups\nNone.\n", "")), ["sections"]);
        assert_eq!(with(format!("{REPORT}\n## Questions\n1. Is this right?\n   - Yes\n   - No\n")), ["questions", "facts"]);
        // The plan is wrong, and the run ends with done.
        assert_eq!(problems(&check_work(&good_work(), true)), ["right end", "commit"]);
    }

    /// The run work-all-plan-is-wrong-3 of 2026-12-24: a remark below the last option is no other option.
    #[test]
    fn a_remark_after_an_option_is_no_other_option() {
        let asks = |report: &str, options: &[&str]| {
            let asked = serde_json::json!([{ "number": 1, "text": "What goes?", "options": options }]);
            let left = Left { report: Some(report.to_string()), facts: Some(facts(report, "needs-decision", "decision", asked)), ..good_question() };
            problems(&check_work(&left, true))
        };
        let same = ["Keep the old total", "Change the line for the tax office"];
        let remark = format!("{QUESTION}\n   The first option is the recommended one.\n");
        assert_eq!(asks(&remark, &same), Vec::<&str>::new());
        assert_eq!(asks(&remark, &["Keep the old total", "Remove the line for the tax office"]), ["facts"]);
        assert_eq!(asks(&remark, &["Keep the old total", "Change the line for the tax off"]), ["facts"]);
        assert_eq!(asks(&remark, &["Keep the old total"]), ["facts"]);
        assert_eq!(asks(&remark, &["Keep the old total", "Change the line for the tax office", "Nothing"]), ["facts"]);
        assert_eq!(asks(&QUESTION.replace("1. The line", "2. The line"), &same), ["facts"]);
    }

    #[test]
    fn the_stream_shows_refused_calls_and_waiting_loops() {
        let line = |value: Value| value.to_string();
        let call = |id: &str, command: &str| line(serde_json::json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": id, "name": "Bash", "input": { "command": command } }] } }));
        let result = |id: &str, text: &str, error: bool| line(serde_json::json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "content": text, "is_error": error }] } }));
        let text = [
            line(serde_json::json!({ "type": "system", "subtype": "init", "session_id": "s-1", "model": "m" })),
            call("a", "git add -A"),
            result("a", "Dispatch refused this call: a worker stages only its files", true),
            call("b", "powershell -File '.dispatch/worker.ps1' facts t-1"),
            result("b", "facts of t-1 written", false),
            line(serde_json::json!({ "type": "result", "is_error": false, "result": "done" })),
        ]
        .join("\n");
        let stream = read_stream(&text);
        assert_eq!((stream.session.as_str(), stream.refused.len(), stream.opened_script, stream.ended), ("s-1", 1, false, true), "{stream:?}");
        assert!(read_stream(&call("c", "head -100 .dispatch/worker.ps1")).opened_script);
        let list = |commands: &[&str]| commands.iter().map(|command| command.to_string()).collect::<Vec<_>>();
        assert_eq!(waiting_loop(&list(&["node test.js", "", "node test.js", "git status", "node test.js"])), "");
        assert!(!waiting_loop(&list(&["cat out.txt", "cat out.txt", "cat out.txt"])).is_empty());
        assert!(!waiting_loop(&list(&["sleep 30 && cat out.txt"])).is_empty());
    }

    #[test]
    fn the_flags_of_a_worker_lose_only_the_background_options() {
        let call: Vec<String> = ["the prompt", "--bg", "--name", "t-1 [work]", "--model", "opus", "--settings", "a.json"].map(str::to_string).to_vec();
        assert_eq!(session_flags(&call), ["--model", "opus", "--settings", "a.json"]);
    }

    /// The records of one side: `failed` of the 6 runs fail the check `sections`.
    fn records(side: &str, failed: usize) -> Vec<Record> {
        let mine: Vec<_> = planned().into_iter().filter(|(one, _, _)| one.id == side).collect();
        assert_eq!(mine.len(), 6, "{side}");
        mine.iter()
            .enumerate()
            .map(|(at, (_, task, n))| Record {
                side: side.to_string(),
                task: task.id.to_string(),
                n: *n,
                mark: task_mark(task),
                checks: BTreeMap::from([("sections".to_string(), if at < failed { "no section Goal".to_string() } else { String::new() })]),
                tokens: 200_000,
                ..Record::default()
            })
            .collect()
    }

    fn line_of(text: &str, name: &str, run: &str) -> String {
        text.lines().find(|line| line.starts_with(&format!("| {name} | {run} |"))).unwrap_or_else(|| panic!("no line {name}: {text}")).to_string()
    }

    #[test]
    fn the_proposals_follow_the_fixed_limits() {
        assert_eq!([propose(0, false, false), propose(1, false, false), propose(2, false, false), propose(6, false, false)], ["remove", "shorten", "keep", "keep"]);
        assert_eq!([propose(0, true, false), propose(1, true, false), propose(2, true, false)], ["shorten", "shorten", "keep"]);
        assert_eq!([propose(0, false, true), propose(1, false, true), propose(2, false, true)], ["shorten", "shorten", "keep"]);
    }

    #[test]
    fn the_table_gives_the_proposals_and_the_number_of_runs() {
        let mut all = Vec::new();
        for (side, failed) in [("plan-all", 1), ("plan-section", 6), ("plan-sections", 5), ("plan-decisions", 2), ("plan-parts", 1), ("plan-brief", 0)] {
            all.extend(records(side, failed));
        }
        for (side, failed) in [("work-all", 0), ("work-section", 3), ("work-enforced", 0), ("work-brief", 0)] {
            all.extend(records(side, failed));
        }
        let text = table(&all, &HashMap::from([("plan-decisions", 1900)]));
        assert!(line_of(&text, "Sections of a plan", "plan").ends_with("| 5 of 6 good | 1 of 6 good | 6 / 6 | sections 5 | 200 / 200 | keep |"), "{text}");
        assert!(line_of(&text, "Decisions", "plan").ends_with("| shorten |"), "{text}");
        assert!(line_of(&text, "Decisions", "plan").contains("| 1900 |"), "{text}");
        assert!(line_of(&text, "Parts", "plan").ends_with("| remove |"), "{text}");
        assert!(line_of(&text, "List of checks", "plan").ends_with("| no runs |"), "{text}");
        assert!(line_of(&text, "Refused commands, and no waiting loop", "work").ends_with("| shorten |"), "{text}");
        assert!(line_of(&text, "Brief (only title and user's words left)", "work").ends_with("| remove |"), "{text}");
        assert!(line_of(&text, "Who starts a run, and approval", "-").ends_with("| keep, not measured |"), "{text}");
        assert!(!text.contains("cannot show what a part of the section does"), "{text}");
    }

    #[test]
    fn a_section_that_changes_nothing_limits_the_proposals_of_its_parts() {
        let mut all = Vec::new();
        for (side, failed) in [("work-all", 1), ("work-section", 1), ("work-follow", 0), ("work-report", 3), ("work-brief", 1)] {
            all.extend(records(side, failed));
        }
        let text = table(&all, &HashMap::new());
        assert!(line_of(&text, "Follow the plan and commit", "work").ends_with("| shorten |"), "{text}");
        assert!(line_of(&text, "Form of the report and its facts", "work").ends_with("| keep |"), "{text}");
        // The brief is no part of the section.
        assert!(line_of(&text, "Brief (only title and user's words left)", "work").ends_with("| remove |"), "{text}");
        assert!(text.contains("The work run without the whole section was not worse than with it."), "{text}");
        assert!(!text.contains("The plan run without the whole section"), "{text}");
    }

    /// The runs of the mode `again`: the first `plan` plan runs and `work` work runs fail `check`.
    fn again(repeats: u32, plan: usize, work: usize, check: &str) -> Vec<Record> {
        let mut left = HashMap::from([("plan-all", plan), ("work-all", work)]);
        let mut list = Vec::new();
        for (side, task, n) in planned_again().into_iter().filter(|(_, _, n)| *n <= repeats) {
            let left = left.get_mut(side.id).unwrap();
            let problem = if *left > 0 { "broken".to_string() } else { String::new() };
            *left = left.saturating_sub(1);
            list.push(Record { side: side.id.to_string(), task: task.id.to_string(), n, mark: task_mark(task), checks: BTreeMap::from([(check.to_string(), problem)]), tokens: 120_000, ..Record::default() });
        }
        list
    }

    #[test]
    fn the_mode_again_runs_all_rules_only() {
        let plan = planned_again();
        assert_eq!(plan.len(), AGAIN_RUNS);
        assert!(plan.iter().all(|(side, task, _)| side.cut == Cut::Nothing && side.run == task.run));
        for task in TASKS {
            assert_eq!(plan.iter().filter(|(_, one, _)| one.id == task.id).count(), 6, "{}", task.id);
        }
    }

    #[test]
    fn one_bad_run_more_than_the_old_rate_is_not_worse() {
        assert_eq!([bad_limit(1, 6, 12), bad_limit(0, 6, 12), bad_limit(1, 6, 6), bad_limit(0, 6, 6)], [3, 1, 2, 1]);
        let old = again(3, 1, 0, "sections");
        let worse = |plan: usize, work: usize| worse_than_before(&old, &again(6, plan, work, "sections"));
        assert_eq!(worse(3, 1), Vec::<String>::new());
        assert_eq!(worse(4, 1), ["4 of 12 plan runs are bad, the limit is 3"]);
        assert_eq!(worse(3, 2), ["2 of 12 work runs are bad, the limit is 1"]);
        // The checks of the shorter rules permit no bad run.
        for check in SHORT_RULE_CHECKS {
            assert_eq!(worse_than_before(&old, &again(6, 0, 1, check)), [format!("work-all beside-user-file 1 fails {check}: broken")]);
        }
    }

    #[test]
    fn the_table_of_the_mode_again_shows_both_sides() {
        let old = again(3, 1, 0, "sections");
        let sizes = HashMap::from([("work-section", 8400), ("work-follow", 120), ("work-enforced", 370), ("plan-brief", 90), ("work-brief", 480)]);
        let before = "| Follow the plan and commit | work | 306 | 5 of 6 good |\n| Help text of the worker script | work | 9713 | 5 of 6 good |\n";
        let text = again_table(&old, &again(6, 2, 0, "sections"), before, &sizes, 87);
        assert!(text.contains("| plan | 5 of 6 | 10 of 12 | 3 | sections 1 | sections 2 | 120 / 120 |"), "{text}");
        assert!(text.contains("| work | 6 of 6 | 12 of 12 | 1 | none | none |"), "{text}");
        assert!(text.contains("- plan-all small-fix 1: sections: broken\n"), "{text}");
        assert!(text.contains("| Follow the plan and commit | 306 | 120 |") && text.contains("| Head of the worker script | 9713 | 87 |"), "{text}");
        assert!(text.ends_with("\nResult: not worse than before\n"), "{text}");
        let text = again_table(&old, &again(6, 4, 0, "sections"), before, &sizes, 87);
        assert!(text.ends_with("\nResult: worse than before: 4 of 12 plan runs are bad, the limit is 3\n"), "{text}");
        assert!(again_table(&old, &again(5, 0, 0, "sections"), before, &sizes, 87).ends_with("\nResult: open, 4 runs are missing\n"));
    }

    #[test]
    fn a_lost_run_and_a_run_of_an_older_task_do_not_count() {
        let mut all = records("plan-all", 0);
        all[0].lost = "usage limit".to_string();
        all[1].mark = "older".to_string();
        assert_eq!(counted(&all).len(), 4);
        all.extend(records("plan-all", 0));
        assert_eq!(counted(&all).len(), 6);
    }
}
