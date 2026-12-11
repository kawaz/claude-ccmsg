// Where the Timeline draws when the session's current Claude Code process
// started (DR-0054 §12). The time is not a row of the transcript: it is the
// process's record (`sessions/<pid>.json`'s `startedAt`), which the webui
// already holds as the session's agents row. It is merged into the rows by
// wall-clock time as the bubbles without a row are (time-slots.ts): at the
// top for a new session, at the bottom right after a restart or a resume,
// between the rows of a session that has gone on since.
//
// Pure, per DR-0005 §1, so the placement rule is testable without a Timeline.
import type { AgentInfo } from "@ccmsg/protocol";
import { slotsByTime } from "./time-slots.ts";
import type { ParsedLine, TimelineGroup } from "./transcript-model.ts";

/** The session's current process as the Timeline marks it: when it started
 * (`ts`, ISO) and the Claude Code version it runs, when its record names one. */
export interface ProcessStart {
  ts: string;
  version?: string;
}

/** The largest epoch ms a Date can hold. */
const MAX_DATE_MS = 8.64e15;

/**
 * The current process of session `sid`: of the agents rows that name it, the
 * one started last (two processes can run the same session id, and the later
 * one is the session's now). Null when no row names it (the session has no
 * live process) or the start is not a time a Date can hold.
 */
export function currentProcessStart(
  agents: readonly Pick<AgentInfo, "sessionId" | "startedAt" | "version">[],
  sid: string,
): ProcessStart | null {
  let latest: Pick<AgentInfo, "startedAt" | "version"> | null = null;
  for (const row of agents) {
    if (row.sessionId !== sid) continue;
    if (!Number.isFinite(row.startedAt) || Math.abs(row.startedAt) > MAX_DATE_MS) continue;
    if (latest === null || row.startedAt > latest.startedAt) latest = row;
  }
  if (latest === null) return null;
  const ts = new Date(latest.startedAt).toISOString();
  return latest.version !== undefined ? { ts, version: latest.version } : { ts };
}

function lineMs(line: ParsedLine): number | null {
  if (line.kind === "broken" || line.ts === null) return null;
  const ms = Date.parse(line.ts);
  return Number.isNaN(ms) ? null : ms;
}

/** When the first stamped row of the window was written, or null when no row
 * of it carries a readable time. */
function windowStartMs(groups: readonly TimelineGroup[]): number | null {
  for (const group of groups) {
    const lines = group.kind === "entry" ? [group.line] : group.entries.map((e) => e.line);
    for (const line of lines) {
      const ms = lineMs(line);
      if (ms !== null) return ms;
    }
  }
  return null;
}

/**
 * Slot array of length `groups.length + 1` (as `slotsByTime`'s): the slot
 * before the first group newer than the start holds the mark, the last slot
 * when the start is newer than every group. Every slot is empty when there is
 * no start, and when the start lies above the loaded window while older rows
 * are still unread (`atStart` false): its place is among those rows, so it
 * shows when paging older reads them in, not at the window's top. Before the
 * first page has come in (no stamped row and not `atStart`), its place is not
 * known either.
 */
export function processStartSlots(
  groups: readonly TimelineGroup[],
  start: ProcessStart | null,
  atStart: boolean,
): ProcessStart[][] {
  if (start === null) return slotsByTime(groups, []);
  if (!atStart) {
    const first = windowStartMs(groups);
    if (first === null || Date.parse(start.ts) < first) return slotsByTime(groups, []);
  }
  return slotsByTime(groups, [start]);
}
