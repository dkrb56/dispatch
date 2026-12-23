// Tests of the file links of the viewer and of a rule finding (src/filelinks.ts, ticket
// open-files-from-windows): the files of the `files:` line of a report, the code spans that are
// paths, the folder that a relative path counts from, and the link of a finding.
// Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { findingOpen, isPictureName, linkBase, linkPath, MAX_THUMBNAIL_BYTES, MAX_VIDEO_BYTES, previewOf, reportFiles, reportOf, shownFiles, steps, videoType, viewKind } from "../src/filelinks.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the files line of a report: three paths, the note in parentheses goes", () => {
  const report = "state: done\nneeds: nothing\nfiles: src/a.ts, notes/b.md (new), CLAUDE.md\nplan: .dispatch/plans/t.md\n\nWhat it did.\nfiles: other.md\n";
  assert.deepEqual(reportFiles(report), ["src/a.ts", "notes/b.md", "CLAUDE.md"]);
  // A note with a comma inside the parentheses, as in an older report.
  assert.deepEqual(reportFiles("state: done\nfiles: src/main.ts, src/styles.css (index.html: see Deviations, below)\n"), ["src/main.ts", "src/styles.css"]);
});

test("the files line: none, no header, a title line first", () => {
  assert.deepEqual(reportFiles("state: failed\nneeds: nothing\nfiles: none\nplan: p.md\n"), []);
  assert.deepEqual(reportFiles("files: src/a.ts\n\nNo state line, so no header.\n"), []);
  assert.deepEqual(reportFiles("# Report t\n\nstate: done\nfiles: `src/a.ts`, README.md\n"), ["src/a.ts", "README.md"]);
  // The header ends at the first empty line.
  assert.deepEqual(reportFiles("state: done\n\nfiles: src/a.ts\n"), []);
  // The fault search of 2026-12-23: a full stop at the end of the list is no part of the last file.
  assert.deepEqual(reportFiles("state: done\nneeds: nothing\nfiles: src/a.ts, src/b.ts.\nplan: .dispatch/plans/x.md\n"), ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(reportFiles("state: done\nfiles: src/a.ts (see Deviations).\n"), ["src/a.ts"]);
  assert.deepEqual(reportFiles("state: failed\nfiles: none.\n"), []);
});

// Ticket the-readers-of-a-report-agree-on-its: the host and the worker script read the same table
// (`the_three_readers_read_the_same_header` in src-tauri/src/core/pipeline.rs).
test("the files of each report form of tests/report-headers.json", () => {
  const forms = JSON.parse(read("./report-headers.json")) as { name: string; text: string; files: string | null }[];
  const wrong = forms.filter((form) => reportFiles(form.text).join(", ") !== (form.files ?? "")).map((form) => form.name);
  assert.deepEqual(wrong, []);
});

// Ticket dispatch-reads-the-facts-of-a-task-from: the list of the host comes from the facts file.
test("the files of the host go before the files of the text", () => {
  const report = "**State:** Done.\n**Files:** src/text.ts.\n";
  assert.deepEqual(shownFiles(["src/a.ts", "docs/a b.md"], report), ["src/a.ts", "docs/a b.md"]);
  // An empty list says that no file changed; the text does not count then.
  assert.deepEqual(shownFiles([], report), []);
  // No facts file, or a host without the call: the text.
  assert.deepEqual(shownFiles(null, report), ["src/text.ts"]);
});

test("a code span that is a path becomes a link", () => {
  assert.equal(linkPath("src/main.ts"), "src/main.ts");
  assert.equal(linkPath("CLAUDE.md"), "CLAUDE.md");
  assert.equal(linkPath("package.json"), "package.json");
  assert.equal(linkPath("src/main.ts:4223"), "src/main.ts");
  assert.equal(linkPath("src/main.ts:12:5"), "src/main.ts");
  assert.equal(linkPath("D:\\p\\CLAUDE.md"), "D:\\p\\CLAUDE.md");
  assert.equal(linkPath("D:/p/src/a.ts"), "D:/p/src/a.ts");
  assert.equal(linkPath("/home/u/.claude/CLAUDE.md"), "/home/u/.claude/CLAUDE.md");
  assert.equal(linkPath(".dispatch/.gitignore"), ".dispatch/.gitignore");
});

test("ordinary text in a code span stays text", () => {
  for (const text of [
    "npx tsc --noEmit",
    "--tools",
    "https://github.com/dkrb56/dispatch",
    "0.1.55",
    "v1.2",
    "state",
    "files: src/a.ts",
    "info.plan",
    "window.close",
    "Bash(git status*)",
    ".dispatch/plans/<ticket-id>.md",
    "src/core/",
    "refs/old/main",
    "and/or",
    "%APPDATA%\\com.example.app",
    "~/.claude/CLAUDE.md",
    "a:b",
    "",
  ]) {
    assert.equal(linkPath(text), null, text);
  }
});

test("a relative path counts from the project for a task file, else from the folder of the file", () => {
  assert.equal(linkBase("D:\\p\\.dispatch\\t.md"), "D:\\p");
  assert.equal(linkBase("D:\\p\\.dispatch\\plans\\t.md"), "D:\\p");
  assert.equal(linkBase("/home/u/p/.dispatch/plans/t.md"), "/home/u/p");
  assert.equal(linkBase("D:\\p\\docs\\notes.md"), "D:\\p\\docs");
  assert.equal(linkBase("/home/u/p/README.md"), "/home/u/p");
  assert.equal(linkBase("notes.md"), "");
});

test("a picture name in the report of a task looks in the places of the task", () => {
  assert.deepEqual(reportOf("D:\\p\\.dispatch\\t1.md"), { cwd: "D:\\p", id: "t1" });
  assert.deepEqual(reportOf("/home/u/p/.dispatch/t1.md"), { cwd: "/home/u/p", id: "t1" });
  assert.equal(reportOf("D:\\p\\.dispatch\\plans\\t1.md"), null);
  assert.equal(reportOf("/home/u/p/.dispatch/archive/tasks/t1/t1.md"), null);
  assert.equal(reportOf("D:\\p\\.dispatch\\work\\1\\.dispatch\\t1.md"), null);
  assert.equal(reportOf("D:\\p\\docs\\a.md"), null);
  assert.equal(isPictureName("a.PNG"), true);
  assert.equal(isPictureName("x/b.webm"), true);
  assert.equal(isPictureName("a.md"), false);
  assert.equal(isPictureName("a.mov"), false);
  assert.equal(linkPath("demo.mp4"), "demo.mp4");
  assert.equal(linkPath("clip.WEBM"), "clip.WEBM");
});

test("the link of a finding: the file name; an outside finding names Open in editor", () => {
  const inside = findingOpen({ file: "D:\\p\\CLAUDE.md", outside: false });
  assert.equal(inside.label, "CLAUDE.md");
  assert.match(inside.title, /^Open D:\\p\\CLAUDE\.md$/);
  const outside = findingOpen({ file: "/home/u/.claude/CLAUDE.md", outside: true });
  assert.equal(outside.label, "CLAUDE.md");
  assert.match(outside.title, /outside this project/);
  assert.match(outside.title, /Open in editor/);
});

test("the pages use the module: viewer dialog, editor button, finding link, capability, Help", () => {
  const files = read("../src/files.ts");
  assert.match(files, /from "\.\/filelinks"/);
  assert.match(files, /openPath/);
  const html = read("../index.html");
  assert.match(html, /<dialog id="viewer"/);
  assert.match(html, /id="viewer-open"/);
  assert.match(html, /each with its file as a link/);
  assert.match(html, /a file name in code in the text of a report or a plan is a link/);
  assert.match(read("../src/rulecheck.ts"), /findingOpen\(finding\)/);
  assert.match(read("../src-tauri/capabilities/default.json"), /opener:allow-open-path/);
});

test("the view of a file: an html or htm file shows as a page, other kinds stay", () => {
  assert.equal(viewKind("other", "D:\\x\\report.html"), "html");
  assert.equal(viewKind("other", "a.HTM"), "html");
  assert.equal(viewKind("text", "page.html"), "html");
  assert.equal(viewKind("markdown", "notes.md"), "markdown");
  assert.equal(viewKind("image", "a.svg"), "image");
  assert.equal(viewKind("other", "data.json"), "other");
  assert.equal(viewKind("other", "report.html.bak"), "other");
});

test("videos: the blob type, the arrow keys and the preview limits", () => {
  assert.equal(videoType("D:\\x\\clip.MP4"), "video/mp4");
  assert.equal(videoType("a/b.WebM"), "video/webm");
  assert.equal(videoType("c.mov"), "");
  assert.equal(videoType("mp4"), "");
  assert.ok(steps("image"));
  assert.ok(steps("video"));
  assert.ok(!steps("markdown"));
  assert.equal(MAX_VIDEO_BYTES, 50 * 1024 * 1024);
  assert.equal(MAX_THUMBNAIL_BYTES, 20 * 1024 * 1024);
  assert.equal(previewOf("video", MAX_VIDEO_BYTES), "video");
  assert.equal(previewOf("video", MAX_VIDEO_BYTES + 1), "too large");
  assert.equal(previewOf("image", MAX_THUMBNAIL_BYTES), "image");
  assert.equal(previewOf("image", MAX_THUMBNAIL_BYTES + 1), "none");
  assert.equal(previewOf("text", MAX_VIDEO_BYTES), "none");
});
