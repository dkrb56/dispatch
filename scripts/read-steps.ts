// The read steps of the work runs of tasks (ticket a-plan-names-the-lines-that-its-work-run).
// Run in the project folder: node scripts/read-steps.ts <ticket-id> [<ticket-id> …]
// For each `work <session>` line of .dispatch/<ticket-id>.session it reads the plan
// .dispatch/plans/<ticket-id>.md and the transcript <session>.jsonl in any folder of
// ~/.claude/projects (a run in a work folder keeps its transcript under another folder), and prints
// `<ticket-id> work <session>: <steps> steps, <n> read steps on files of the plan, <m> read steps in all`.
// A missing file prints `<ticket-id>: …` with the reason. src/readsteps.ts counts.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { countReadSteps } from "../src/readsteps.ts";

const ids = process.argv.slice(2);
if (ids.length === 0) {
  console.log("usage: node scripts/read-steps.ts <ticket-id> [<ticket-id> …]");
  process.exit(2);
}
const projects = join(homedir(), ".claude", "projects");
const folders = existsSync(projects) ? readdirSync(projects).map((name) => join(projects, name)) : [];
const transcript = (session: string): string | undefined =>
  folders.map((folder) => join(folder, `${session}.jsonl`)).find((file) => existsSync(file));

for (const id of ids) {
  const sessionFile = join(".dispatch", `${id}.session`);
  const planFile = join(".dispatch", "plans", `${id}.md`);
  if (!existsSync(sessionFile)) {
    console.log(`${id}: no session file ${sessionFile}`);
    continue;
  }
  if (!existsSync(planFile)) {
    console.log(`${id}: no plan ${planFile}`);
    continue;
  }
  const plan = readFileSync(planFile, "utf8");
  const sessions = readFileSync(sessionFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter(([run, session]) => run === "work" && session);
  if (sessions.length === 0) console.log(`${id}: no work run in ${sessionFile}`);
  for (const [, session] of sessions) {
    const file = transcript(session);
    if (!file) {
      console.log(`${id} work ${session}: no transcript ${session}.jsonl under ${projects}`);
      continue;
    }
    const count = countReadSteps(plan, readFileSync(file, "utf8").split(/\r?\n/));
    console.log(`${id} work ${session}: ${count.steps} steps, ${count.planReads} read steps on files of the plan, ${count.allReads} read steps in all`);
  }
}
