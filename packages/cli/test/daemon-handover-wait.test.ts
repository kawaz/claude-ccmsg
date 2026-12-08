// daemon の入れ替わりで、旧 daemon の終了の処理がクライアントの退去待ち
// (waitDaemonGone、約 6 秒) より長い場合の ensureDaemon (DR-0002 §4)。
//
// 何を保証するのか:
//   1. 終了の処理が退去待ちを超えて続く旧い版の daemon (受付済みの launch の完了を
//      待機している) に対し、新しい版のクライアントの ensureDaemon は終了の処理中の
//      旧 daemon を使わず、旧 daemon の終了を待って新しい daemon に接続する。旧 daemon
//      は終了の処理中の hello を拒否し、launch の依頼元には launch の結果が返る
//   2. 終了の処理が待機の上限を超えて続く場合、クライアントは原因 (終了の処理中) と
//      次の行動 (終了後の再実行、daemon.log の確認) を書いたエラーで終わる
//
// 終了の処理を長引かせる手段: launch コマンドを FIFO で止める (テストが FIFO に書き
// 込むまで終わらない)。時間で長さを決めないため、テストは負荷に左右されない。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { LAUNCH_TIMEOUT_SECONDS_MAX, resolvePaths, VERSION } from "@ccmsg/protocol";
import { connectAndHello, ensureDaemon } from "../src/client.ts";
import {
  connect,
  spawnDaemonProc,
  testConfigDir,
  testHomeEnv,
  userConn,
  waitConnectable,
  watchDaemonExit,
} from "../../daemon/test/helpers.ts";
import { writeMockBin } from "../../testkit/src/mock-bin.ts";

const DAEMON_ENTRY = fileURLToPath(new URL("../../daemon/src/index.ts", import.meta.url));
const OLD_VERSION = "0.0.0-old-for-test";

interface Env {
  base: string;
  stateDir: string;
  dataDir: string;
  sock: string;
  log: string;
  /** The launch command's directory: its FIFOs and the root_dirs entry. */
  launchDir: string;
  restoreEnv: () => void;
}

/** The env of this process, which ensureDaemon hands to a daemon it starts,
 * pointed at the test's dirs (version-mismatch.test.ts does the same). */
function setupEnv(): Env {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-ho-"));
  const stateDir = path.join(base, "s");
  const dataDir = path.join(base, "d");
  const launchDir = path.join(base, "l");
  for (const dir of [stateDir, dataDir, launchDir]) fs.mkdirSync(dir);
  const keys = [
    "CCMSG_STATE_DIR",
    "CCMSG_CONFIG_DIR",
    "CCMSG_DATA_DIR",
    "CCMSG_DAEMON_ENTRY",
    "CCMSG_VERSION_OVERRIDE",
    "CCMSG_HTTP_BIND",
    "CCMSG_NETWORK_WATCH",
    "HOME",
    "CLAUDE_CONFIG_DIR",
  ] as const;
  const prev = new Map(keys.map((key) => [key, process.env[key]]));
  const home = testHomeEnv(dataDir);
  Object.assign(process.env, {
    CCMSG_STATE_DIR: stateDir,
    CCMSG_CONFIG_DIR: testConfigDir(dataDir),
    CCMSG_DATA_DIR: dataDir,
    CCMSG_DAEMON_ENTRY: DAEMON_ENTRY,
    // The daemon ensureDaemon starts listens on no port (spawnDaemonProc's default).
    CCMSG_HTTP_BIND: "off",
    CCMSG_NETWORK_WATCH: "off",
    HOME: home.HOME,
    CLAUDE_CONFIG_DIR: home.CLAUDE_CONFIG_DIR,
  });
  // This process is the client of the current version.
  delete process.env.CCMSG_VERSION_OVERRIDE;
  return {
    base,
    stateDir,
    dataDir,
    sock: path.join(stateDir, "daemon.sock"),
    log: path.join(stateDir, "daemon.log"),
    launchDir,
    restoreEnv: () => {
      for (const [key, value] of prev) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

/** The gated launch command (`gatedLauncher`): `started` resolves once it
 * runs, `release` lets it end, and `releaseIfWaiting` does that for a test
 * that ends early (a command that never started is ended by the daemon at
 * launch_timeout_seconds). */
interface Gate {
  readonly started: Promise<void>;
  release(): Promise<void>;
  releaseIfWaiting(): Promise<void>;
}

/** Configure the launch command: it reads its input, writes a line to the
 * FIFO `started` (which the test reads) and waits for a line on the FIFO
 * `gate` (which the test writes). launch_timeout_seconds is the most a
 * configuration takes, so the daemon does not end the command before the
 * test lets it. */
function gatedLauncher(env: Env): Gate {
  const startedFifo = path.join(env.launchDir, "started");
  const gateFifo = path.join(env.launchDir, "gate");
  for (const fifo of [startedFifo, gateFifo]) {
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  }
  const command = writeMockBin(
    path.join(env.launchDir, "gated"),
    `#!/bin/sh\ncat >/dev/null\necho started > ${JSON.stringify(startedFifo)}\n` +
      `read line < ${JSON.stringify(gateFifo)}\n`,
  );
  const configDir = testConfigDir(env.dataDir);
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({
      session_launcher: {
        launch_command: [command],
        root_dirs: [env.launchDir],
        launch_timeout_seconds: LAUNCH_TIMEOUT_SECONDS_MAX,
      },
    }),
  );
  let state: "waiting" | "started" | "released" = "waiting";
  // The FIFO's open waits for the command to open it for writing.
  const started = fs.promises.readFile(startedFifo).then(() => {
    state = "started";
  });
  const release = async (): Promise<void> => {
    state = "released";
    // The open waits for the command's read to open the FIFO.
    await fs.promises.writeFile(gateFifo, "go\n");
  };
  return {
    started,
    release,
    releaseIfWaiting: async () => {
      if (state === "started") await release();
    },
  };
}

/** Resolves once daemon.log has a line matching `pattern`, or with false
 * once `stop` is called first. */
function logged(file: string, pattern: RegExp): { seen: Promise<boolean>; stop: () => void } {
  let stopped = false;
  const seen = (async () => {
    while (!stopped) {
      const log = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      if (pattern.test(log)) return true;
      await Bun.sleep(25);
    }
    return false;
  })();
  return {
    seen,
    stop: () => {
      stopped = true;
    },
  };
}

/** Stop the daemon at env.sock, if one answers, and wait for its process to
 * end (its connection closes). */
async function stopDaemon(env: Env): Promise<void> {
  let watch: { gone: Promise<void> };
  try {
    watch = await watchDaemonExit(env.sock);
  } catch {
    return;
  }
  const c = await connect(env.sock);
  try {
    await c.request({ op: "shutdown" });
  } catch {
    // It may close the connection without replying.
  }
  c.close();
  await watch.gone;
}

describe("ensureDaemon and a daemon whose shutdown outlasts the client's wait", () => {
  let env: Env;
  beforeEach(() => {
    env = setupEnv();
  });
  afterEach(async () => {
    await stopDaemon(env);
    fs.rmSync(env.base, { recursive: true, force: true });
    env.restoreEnv();
  });

  test("the client waits for the old daemon to exit and connects to a new one", async () => {
    const gate = gatedLauncher(env);
    const oldProc = spawnDaemonProc(env.stateDir, env.dataDir, {
      CCMSG_VERSION_OVERRIDE: OLD_VERSION,
    });
    try {
      await waitConnectable(env.sock);
      const asker = await userConn({ sock: env.sock });
      const pong = await asker.requestOk({ op: "ping" });
      expect(pong.version).toBe(OLD_VERSION);
      const oldPid = pong.pid;
      // A launch the old daemon's shutdown waits for (DR-0018 §3.5).
      const launched = asker.request({
        op: "session_launch",
        launch: { cwd: env.launchDir, continue: true },
      });
      await gate.started;

      const refusal = logged(env.log, /hello from .* refused: the daemon is shutting down/);
      const ensured = ensureDaemon(resolvePaths(), { role: "user" });
      // The client's wait for the old daemon to leave (about 6 s) ends while
      // the old daemon still waits for the launch: the old daemon refuses the
      // hello that follows, and the client does not finish against it.
      const first = await Promise.race([
        ensured.then(async (c) => {
          const reached = await c.request({ op: "ping" });
          return reached.ok
            ? `connected to the daemon of pid ${String(reached.pid)}, version ${reached.version}`
            : `connected to a daemon that refused a ping: ${reached.error.msg}`;
        }),
        refusal.seen.then(() => "the stopping daemon refused the hello"),
      ]);
      refusal.stop();
      expect(first).toBe("the stopping daemon refused the hello");

      await gate.release();
      // The launch's asker is answered before the old daemon goes.
      expect((await launched).ok).toBe(true);
      const client = await ensured;
      const now = await client.request({ op: "ping" });
      if (!now.ok) throw new Error(now.error.msg);
      expect(now.version).toBe(VERSION);
      expect(now.pid).not.toBe(oldPid);
      client.close();
      await oldProc.exited;
      expect(oldProc.exitCode).toBe(0);
      asker.close();
    } finally {
      await gate.releaseIfWaiting();
      await oldProc.exited;
    }
  }, 90_000);

  test("past the wait's limit, the client ends with why and what to do", async () => {
    const gate = gatedLauncher(env);
    const proc = spawnDaemonProc(env.stateDir, env.dataDir);
    try {
      await waitConnectable(env.sock);
      const asker = await userConn({ sock: env.sock });
      const launched = asker.request({
        op: "session_launch",
        launch: { cwd: env.launchDir, continue: true },
      });
      await gate.started;
      await asker.requestOk({ op: "shutdown", reason: "test" });
      const paths = resolvePaths();
      let message = "";
      try {
        await connectAndHello(paths, process.env, { role: "user" }, 300);
      } catch (e) {
        message = e instanceof Error ? e.message : String(e);
      }
      expect(message).toContain("the daemon is still shutting down after 0 s");
      expect(message).toContain(paths.log);
      expect(message).toContain("Run the command again once it has exited");
      expect(message).toContain("`ccmsg status` shows its pid");
      await gate.release();
      expect((await launched).ok).toBe(true);
      asker.close();
    } finally {
      await gate.releaseIfWaiting();
      await proc.exited;
    }
  }, 30_000);
});
