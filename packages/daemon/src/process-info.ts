// What the kernel tells of a process: its parent, and when it started. Read
// without starting a command (`ps` is a setuid program a sandboxed session
// cannot run, and a spawn per connection would cost more than the read).
//
// - The parent (DR-0071 §4): a hooks module's pipe is a child of the Claude
//   Code process the module runs in, so the parent of the process at the
//   other end of the pipe's connection is that Claude Code process.
// - The start (DR-0046 §3, DR-0071 §4): a pid is reused once its process
//   ends, so a process is told from an earlier one that had its pid by when
//   it started. process-session.ts takes a `sessions/<pid>.json` as the
//   process's own only when the process started before the record was
//   written.
//
// - macOS: proc_pidinfo(2) with PROC_PIDTBSDINFO through bun:ffi: a
//   `struct proc_bsdinfo` (<sys/proc_info.h>, 136 bytes), whose fourth and
//   fifth uint32 are pbi_pid and pbi_ppid, and whose uint64 at bytes 120 and
//   128 are pbi_start_tvsec and pbi_start_tvusec (the start, as wall-clock
//   time to the microsecond)
// - Linux: /proc/<pid>/stat (proc(5)), read after the command name in
//   parentheses (which may itself hold spaces and parentheses, so the fields
//   are read after the last `)`): the fourth field is the parent, the 22nd
//   the start in clock ticks after the boot. The boot is `btime` of
//   /proc/stat, in whole seconds, so a start read on Linux may be up to a
//   second early; the ticks per second are sysconf(_SC_CLK_TCK).
//
// Verified on macOS 26 (arm64), Bun 1.4.4: a process's own pid gives its
// `process.ppid`; the start of each running Claude Code process was 230 to
// 700 ms before the `startedAt` of its `sessions/<pid>.json` (29 processes
// of two config dirs, Claude Code 2.1.334 to 2.1.345, 2026-12-11), and each
// file's birth time was within 5 ms after its `startedAt`. The start of a
// child is read after the time taken before it was started, on macOS and in
// the oven/bun:1.4.4 image (Linux, glibc).
import * as fs from "node:fs";
import { dlopen, FFIType, ptr } from "bun:ffi";

const PROC_PIDTBSDINFO = 3;
const PROC_BSDINFO_BYTES = 136;
const PBI_PID = 3;
const PBI_PPID = 4;
/** pbi_start_tvsec and pbi_start_tvusec, as uint64 indexes. */
const PBI_START_TVSEC = 15;
const PBI_START_TVUSEC = 16;
/** sysconf(3)'s name for the clock ticks per second, in glibc and musl. */
const SC_CLK_TCK = 2;

const libproc =
  process.platform === "darwin"
    ? dlopen("libSystem.B.dylib", {
        proc_pidinfo: {
          args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
          returns: FFIType.i32,
        },
      })
    : undefined;

/** The clock ticks per second the start in /proc/<pid>/stat counts, or
 * undefined off Linux or when it cannot be read. */
const linuxTicksPerSecond = ((): number | undefined => {
  if (process.platform !== "linux") return undefined;
  try {
    const libc = dlopen("libc.so.6", {
      sysconf: { args: [FFIType.i32], returns: FFIType.i64 },
    });
    const ticks = Number(libc.symbols.sysconf(SC_CLK_TCK));
    libc.close();
    return Number.isSafeInteger(ticks) && ticks > 0 ? ticks : undefined;
  } catch {
    return undefined;
  }
})();

/** The parent of process `pid`, or undefined when it cannot be read (no such
 * process, one of another user, a platform this module does not know). */
export function parentPid(pid: number): number | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (libproc !== undefined) return bsdInfo(pid)?.parent;
  if (process.platform === "linux") return parentOfStat(readStat(pid) ?? "");
  return undefined;
}

/** When process `pid` started, epoch ms in whole ms as `Date.now()` gives
 * them (so a time the process took of itself is not earlier than its start
 * for the fraction of a ms), or undefined when it cannot be read (no such
 * process, one of another user, a platform this module does not know). */
export function processStartedAt(pid: number): number | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (libproc !== undefined) return bsdInfo(pid)?.startedAt;
  if (process.platform === "linux") return startedAtLinux(pid);
  return undefined;
}

function bsdInfo(pid: number): { parent: number | undefined; startedAt: number } | undefined {
  if (libproc === undefined) return undefined;
  const bytes = new ArrayBuffer(PROC_BSDINFO_BYTES);
  const words = new Uint32Array(bytes);
  const written = libproc.symbols.proc_pidinfo(
    pid,
    PROC_PIDTBSDINFO,
    0n,
    ptr(words),
    PROC_BSDINFO_BYTES,
  );
  if (written !== PROC_BSDINFO_BYTES || words[PBI_PID] !== pid) return undefined;
  const parent = words[PBI_PPID];
  const wide = new BigUint64Array(bytes);
  const sec = wide[PBI_START_TVSEC] ?? 0n;
  const usec = wide[PBI_START_TVUSEC] ?? 0n;
  return {
    parent: parent !== undefined && parent > 0 ? parent : undefined,
    startedAt: Number(sec) * 1000 + Math.floor(Number(usec) / 1000),
  };
}

/** The fields of a `/proc/<pid>/stat` line after the command name: the
 * first is the state (the third field of the line). */
function fieldsAfterName(stat: string): string[] {
  return stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/u);
}

/** The parent named by a `/proc/<pid>/stat` line. */
export function parentOfStat(stat: string): number | undefined {
  const parent = Number(fieldsAfterName(stat)[1]);
  return Number.isSafeInteger(parent) && parent > 0 ? parent : undefined;
}

/** The start a `/proc/<pid>/stat` line gives (its 22nd field), in clock
 * ticks after the boot. */
export function startTicksOfStat(stat: string): number | undefined {
  const ticks = Number(fieldsAfterName(stat)[19]);
  return Number.isSafeInteger(ticks) && ticks >= 0 ? ticks : undefined;
}

/** The boot time `/proc/stat` gives (`btime`), epoch seconds. */
export function bootTimeOfStat(stat: string): number | undefined {
  const m = /^btime\s+(\d+)$/mu.exec(stat);
  const seconds = Number(m?.[1]);
  return m !== null && Number.isSafeInteger(seconds) ? seconds : undefined;
}

function readStat(pid: number): string | undefined {
  try {
    return fs.readFileSync(`/proc/${String(pid)}/stat`, "utf8");
  } catch {
    return undefined;
  }
}

function startedAtLinux(pid: number): number | undefined {
  if (linuxTicksPerSecond === undefined) return undefined;
  const ticks = startTicksOfStat(readStat(pid) ?? "");
  if (ticks === undefined) return undefined;
  let boot: number | undefined;
  try {
    boot = bootTimeOfStat(fs.readFileSync("/proc/stat", "utf8"));
  } catch {
    return undefined;
  }
  return boot === undefined
    ? undefined
    : boot * 1000 + Math.floor((ticks * 1000) / linuxTicksPerSecond);
}
