// The Claude Code session a process runs, as Claude Code itself records it:
// `<config dir>/sessions/<pid>.json`, in a config dir the daemon reaches. How
// the daemon tells who asks from the process at the other end of a socket,
// rather than from what the asker says (DR-0046 §3, DR-0071 §4).
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { ClaudeSessionFileTextSchema, parseWith } from "@ccmsg/protocol";
import type { AgentsScope } from "./agents.ts";

/** The session process `pid` runs, as its `sessions/<pid>.json` in one of
 * `scope`'s config dirs names it, or why there is none. */
export async function sessionOfProcess(
  scope: AgentsScope,
  pid: number,
): Promise<{ sid: string; configDir: string } | { why: string }> {
  for (const configDir of scope.dirs) {
    let text: string;
    try {
      text = await readFile(path.join(configDir, "sessions", `${String(pid)}.json`), "utf8");
    } catch {
      continue;
    }
    const read = parseWith(ClaudeSessionFileTextSchema, text);
    if (!read.ok || read.value.pid !== pid) continue;
    if (scope.has(configDir, read.value.sessionId)) {
      return { sid: read.value.sessionId, configDir };
    }
  }
  return {
    why: `process ${String(pid)} is not a Claude Code session in a config dir this daemon reaches`,
  };
}
