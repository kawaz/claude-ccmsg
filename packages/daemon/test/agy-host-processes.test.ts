// agy's processes as the host's process list shows them (DR-0066 §6, §9,
// §10, Q21〜Q23): the lines `ps` gives, and the view on real child processes
// (test/fake-agy.ts, which waits on its standard input).
import { afterEach, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { AgySent } from "../src/agy.ts";
import { hostProcessView, namesConversation, parsePsLine } from "../src/agy-host-processes.ts";

const FAKE_AGY = fileURLToPath(new URL("./fake-agy.ts", import.meta.url));

const started: ReturnType<typeof Bun.spawn>[] = [];

/** Why no signal went, or `sent` when one did. */
function whyNotSent(got: AgySent): string {
  return got.sent ? "sent" : got.why;
}

afterEach(async () => {
  for (const proc of started.splice(0)) {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      proc.kill("SIGKILL");
    }
    await proc.exited;
  }
});

/** A stand-in agy holding conversation `agyid` (or none), `detached` as the
 * daemon starts agy: the leader of its own process group. Resolves once it
 * wrote its init, by when its command line is the one it keeps. */
async function startAgy(agyid: string | undefined, detached = false) {
  const proc = Bun.spawn(
    [
      process.execPath,
      FAKE_AGY,
      "--input-format",
      "stream-json",
      ...(agyid !== undefined ? ["--conversation", agyid] : []),
    ],
    {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      detached,
    },
  );
  started.push(proc);
  const reader = proc.stdout.getReader();
  await reader.read();
  reader.releaseLock();
  return proc;
}

describe("the lines of ps", () => {
  test("pid, process group, the start time (ps is run in UTC) to the second, and the command line, as macOS and procps print them", () => {
    const at = "2026-12-07T20:33:56.000Z";
    expect(
      parsePsLine(
        "96753 96753 Mon Dec  7 20:33:56 2026     /opt/x/antigravity --input-format stream-json --model gemini-4-neon-high",
      ),
    ).toEqual({
      pid: 96753,
      pgid: 96753,
      startedAt: at,
      command: "/opt/x/antigravity --input-format stream-json --model gemini-4-neon-high",
    });
    expect(parsePsLine("    1     1 Wed Dec 17 04:05:06 2025 /sbin/init splash")).toEqual({
      pid: 1,
      pgid: 1,
      startedAt: "2025-12-17T04:05:06.000Z",
      command: "/sbin/init splash",
    });
  });

  test("what is not a line of it: undefined", () => {
    for (const line of [
      "",
      "ps: process id too large: 999999",
      "1 1 Mon Foo  7 20:33:56 2026 x",
      "1 1 Mon Dec  7 20:33:56 2026",
    ]) {
      expect(parsePsLine(line)).toBeUndefined();
    }
  });

  test("a conversation is named by --conversation and its id, as two words or joined by =", () => {
    expect(namesConversation("agy --conversation c-1 --model m", "c-1")).toBe(true);
    expect(namesConversation("agy --model m --conversation=c-1", "c-1")).toBe(true);
    expect(namesConversation("agy --conversation c-12", "c-1")).toBe(false);
    expect(namesConversation("agy --model c-1", "c-1")).toBe(false);
    expect(namesConversation("agy --conversation", "c-1")).toBe(false);
  });
});

describe("the view on the host's processes", () => {
  const view = hostProcessView();

  test("identity: the start time and the command line of a running process; none for one gone", async () => {
    const proc = await startAgy("c-identity");
    const identity = await view.identity(proc.pid);
    expect(identity?.command).toBe(
      `${process.execPath} ${FAKE_AGY} --input-format stream-json --conversation c-identity`,
    );
    const at = Date.parse(identity?.startedAt ?? "");
    expect(at % 1000).toBe(0);
    expect(Math.abs(Date.now() - at)).toBeLessThan(60_000);
    proc.kill("SIGKILL");
    await proc.exited;
    expect(await view.identity(proc.pid)).toBeUndefined();
  });

  test("othersOf: the processes naming the conversation, but `own` and those of its process group", async () => {
    const leader = await startAgy("c-others", true);
    const other = await startAgy("c-others");
    await startAgy("c-another");
    const all = await view.othersOf("c-others", undefined);
    const byPid = (a: number, b: number): number => a - b;
    expect(all.ok ? all.others.map((o) => o.pid).sort(byPid) : all.why).toEqual(
      [leader.pid, other.pid].sort(byPid),
    );
    const notOwn = await view.othersOf("c-others", leader.pid);
    expect(notOwn.ok ? notOwn.others.map((o) => o.pid) : notOwn.why).toEqual([other.pid]);
    // A body under a shell that did not exec it is in the shell's group.
    const shell = Bun.spawn(
      [
        "/bin/sh",
        "-c",
        '"$0" "$@"; exit $?',
        process.execPath,
        FAKE_AGY,
        "--conversation",
        "c-grouped",
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "ignore", detached: true },
    );
    started.push(shell);
    const reader = shell.stdout.getReader();
    await reader.read();
    reader.releaseLock();
    const grouped = await view.othersOf("c-grouped", shell.pid);
    expect(grouped.ok ? grouped.others : grouped.why).toEqual([]);
    // Seen from outside, both the shell and the body name it.
    const seen = await view.othersOf("c-grouped", undefined);
    expect(seen.ok ? seen.others.length : seen.why).toBe(2);
  });

  test("interrupt: SIGINT to the process group of the process recorded, and no signal to one not recorded so", async () => {
    const proc = await startAgy("c-interrupt", true);
    const identity = await view.identity(proc.pid);
    if (identity === undefined) throw new Error("not read");
    const mark = { pid: proc.pid, started_at: identity.startedAt, command: identity.command };
    expect(
      whyNotSent(await view.interrupt({ ...mark, command: `${identity.command} x` })),
    ).toContain("別のプロセスになっている");
    expect(whyNotSent(await view.interrupt({ pid: proc.pid }))).toContain(
      "起動時刻と引数を記録していない",
    );
    expect(proc.exitCode).toBeNull();
    expect(await view.interrupt(mark)).toEqual({ sent: true });
    // The stand-in exits 1 on SIGINT (A21).
    expect(await proc.exited).toBe(1);
    expect(whyNotSent(await view.interrupt(mark))).toContain("もう居ない");
  });

  test("stopDuplicate: SIGINT to the pid found, once it is still the one found", async () => {
    const proc = await startAgy("c-dup");
    const found = await view.othersOf("c-dup", undefined);
    const other = found.ok ? found.others[0] : undefined;
    if (other === undefined) throw new Error("not found");
    expect(
      whyNotSent(await view.stopDuplicate({ ...other, startedAt: "2000-01-01T00:00:00.000Z" })),
    ).toContain("別のプロセスになっている");
    expect(await view.stopDuplicate(other)).toEqual({ sent: true });
    expect(await proc.exited).toBe(1);
  });

  test("survivor: alive while the process recorded runs, gone once it ended or its pid is another process, unknown when nothing recorded can be compared and the pid is there", async () => {
    const proc = await startAgy("c-survivor");
    const identity = await view.identity(proc.pid);
    if (identity === undefined) throw new Error("not read");
    const mark = { pid: proc.pid, started_at: identity.startedAt, command: identity.command };
    expect(await view.survivor(mark)).toBe("alive");
    expect(await view.survivor({ ...mark, started_at: "2000-01-01T00:00:00.000Z" })).toBe("gone");
    expect(await view.survivor({ pid: proc.pid })).toBe("unknown");
    proc.kill("SIGKILL");
    await proc.exited;
    expect(await view.survivor(mark)).toBe("gone");
    expect(await view.survivor({ pid: proc.pid })).toBe("gone");
  });
});
