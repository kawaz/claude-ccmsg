// The Claude Code session a process runs, as Claude Code itself records it:
// `<config dir>/sessions/<pid>.json`, in a config dir the daemon reaches. How
// the daemon tells who asks from the process at the other end of a socket,
// rather than from what the asker says (DR-0046 §3, DR-0071 §4).
//
// A record outlives its process when the process ends without removing it,
// and the pid is then given to another process. So a record is the
// process's own only when the process started before the record was
// written: Claude Code writes `startedAt` as its process starts (a few
// hundred ms after the kernel's start, process-info.ts) and keeps it through
// the rewrites of the file. A record when the order cannot be told (no
// `startedAt`, the start not read) is not used either, as a pid or a parent
// that cannot be read is not.
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { ClaudeSessionFileTextSchema, parseWith } from "@ccmsg/protocol";
import type { AgentsScope } from "./agents.ts";
import { processStartedAt } from "./process-info.ts";

/** The session process `pid` runs, as its own `sessions/<pid>.json` in one
 * of `scope`'s config dirs names it, with the start the record says
 * (`startedAt`, what the agents poll's rows carry), or why there is none. */
export async function sessionOfProcess(
  scope: AgentsScope,
  pid: number,
): Promise<{ sid: string; configDir: string; startedAt: number } | { why: string }> {
  const file = `sessions/${String(pid)}.json`;
  let refused: string | undefined;
  let started: number | undefined;
  for (const configDir of scope.dirs) {
    let text: string;
    try {
      text = await readFile(path.join(configDir, file), "utf8");
    } catch {
      continue;
    }
    const read = parseWith(ClaudeSessionFileTextSchema, text);
    if (!read.ok || read.value.pid !== pid) continue;
    if (!scope.has(configDir, read.value.sessionId)) continue;
    const written = read.value.startedAt;
    if (written === undefined) {
      refused ??= `process ${String(pid)}'s ${file} does not say when it was written (startedAt)`;
      continue;
    }
    started ??= processStartedAt(pid);
    if (started === undefined) {
      refused ??= `the start of process ${String(pid)} cannot be read`;
      continue;
    }
    if (started > written) {
      refused ??= `process ${String(pid)} started after its ${file} was written: the record is of an earlier process that had the pid`;
      continue;
    }
    return { sid: read.value.sessionId, configDir, startedAt: written };
  }
  return {
    why:
      refused ??
      `process ${String(pid)} is not a Claude Code session in a config dir this daemon reaches`,
  };
}
