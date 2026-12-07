// The parent of a process (DR-0071 §4): a hooks module's pipe is a child of
// the Claude Code process the module runs in, so the parent of the process at
// the other end of the pipe's connection is that Claude Code process. Read
// without starting a command (`ps` is a setuid program a sandboxed session
// cannot run, and a spawn per connection would cost more than the read).
//
// - macOS: proc_pidinfo(2) with PROC_PIDTBSDINFO through bun:ffi: a
//   `struct proc_bsdinfo` (<sys/proc_info.h>, 136 bytes), whose fourth and
//   fifth uint32 are pbi_pid and pbi_ppid
// - Linux: the fourth field of /proc/<pid>/stat, after the command name in
//   parentheses (which may itself hold spaces and parentheses, so the fields
//   are read after the last `)`)
//
// Verified on macOS 26 (arm64), Bun 1.4.4: a process's own pid gives its
// `process.ppid`.
import * as fs from "node:fs";
import { dlopen, FFIType, ptr } from "bun:ffi";

const PROC_PIDTBSDINFO = 3;
const PROC_BSDINFO_BYTES = 136;
const PBI_PID = 3;
const PBI_PPID = 4;

const libproc =
  process.platform === "darwin"
    ? dlopen("libSystem.B.dylib", {
        proc_pidinfo: {
          args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
          returns: FFIType.i32,
        },
      })
    : undefined;

/** The parent of process `pid`, or undefined when it cannot be read (no such
 * process, one of another user, a platform this module does not know). */
export function parentPid(pid: number): number | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (libproc !== undefined) return parentPidDarwin(pid);
  if (process.platform === "linux") return parentPidLinux(pid);
  return undefined;
}

function parentPidDarwin(pid: number): number | undefined {
  if (libproc === undefined) return undefined;
  const info = new Uint32Array(PROC_BSDINFO_BYTES / 4);
  const written = libproc.symbols.proc_pidinfo(
    pid,
    PROC_PIDTBSDINFO,
    0n,
    ptr(info),
    PROC_BSDINFO_BYTES,
  );
  if (written !== PROC_BSDINFO_BYTES || info[PBI_PID] !== pid) return undefined;
  const parent = info[PBI_PPID];
  return parent !== undefined && parent > 0 ? parent : undefined;
}

/** The parent named by a `/proc/<pid>/stat` line. */
export function parentOfStat(stat: string): number | undefined {
  const fields = stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/u);
  const parent = Number(fields[1]);
  return Number.isSafeInteger(parent) && parent > 0 ? parent : undefined;
}

function parentPidLinux(pid: number): number | undefined {
  try {
    return parentOfStat(fs.readFileSync(`/proc/${String(pid)}/stat`, "utf8"));
  } catch {
    return undefined;
  }
}
