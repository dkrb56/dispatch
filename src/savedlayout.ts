// A tab that an older version saved with a triage pane
// opens without that pane; the agent view stays.
// No imports of the page, so a test can load this file with Node (tests/savedlayout.test.ts).

/** A saved split: its children and its share of the space in the parent split. */
export interface SplitShape<N> {
  children: N[];
  size?: number;
}

/**
 * The saved layout without each pane with the role `triage`. A split with one child left becomes
 * that child, and the child takes the share of the split. Gives `null` when no pane is left.
 */
export function withoutOldRole<N extends { role?: string } | SplitShape<N>>(layout: N): N | null {
  if (!("children" in layout)) return (layout as { role?: string }).role === "triage" ? null : layout;
  const children = layout.children.map((child) => withoutOldRole(child)).filter((child): child is N => child !== null);
  if (children.length === 0) return null;
  if (children.length === 1) {
    const only = { ...children[0] } as { size?: number };
    if (layout.size === undefined) delete only.size;
    else only.size = layout.size;
    return only as N;
  }
  return { ...layout, children } as N;
}

/** What `chatStarts` reads of a saved pane. */
interface ChatPane {
  id?: string;
  role?: string;
  runs?: string;
  joined?: boolean;
  chatId?: string;
}

/**
 * The chat to save for a terminal (ticket after-dispatch-restart-or-when-new). `known` is the chat
 * saved so far, `listed` the chats that the chat list names for the terminal now. A chat that is not
 * listed ended, but not while `waits`: Claude Code needs some seconds to start.
 */
export function paneChat(known: string | undefined, listed: readonly string[], waits: boolean): string | undefined {
  if (listed.length === 0) return waits ? known : undefined;
  return known !== undefined && listed.includes(known) ? known : listed[0];
}

/**
 * The start commands `starts` of a saved layout plus the chat of each terminal that had one open.
 * Workspace panes, Commands terminals and joined terminals keep their own start.
 */
export function chatStarts<S extends object>(layout: ChatPane | SplitShape<unknown>, starts: ReadonlyMap<string, S> | undefined): Map<string, S | { resume: string }> {
  const all = new Map<string, S | { resume: string }>(starts);
  const walk = (node: ChatPane | SplitShape<unknown>): void => {
    if ("children" in node) {
      for (const child of node.children) walk(child as ChatPane | SplitShape<unknown>);
      return;
    }
    const { id, role, runs, joined, chatId } = node as ChatPane;
    // The backend takes only such an id (`start_line`): another one would open no shell at all.
    if (!id || role || runs || joined || typeof chatId !== "string" || !/^[A-Za-z0-9-]+$/.test(chatId)) return;
    all.set(id, { resume: chatId });
  };
  walk(layout);
  return all;
}
