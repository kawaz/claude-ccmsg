// Persisted extra allowed Origins (docs/issue/archive/2026-07-12-caddy-origin-allow-persistence.md).
//
// `CCMSG_HTTP_ALLOW_ORIGIN` (env) is lost whenever a client respawns the daemon
// without it, and the tailscale-serve auto-allow only covers proxies tailscale
// itself reports — a reverse proxy the daemon can't introspect (caddy on a
// public hostname) needs an allowance that survives respawns. That allowance
// lives in `<configDir>/allowed-origins.json` (a JSON string[], managed by
// `ccmsg origins add/remove/list`) and is read here with an mtime-gated cache.
//
// Freshness without a watcher: http.ts consults this ONLY when a request's
// Origin failed every other check — the happy path never touches the
// filesystem beyond the first read, and a just-added origin takes effect on
// the very next request (its failing lookup re-stats the file, sees the new
// mtime, reloads). A deleted file, or one that is not a JSON array of strings,
// degrades to "no extra origins" with one log line, never a crash.
import * as fs from "node:fs";
import { AllowedOriginsTextSchema, errorText, parseWith } from "@ccmsg/protocol";

export interface OriginsFile {
  /** current allowed origins; do not mutate (replaced wholesale on reload).
   * Async per DR-0029: every caller sits on the HTTP/WS request path. */
  get(): Promise<Set<string>>;
}

export function createOriginsFile(file: string, log: { warn(msg: string): void }): OriginsFile {
  let cached = new Set<string>();
  let cachedMtimeMs: number | null = null; // null = never successfully statted

  async function reload(): Promise<void> {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(file);
    } catch {
      // missing file = no extra origins (the common case until first `origins add`)
      cached = new Set();
      cachedMtimeMs = null;
      return;
    }
    if (cachedMtimeMs !== null && stat.mtimeMs === cachedMtimeMs) return;
    // Whatever happens, this mtime has been read: broken content is not
    // re-read on every request.
    cachedMtimeMs = stat.mtimeMs;
    let text: string;
    try {
      text = await fs.promises.readFile(file, "utf8");
    } catch (e) {
      log.warn(`allowed-origins: unreadable ${file} (${errorText(e)}) — treating as empty`);
      cached = new Set();
      return;
    }
    const origins = parseWith(AllowedOriginsTextSchema, text);
    if (!origins.ok) {
      log.warn(
        `allowed-origins: ${file} is not a JSON array of origins (${origins.failure.summary}) — treating as empty`,
      );
      cached = new Set();
      return;
    }
    cached = new Set(origins.value);
  }

  return {
    async get() {
      await reload();
      return cached;
    },
  };
}
