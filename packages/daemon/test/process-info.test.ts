// What the kernel tells of a process (process-info.ts): its parent, and when
// it started. The start is what tells a process from an earlier one that had
// the same pid (DR-0046 §3, DR-0071 §4).
import { describe, expect, test } from "bun:test";
import {
  bootTimeOfStat,
  parentOfStat,
  parentPid,
  processStartedAt,
  startTicksOfStat,
} from "../src/process-info.ts";

describe("parentPid", () => {
  test("this process's parent", () => {
    expect(parentPid(process.pid)).toBe(process.ppid);
  });

  test("no such process, and no pid", () => {
    expect(parentPid(2 ** 30)).toBeUndefined();
    expect(parentPid(0)).toBeUndefined();
    expect(parentPid(-1)).toBeUndefined();
  });

  // The command name sits in parentheses and may hold both spaces and
  // parentheses itself.
  test("a /proc stat line is read after the last parenthesis", () => {
    expect(parentOfStat("123 (a) b (c) S 456 123 123 0 -1")).toBe(456);
    expect(parentOfStat("123 (bun) S 0 1 1")).toBeUndefined();
    expect(parentOfStat("")).toBeUndefined();
  });
});

describe("processStartedAt", () => {
  // This process started before this test ran, and not long before: the
  // runner started it for this file.
  test("this process's start, epoch ms, before now", () => {
    const started = processStartedAt(process.pid);
    expect(started).toBeDefined();
    const now = Date.now();
    expect(started ?? Infinity).toBeLessThanOrEqual(now);
    expect(started ?? 0).toBeGreaterThan(now - 24 * 60 * 60 * 1000);
  });

  // A child started after a time taken here started after it: the order the
  // check of a record rests on.
  test("a process started later has a later start", async () => {
    const before = Date.now();
    const child = Bun.spawn(["sleep", "5"], { stdout: "ignore", stderr: "ignore" });
    try {
      const started = processStartedAt(child.pid);
      expect(started).toBeDefined();
      // Linux gives the boot time to the second, so a start read there may
      // be up to a second early; macOS gives it to the microsecond.
      const slack = process.platform === "linux" ? 1000 : 1;
      expect(started ?? 0).toBeGreaterThanOrEqual(before - slack);
      expect(started ?? Infinity).toBeLessThanOrEqual(Date.now());
    } finally {
      child.kill();
      await child.exited;
    }
  });

  test("no such process, and no pid", () => {
    expect(processStartedAt(2 ** 30)).toBeUndefined();
    expect(processStartedAt(0)).toBeUndefined();
    expect(processStartedAt(-1)).toBeUndefined();
  });

  // proc(5): starttime is the 22nd field, in clock ticks after the boot; the
  // command name may hold spaces and parentheses.
  test("a /proc stat line's start, in ticks after the boot", () => {
    const fields = Array.from({ length: 50 }, (_, i) => String(i + 1));
    const rest = fields.slice(2).join(" ");
    expect(startTicksOfStat(`1 (a) b (c) ${rest}`)).toBe(22);
    expect(startTicksOfStat("1 (bun) S 0 1 1")).toBeUndefined();
    expect(startTicksOfStat("")).toBeUndefined();
  });

  test("/proc/stat's boot time, epoch seconds", () => {
    expect(bootTimeOfStat("cpu  1 2 3\nintr 5\nbtime 1765400000\nprocesses 9\n")).toBe(
      1_765_400_000,
    );
    expect(bootTimeOfStat("cpu  1 2 3\n")).toBeUndefined();
    expect(bootTimeOfStat("btime x\n")).toBeUndefined();
  });
});
