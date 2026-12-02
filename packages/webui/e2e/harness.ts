// What the webui's real-browser tests (`just e2e`) share: an isolated daemon
// serving the webui, the browsers they run in, and sessions put into the page
// without a Claude Code session behind them.
//
// The daemon is a test daemon (packages/daemon/test/helpers.ts's
// spawnDaemonProc): its state, config and data dirs and its HOME are under the
// run's temp dir, and it listens for HTTP on an ephemeral loopback port. Its
// UNIX sockets are bound in that state dir as it is, however deep: Bun binds
// and connects a path longer than sun_path itself
// (docs/findings/2026-10-18-unix-socket-long-path-bun.md).
//
// The sessions the list shows are written into the daemon's `peers` frames on
// their way to the page (Playwright's WebSocket routing): the daemon itself has
// none, so nothing a test does can reach a session someone is using.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as v from "valibot";
import { jsonText, parseWith, PeerInfoSchema, type PeerInfo } from "@ccmsg/protocol";
import { chromium, webkit, type BrowserType, type Page } from "playwright";
import { shortTmpDir } from "../../testkit/src/tmp.ts";
import { filesViewKey } from "../src/client/files-view-store.ts";
import type { CcmsgConfig } from "../../daemon/src/config.ts";
import {
  daemonLogAfterStart,
  spawnDaemonProc,
  stopTestDaemon,
  testConfigDir,
  testHomeEnv,
  waitConnectable,
  type DaemonCtx,
} from "../../daemon/test/helpers.ts";

/** The browsers every e2e test runs in. */
export const BROWSERS: readonly BrowserType[] = [chromium, webkit];

/** Whether an engine's describe block is left out of this run because the
 * screen is off or locked: `describe.skipIf(skipsEngine(engine))(…)`. */
export { skipsEngine } from "./screen-check.ts";

/** How long one e2e test may take: a browser's first page load includes the
 * daemon's serve-time build of the webui (seconds), far past the preload's
 * default timeout for unit tests. */
export const E2E_TIMEOUT_MS = 60_000;

export interface Webui {
  /** The webui's page, `http://127.0.0.1:<port>/`. */
  url: string;
  /** The daemon's UNIX socket, for a test that says hello to it as a
   * session of its own. */
  sock: string;
  /** The daemon's HOME, under which a test puts a config dir of its own
   * (`<home>/.claude-…`). */
  home: string;
  stop: () => Promise<void>;
}

/** The daemon's line for an HTTP listener (`http listening on 127.0.0.1:<port>`),
 * not the op socket's (`op http listening on /…/http.sock`). */
const HTTP_LISTENING = /\bhttp listening on (\d\S*)/;

/** A test daemon serving the webui on an ephemeral loopback port, for the
 * tests of one file (its `stop` in the file's afterAll, after the browsers
 * have closed). `config` is the daemon's configuration (`config.json`), none
 * when left out. `bind` is the `host:port` it listens on, an ephemeral
 * loopback port when left out; a test gives one when its configuration has
 * to name the port before the daemon starts (a `sandbox_origin_template`).
 * `env` is added to the daemon's environment, for a test that needs a part of
 * the daemon a test daemon leaves off (the process registry's polling). */
export async function startWebui(
  options: { config?: CcmsgConfig; bind?: string; env?: Readonly<Record<string, string>> } = {},
): Promise<Webui> {
  // Playwright's own UNIX sockets (a browser server, its CLI's daemon) go under
  // PWTEST_SOCKETS_DIR, else under the temp dir, and it refuses a dir too deep
  // for sun_path. A launched browser talks over pipes and makes none; a short
  // dir directly under /tmp keeps any it makes within the limit whatever
  // TMPDIR is.
  const playwrightSockets = shortTmpDir("ccmsg-e2e-pw-");
  process.env.PWTEST_SOCKETS_DIR = playwrightSockets;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-e2e-"));
  const stateDir = path.join(base, "state");
  const dataDir = path.join(base, "data");
  fs.mkdirSync(stateDir);
  fs.mkdirSync(dataDir);
  if (options.config !== undefined) {
    const configDir = testConfigDir(dataDir);
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify(options.config));
  }
  const env = {
    CCMSG_HTTP_BIND: options.bind ?? "127.0.0.1:0",
    // No tailscale: the daemon asks it about the bound ports at start.
    CCMSG_TAILSCALE_BIN: "/nonexistent/no-tailscale-for-e2e",
    ...options.env,
  };
  const ctx: DaemonCtx = {
    base,
    stateDir,
    configDir: testConfigDir(dataDir),
    dataDir,
    roomsDir: path.join(dataDir, "rooms"),
    sock: path.join(stateDir, "daemon.sock"),
    proc: spawnDaemonProc(stateDir, dataDir, env),
    env,
  };
  const stop = async (): Promise<void> => {
    // stopTestDaemon also removes `base`.
    await stopTestDaemon(ctx);
    delete process.env.PWTEST_SOCKETS_DIR;
    fs.rmSync(playwrightSockets, { recursive: true, force: true });
  };
  try {
    await waitConnectable(ctx.sock);
    const address = HTTP_LISTENING.exec(await daemonLogAfterStart(ctx))?.[1];
    if (address === undefined) throw new Error("the daemon did not say where it listens for HTTP");
    return { url: `http://${address}/`, sock: ctx.sock, home: testHomeEnv(dataDir).HOME, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** A session in the list: `repo` is `owner/name`, or "" for one with no
 * repository. Each gets its own sid and workspace. */
export function fixturePeers(sessions: readonly { repo: string; ws: string }[]): PeerInfo[] {
  const at = Date.parse("2026-11-21T03:00:00.000Z");
  return sessions.map(({ repo, ws }, i) => {
    const sid = `e2e00000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    const time = new Date(at - i * 60_000).toISOString();
    const cut = repo.lastIndexOf("/");
    const base: PeerInfo = {
      sid,
      cwd: `/e2e/${repo === "" ? sid : repo}/${ws}`,
      connected_at: time,
      last_activity_at: time,
      last_user_input_at: time,
      transcript_path: `/e2e/${sid}.jsonl`,
    };
    if (repo === "") return base;
    const owner = repo.slice(0, cut);
    const name = repo.slice(cut + 1);
    return {
      ...base,
      repository: { host: "github.com", owner, name, url: `https://github.com/${repo}` },
      vcs: { type: "jj", workspace: ws, remotes: [] },
    };
  });
}

/** A line of the daemon's that carries the session list: the `peers` reply
 * and the `ev:"peers"` push. Everything else in the line is kept as is. */
const PeersLineSchema = jsonText(v.looseObject({ peers: v.array(PeerInfoSchema) }));

/** Routes the page's WebSocket to the daemon, adding `peers` to every session
 * list on its way to the page. Call before the page loads the webui. */
export async function routePeers(page: Page, peers: readonly PeerInfo[]): Promise<void> {
  await routeDaemonLines(page, (line) => {
    const read = parseWith(PeersLineSchema, line);
    return read.ok
      ? JSON.stringify({ ...read.value, peers: [...read.value.peers, ...peers] })
      : line;
  });
}

/** Routes the page's WebSocket to the daemon, passing each line the daemon
 * sends through `edit` on its way to the page (what the page sends goes as
 * it is). Call before the page loads the webui. */
export async function routeDaemonLines(page: Page, edit: (line: string) => string): Promise<void> {
  await page.routeWebSocket(/\/ws$/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) =>
      ws.send(typeof message === "string" ? message.split("\n").map(edit).join("\n") : message),
    );
  });
}

/** Puts into the page's localStorage, before the webui's script runs on each
 * load, that `sid`'s Files has its markdown seen in the source (コード), as a
 * person who chose コード there leaves it. Without a choice remembered,
 * markdown opens in the preview. */
export async function rememberMarkdownSource(page: Page, sid: string, path: string): Promise<void> {
  await page.addInitScript(
    ({ key, path }) =>
      localStorage.setItem(
        key,
        JSON.stringify({ path, viewMode: "code", updatedAt: new Date().toISOString() }),
      ),
    { key: filesViewKey(sid), path },
  );
}
