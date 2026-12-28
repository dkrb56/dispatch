// Tests of the release script (.dispatch/release.ps1, step publish, ticket
// the-release-starts-a-mac-job-that-got-no): a Mac job that got no runner from GitHub starts again
// in the same run; every other failure stops the release. A copy of the script runs in a scratch
// folder with a fake git and a fake gh, so nothing reaches GitHub. Run: node --test tests/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../.dispatch/release.ps1", import.meta.url));
// Git ignores .dispatch/, so a fresh checkout has no release script.
const skip =
  process.platform !== "win32"
    ? "the release script runs on Windows only"
    : !existsSync(SCRIPT) && "this checkout has no .dispatch/release.ps1";

const RUN_ID = 777;

type Job = { name: string; conclusion: string; runner_id: number; steps: object[] };
/** One try of the release run, as GitHub shows it after its end. */
type Try = { conclusion: string; jobs: Job[] };

const passed = (name: string): Job => ({ name, conclusion: "success", runner_id: 5, steps: [{ name: "Build" }] });
const failed = (name: string): Job => ({ ...passed(name), conclusion: "failure" });
const noRunner = (name: string): Job => ({ name, conclusion: "cancelled", runner_id: 0, steps: [] });
const WINDOWS = "Windows installer";
const MAC = "macOS disk image";

const NO_MAC: Try = { conclusion: "failure", jobs: [passed(WINDOWS), noRunner(MAC)] };
const GOOD: Try = { conclusion: "success", jobs: [passed(WINDOWS), passed(MAC)] };

// The fake git and gh: logs each call and answers from plan.json. The number of rerun calls in the
// log is the number of new tries.
const FAKE = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const at = (name) => path.join(__dirname, name);
const call = process.argv.slice(2).join(" ");
const before = fs.existsSync(at("calls.log")) ? fs.readFileSync(at("calls.log"), "utf8").split("\n").filter(Boolean) : [];
fs.appendFileSync(at("calls.log"), call + "\n");
const plan = JSON.parse(fs.readFileSync(at("plan.json"), "utf8"));
const starts = (text) => call.startsWith(text);
const say = (value) => console.log(typeof value === "string" ? value : JSON.stringify(value));
const reruns = before.filter((line) => line.startsWith("gh run rerun")).length;
const now = plan.tries[Math.min(reruns, plan.tries.length - 1)];

if (starts("git rev-parse --abbrev-ref")) say("main");
else if (starts("git rev-parse HEAD")) say("abc123");
else if (starts("git log")) say("release-1.2.3: version 1.2.3 and the changelog entry");
else if (starts("git ")) process.exit(0);
else if (starts("gh auth status")) process.exit(0);
else if (starts("gh workflow run")) process.exit(0);
else if (starts("gh release view")) {
  if (!call.includes("--json")) process.exit(1);
  say({ assets: [{ name: "Dispatch_1.2.3_x64-setup.exe" }, { name: "Dispatch_1.2.3_universal.dmg" }] });
} else if (starts("gh run list")) {
  say(before.some((line) => line.startsWith("gh workflow run")) ? [{ databaseId: plan.id, headSha: "abc123" }] : []);
} else if (starts("gh run watch")) process.exit(now.conclusion === "success" ? 0 : 1);
else if (starts("gh run rerun")) process.exit(0);
else if (starts("gh run view")) {
  // Right after a rerun, GitHub can still show the old try as completed.
  const last = before.findLastIndex((line) => line.startsWith("gh run rerun"));
  const views = before.slice(last + 1).filter((line) => line.startsWith("gh run view")).length;
  const stale = reruns > 0 && views < plan.staleViews;
  const shown = stale ? plan.tries[reruns - 1] : now;
  say({ status: "completed", conclusion: shown.conclusion, attempt: reruns + (stale ? 0 : 1) });
} else if (starts("gh api") && call.includes("/actions/runs/" + plan.id + "/jobs")) {
  say({ total_count: now.jobs.length, jobs: now.jobs });
} else {
  console.error("the fake does not know: " + call);
  process.exit(99);
}
`;

/** Runs `publish all` of a copy of the script; `tries` are the tries of the run in their order. */
function publish(tries: Try[], staleViews = 0) {
  const root = mkdtempSync(join(tmpdir(), "release-retry-"));
  try {
    for (const folder of [".dispatch", "src-tauri", "bin"]) mkdirSync(join(root, folder));
    copyFileSync(SCRIPT, join(root, ".dispatch", "release.ps1"));
    writeFileSync(join(root, "src-tauri", "tauri.conf.json"), JSON.stringify({ version: "1.2.3" }));
    const bin = join(root, "bin");
    writeFileSync(join(bin, "fake.cjs"), FAKE);
    writeFileSync(join(bin, "plan.json"), JSON.stringify({ id: RUN_ID, tries, staleViews }));
    for (const name of ["git", "gh"]) {
      writeFileSync(join(bin, `${name}.cmd`), `@"${process.execPath}" "%~dp0fake.cjs" ${name} %*\r\n`);
    }
    // Only the fake folder and Windows itself: the real git and gh cannot run.
    const windows = process.env.SystemRoot ?? "C:\\Windows";
    const system = join(windows, "System32");
    const shell = join(system, "WindowsPowerShell", "v1.0");
    const result = spawnSync(
      join(shell, "powershell.exe"),
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, ".dispatch", "release.ps1"), "publish", "all"],
      {
        encoding: "utf8",
        timeout: 120_000,
        env: {
          SystemRoot: windows,
          ComSpec: join(system, "cmd.exe"),
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
          PATH: [bin, system, windows, shell].join(";"),
          TEMP: root,
          TMP: root,
        },
      },
    );
    const calls = readFileSync(join(bin, "calls.log"), "utf8").split("\n").filter(Boolean);
    const count = (start: string) => calls.filter((call) => call.startsWith(start)).length;
    const text = `${result.stdout}${result.stderr}`;
    assert.equal(count("git push"), 1, `one push: ${text}`);
    assert.equal(count("gh workflow run"), 1, `one start of the workflow: ${text}`);
    return { code: result.status, text, calls, count };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The release stopped with `text` and asked GitHub for no new try. */
function stopsAtOnce(only: Try, text: RegExp) {
  const run = publish([only, GOOD]);
  assert.match(run.text, text);
  assert.equal(run.code, 1);
  assert.equal(run.count("gh run rerun"), 0);
}

test("a Mac job without a runner starts again", { skip }, () => {
  const run = publish([NO_MAC, GOOD]);
  assert.equal(run.code, 0, run.text);
  const reruns = run.calls.filter((call) => call.startsWith("gh run rerun"));
  assert.equal(reruns.length, 1);
  assert.match(reruns[0], new RegExp(`^gh run rerun ${RUN_ID} .*--failed`));
  assert.equal(run.count(`gh run watch ${RUN_ID} `), 2);
  assert.match(run.text, /got no runner/);
  assert.match(run.text.trim().split(/\r?\n/).at(-1) ?? "", /^Released v1\.2\.3 /);
});

test("the old try that still shows after the new start counts once", { skip }, () => {
  const run = publish([NO_MAC, GOOD], 1);
  assert.equal(run.code, 0, run.text);
  assert.equal(run.count("gh run rerun"), 1);
  assert.equal(run.count(`gh run watch ${RUN_ID} `), 2);
});

test("no runner in any try stops the release with a clear text", { skip }, () => {
  const run = publish([NO_MAC]);
  assert.equal(run.code, 1);
  assert.equal(run.count("gh run rerun"), 6);
  assert.match(
    run.text,
    /the Mac job got no runner from GitHub in 7 tries, so v1\.2\.3 is not released\. The Windows build passed\. Run the action again later; see https:\/\/github\.com\/\S+\/actions\/runs\/777/,
  );
});

test("a Mac job that failed in a step starts no new try", { skip }, () => {
  stopsAtOnce({ conclusion: "failure", jobs: [passed(WINDOWS), failed(MAC)] }, /ended with failure/);
});

test("a failed Windows job starts no new try, also when the Mac job got no runner", { skip }, () => {
  stopsAtOnce({ conclusion: "failure", jobs: [failed(WINDOWS), noRunner(MAC)] }, /ended with failure/);
});

test("a run that a person cancelled starts no new try", { skip }, () => {
  stopsAtOnce({ conclusion: "cancelled", jobs: [passed(WINDOWS), noRunner(MAC)] }, /ended with cancelled/);
});
