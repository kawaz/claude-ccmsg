// The mark of when the session's current process started (process-start.ts,
// DR-0054 §12): which process is the current one, and where among the loaded
// rows its start goes.
import { describe, expect, test } from "bun:test";
import {
  currentProcessStart,
  processStartSlots,
  type ProcessStart,
} from "../src/client/process-start.ts";
import type { ParsedLine, TimelineGroup } from "../src/client/transcript-model.ts";

const SID = "aaaaaaaa-0000-4000-8000-000000000001";
const OTHER = "aaaaaaaa-0000-4000-8000-000000000002";

function turn(ts: string | null): ParsedLine {
  return { kind: "turn", ts, role: "user", segments: [] };
}

function entry(offset: number, ts: string | null): TimelineGroup {
  return { kind: "entry", offset, line: turn(ts) };
}

const GROUPS: TimelineGroup[] = [
  entry(0, "2026-12-11T10:00:00.000Z"),
  { kind: "fold", entries: [{ offset: 10, line: turn("2026-12-11T10:05:00.000Z") }] },
  entry(20, "2026-12-11T10:10:00.000Z"),
];

function startAt(ts: string): ProcessStart {
  return { ts };
}

/** The slot the mark is in, or null when it is in none. */
function slotOf(slots: readonly (readonly ProcessStart[])[]): number | null {
  const at = slots.findIndex((slot) => slot.length > 0);
  return at < 0 ? null : at;
}

describe("currentProcessStart", () => {
  test("is the start of the session's agents row, with its version", () => {
    expect(
      currentProcessStart(
        [{ sessionId: SID, startedAt: Date.parse("2026-12-11T10:00:00Z"), version: "2.1.310" }],
        SID,
      ),
    ).toEqual({ ts: "2026-12-11T10:00:00.000Z", version: "2.1.310" });
  });

  test("leaves the version out when the record names none", () => {
    expect(
      currentProcessStart([{ sessionId: SID, startedAt: Date.parse("2026-12-11T10:00:00Z") }], SID),
    ).toEqual({ ts: "2026-12-11T10:00:00.000Z" });
  });

  // 統括の判断 (2026-12-11): two processes on one session id, the one started
  // later is the one marked, whichever order the rows come in.
  test("of two processes on the session, is the one started later", () => {
    const earlier = { sessionId: SID, startedAt: Date.parse("2026-12-11T09:00:00Z") };
    const later = { sessionId: SID, startedAt: Date.parse("2026-12-11T11:00:00Z") };
    expect(currentProcessStart([later, earlier], SID)?.ts).toBe("2026-12-11T11:00:00.000Z");
    expect(currentProcessStart([earlier, later], SID)?.ts).toBe("2026-12-11T11:00:00.000Z");
  });

  test("is null when no row names the session", () => {
    expect(
      currentProcessStart(
        [{ sessionId: OTHER, startedAt: Date.parse("2026-12-11T10:00:00Z") }],
        SID,
      ),
    ).toBeNull();
  });

  test("passes over a start that is not a time", () => {
    expect(currentProcessStart([{ sessionId: SID, startedAt: Number.NaN }], SID)).toBeNull();
    expect(currentProcessStart([{ sessionId: SID, startedAt: 9e15 }], SID)).toBeNull();
  });
});

describe("processStartSlots", () => {
  // kawaz (2026-12-11): a new process of a new session is at the top.
  test("a start before every row, with the whole transcript read, is at the top", () => {
    const slots = processStartSlots(GROUPS, startAt("2026-12-11T09:59:00.000Z"), true);
    expect(slots).toHaveLength(GROUPS.length + 1);
    expect(slotOf(slots)).toBe(0);
  });

  // A session that has gone on since its process started: between the rows.
  test("a start between rows is before the first row newer than it", () => {
    expect(slotOf(processStartSlots(GROUPS, startAt("2026-12-11T10:07:00.000Z"), true))).toBe(2);
    expect(slotOf(processStartSlots(GROUPS, startAt("2026-12-11T10:07:00.000Z"), false))).toBe(2);
  });

  // Right after a restart or a resume: below every row.
  test("a start after every row is at the bottom", () => {
    const slots = processStartSlots(GROUPS, startAt("2026-12-11T11:00:00.000Z"), false);
    expect(slotOf(slots)).toBe(GROUPS.length);
  });

  // 統括の判断 (2026-12-11): older than the window while older rows are
  // unread, its place is among those rows; it is not drawn at the window's
  // top.
  test("a start above the window, with older rows unread, is in no slot", () => {
    const slots = processStartSlots(GROUPS, startAt("2026-12-11T09:00:00.000Z"), false);
    expect(slotOf(slots)).toBeNull();
    expect(slots).toHaveLength(GROUPS.length + 1);
  });

  test("a start at the first row's time with older rows unread is not above the window", () => {
    const slots = processStartSlots(GROUPS, startAt("2026-12-11T10:00:00.000Z"), false);
    expect(slotOf(slots)).toBe(1);
  });

  test("a new session with no row yet has the mark in its one slot", () => {
    expect(processStartSlots([], startAt("2026-12-11T10:00:00.000Z"), true)).toEqual([
      [{ ts: "2026-12-11T10:00:00.000Z" }],
    ]);
  });

  test("before any page has come in, the place is not known", () => {
    expect(processStartSlots([], startAt("2026-12-11T10:00:00.000Z"), false)).toEqual([[]]);
  });

  test("unstamped rows ahead of the window's first time are passed over", () => {
    const groups = [entry(0, null), ...GROUPS];
    expect(slotOf(processStartSlots(groups, startAt("2026-12-11T09:00:00.000Z"), false))).toBe(
      null,
    );
    expect(slotOf(processStartSlots(groups, startAt("2026-12-11T10:07:00.000Z"), false))).toBe(3);
  });

  test("no process leaves every slot empty", () => {
    expect(processStartSlots(GROUPS, null, true)).toEqual([[], [], [], []]);
  });
});
