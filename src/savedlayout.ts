// A tab that an older version saved with a triage pane (ticket with-no-triage-on-a-project-shows-no)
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
