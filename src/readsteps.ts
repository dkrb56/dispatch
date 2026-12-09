// The read steps of a work run (ticket a-plan-names-the-lines-that-its-work-run): from the lines of the
// main transcript of a run, the steps, the steps that read or search a file that the plan names, and
// the steps that read or search any file. One step is one main assistant message with a usage block,
// counted once per message id (a message has one line per content block). An agent line
// (isSidechain) is no step. A read step has a Read, Grep or Glob call, or a Bash call with a command
// that starts with a read command (after a cd, a && or a ;). scripts/read-steps.ts prints the counts.

export interface ReadCount {
  steps: number;
  planReads: number;
  allReads: number;
}

const READ_TOOLS = new Set(["Read", "Grep", "Glob"]);
const READ_COMMANDS = new Set(["cat", "head", "tail", "sed", "grep", "rg", "awk", "Get-Content", "Select-String"]);

const slashes = (path: string): string => path.replace(/\\/g, "/");

/** The file paths that the plan text names: words with a file extension, a line number after a colon cut off. */
export function planPaths(plan: string): string[] {
  const paths = new Set<string>();
  for (const match of plan.matchAll(/[A-Za-z0-9_.\-/\\]+\.[A-Za-z][A-Za-z0-9]*/g)) {
    paths.add(slashes(match[0]).replace(/^\.\//, ""));
  }
  return [...paths];
}

/** True when a path names a file that the plan names: the path ends with it, at a folder boundary. */
export function onPlanFile(path: string, plan: string[]): boolean {
  const own = slashes(path.trim().replace(/^["']|["']$/g, "")).replace(/:\d+(-\d+)?$/, "");
  return plan.some((file) => own === file || own.endsWith(`/${file}`));
}

/** The paths of a read call, or null when the call reads nothing. */
export function readPaths(name: string, input: Record<string, unknown>): string[] | null {
  if (READ_TOOLS.has(name)) {
    const path = input.file_path ?? input.path;
    return typeof path === "string" ? [path] : [];
  }
  if (name !== "Bash" || typeof input.command !== "string") return null;
  const parts = input.command.split(/&&|\|\||;|\r?\n/).map((part) => part.trim());
  if (!parts.some((part) => READ_COMMANDS.has(part.split(/\s+/)[0] ?? ""))) return null;
  return input.command.split(/[\s|;&<>()]+/).filter((word) => word !== "" && !word.startsWith("-"));
}

/** The counts of one main transcript; lines that are no JSON are left out. */
export function countReadSteps(plan: string, lines: string[]): ReadCount {
  const files = planPaths(plan);
  const steps = new Set<string>();
  const all = new Set<string>();
  const onPlan = new Set<string>();
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry: { type?: string; isSidechain?: boolean; message?: { id?: string; usage?: unknown; content?: unknown } };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const message = entry.message;
    if (entry.type !== "assistant" || entry.isSidechain || !message?.id || !message.usage) continue;
    steps.add(message.id);
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content as { type?: string; name?: string; input?: Record<string, unknown> }[]) {
      if (block?.type !== "tool_use" || !block.name) continue;
      const paths = readPaths(block.name, block.input ?? {});
      if (paths === null) continue;
      all.add(message.id);
      if (paths.some((path) => onPlanFile(path, files))) onPlan.add(message.id);
    }
  }
  return { steps: steps.size, planReads: onPlan.size, allReads: all.size };
}
