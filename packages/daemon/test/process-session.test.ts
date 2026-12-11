// The session a process runs, as its `sessions/<pid>.json` names it
// (process-session.ts), and only when the record is the process's own: a
// process that started after the record was written has a pid an ended
// process left, with its record (DR-0046 §3, DR-0071 §4).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentsScope } from "../src/agents.ts";
import { processStartedAt } from "../src/process-info.ts";
import { sessionOfProcess } from "../src/process-session.ts";

const SID = "0d000000-0000-4000-8000-000000000001";

let base = "";
let configDir = "";

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "process-session-"));
  configDir = path.join(base, "claude-config");
  fs.mkdirSync(path.join(configDir, "sessions"), { recursive: true });
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

/** A scope of `configDir` alone, reaching every session there. */
function scopeOf(dir: string): AgentsScope {
  return { dirs: [dir], has: (d) => d === dir };
}

/** Write `sessions/<pid>.json` as Claude Code writes one, with `fields`
 * over it. */
function record(pid: number, fields: object): void {
  fs.writeFileSync(
    path.join(configDir, "sessions", `${String(pid)}.json`),
    JSON.stringify({ pid, sessionId: SID, cwd: "/tmp", kind: "interactive", ...fields }),
  );
}

/** This process's start, which the records below are written around. */
function ownStart(): number {
  const started = processStartedAt(process.pid);
  if (started === undefined) throw new Error("this process's start cannot be read");
  return started;
}

describe("sessionOfProcess", () => {
  // Claude Code writes `startedAt` a few hundred ms after its process started
  // (observed on two config dirs): the record of a running process is later
  // than the process.
  test("a record written after its process started names the session", async () => {
    const startedAt = ownStart() + 300;
    record(process.pid, { startedAt });
    expect(await sessionOfProcess(scopeOf(configDir), process.pid)).toEqual({
      sid: SID,
      configDir,
      startedAt,
    });
  });

  test("a record written as the process started names the session", async () => {
    const startedAt = Date.now();
    record(process.pid, { startedAt });
    expect(await sessionOfProcess(scopeOf(configDir), process.pid)).toEqual({
      sid: SID,
      configDir,
      startedAt,
    });
  });

  // The pid was reused: the record is an ended process's, written before
  // the process now holding the pid started.
  test("a record written before its process started is an earlier process's, and not used", async () => {
    record(process.pid, { startedAt: ownStart() - 60_000 });
    const found = await sessionOfProcess(scopeOf(configDir), process.pid);
    expect(found).toEqual({
      why: `process ${String(process.pid)} started after its sessions/${String(process.pid)}.json was written: the record is of an earlier process that had the pid`,
    });
  });

  // When the order cannot be told, the record is not used: as a pid or a
  // parent that cannot be read is refused.
  test("a record without startedAt is not used", async () => {
    record(process.pid, {});
    expect(await sessionOfProcess(scopeOf(configDir), process.pid)).toEqual({
      why: `process ${String(process.pid)}'s sessions/${String(process.pid)}.json does not say when it was written (startedAt)`,
    });
  });

  test("a process whose start cannot be read is not taken for its record's", async () => {
    const pid = 2 ** 30;
    record(pid, { startedAt: Date.now() });
    expect(await sessionOfProcess(scopeOf(configDir), pid)).toEqual({
      why: `the start of process ${String(pid)} cannot be read`,
    });
  });

  // A dir whose record is an earlier process's does not hide one whose
  // record is the process's own.
  test("the dir whose record is the process's own is taken", async () => {
    const stale = configDir;
    record(process.pid, { startedAt: ownStart() - 60_000, sessionId: "stale" });
    const fresh = path.join(base, "claude-config-2");
    fs.mkdirSync(path.join(fresh, "sessions"), { recursive: true });
    const startedAt = Date.now();
    fs.writeFileSync(
      path.join(fresh, "sessions", `${String(process.pid)}.json`),
      JSON.stringify({ pid: process.pid, sessionId: SID, startedAt }),
    );
    const scope: AgentsScope = { dirs: [stale, fresh], has: () => true };
    expect(await sessionOfProcess(scope, process.pid)).toEqual({
      sid: SID,
      configDir: fresh,
      startedAt,
    });
  });

  test("no record anywhere", async () => {
    expect(await sessionOfProcess(scopeOf(configDir), process.pid)).toEqual({
      why: `process ${String(process.pid)} is not a Claude Code session in a config dir this daemon reaches`,
    });
  });
});
