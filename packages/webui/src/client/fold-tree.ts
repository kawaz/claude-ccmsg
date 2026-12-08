// Which folds enclose a given transcript line, decided from the model rather
// than from the DOM. Timeline mounts a closed fold's body lazily (72-96% of
// every entry in a real transcript lives inside one, see
// docs/findings/2026-08-12-timeline-windowing-design.md), so "scroll to this
// line" can no longer start by looking the element up: the element does not
// exist until its enclosing folds are open. These keys name the folds to open
// first, and match the keys FoldGroup registers itself under.
import { type FoldEntries, type TimelineGroup } from "./transcript-model.ts";

/** Keyed by the group's anchor (`anchorOf`), the same value Timeline uses as
 * the component's Preact key — stable across live-tail appends and "load
 * older" prepends for the same reason (transcript-model.ts's lineByteOffsets
 * doc). */
export function foldGroupKey(entries: FoldEntries, anchor?: number): string {
  return `fold:${anchor ?? entries[0].offset}`;
}

/** The offset a fold group is keyed by: its anchor, else its first entry's. */
export function anchorOf(group: Extract<TimelineGroup, { kind: "fold" }>): number {
  return group.anchor ?? group.entries[0].offset;
}

/** `groups` with each fold group that holds the key of a fold group drawn
 * before (`drawn`, the keys of the last render) not at its first entry kept
 * at that key (DR-0073 §11). Older lines read in front join the first fold
 * group when they end with fold lines; keyed by its new first entry the group
 * would be another one, drawn anew with its open state and the scroll's
 * anchor lost. */
export function anchorFoldGroups(
  groups: readonly TimelineGroup[],
  drawn: ReadonlySet<number>,
): TimelineGroup[] {
  return groups.map((group) => {
    if (group.kind !== "fold" || drawn.has(group.entries[0].offset)) return group;
    const kept = group.entries.find((entry) => drawn.has(entry.offset));
    return kept === undefined ? group : { ...group, anchor: kept.offset };
  });
}

/**
 * For every line offset, the folds enclosing it from outermost to innermost.
 * A line outside every fold group (a boundary bubble) has no entry.
 *
 * Mirrors FoldGroup's own render: every fold group, a single entry included,
 * renders its `<details>` under this key. A key listed here that never gets a
 * fold in the DOM would strand a nav target as un-openable, so the two must
 * agree.
 */
export function foldPathsByOffset(groups: readonly TimelineGroup[]): Map<number, string[]> {
  const paths = new Map<number, string[]>();
  for (const group of groups) {
    if (group.kind !== "fold") continue;
    const path = [foldGroupKey(group.entries, group.anchor)];
    for (const entry of group.entries) paths.set(entry.offset, path);
  }
  return paths;
}
