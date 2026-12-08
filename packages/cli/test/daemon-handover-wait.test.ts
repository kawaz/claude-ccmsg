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
//   3. protocol の major が違う旧 daemon (hello を断り、ping で版を読ませる) の入れ替え
//      でも、終了の処理中の hello の拒否を受けたクライアントは旧 daemon の終了を待ち、
//      新しい daemon に接続する
//   いずれも、待機を開始した時点で呼び出し側の通知先に 1 行を渡す。テストはそれを
//   拒否を受け取った同期点として使う
//   4. CLI のコマンドはその 1 行を標準エラー出力に書き、標準出力には従来どおり JSON
//      のみを書く
//   5. `ccmsg daemon stop` は、終了の処理が退去待ちを超える daemon の終了を待機し
//      (待機の開始を標準エラー出力に 1 行で通知する)、終了を確認した後に限り
//      `stopped: true` を出力する
//   6. 待機の上限を超えた場合、`daemon stop` は `stopped: true` と報告せず、終了の
//      処理中であること・待機の上限・次の行動を書いた ok: false の結果を返す
//   7. `ccmsg daemon start` は、終了の処理中の daemon を稼働中 (`started: false`) と
//      報告せず、ensureDaemon と同じく終了を待機して後継を起動し、`started: true` と
//      後継の pid を出力する
//
// 終了の処理を長引かせる手段: launch コマンドを FIFO で止める (テストが FIFO に書き
// 込むまで終わらない)。時間で長さを決めないため、テストは負荷に左右されない。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import {
  jsonText,
  LAUNCH_TIMEOUT_SECONDS_MAX,
  parseWith,
  PROTOCOL_VERSION,
  readRequest,
  resolvePaths,
  VERSION,
} from "@ccmsg/protocol";
import { connectAndHello, ensureDaemon, stopRunningDaemon } from "../src/client.ts";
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
import { CliStatusSchema, printed } from "./cli-output.ts";
import { CLI } from "./run-cli.ts";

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

/** A DaemonWaitNotice whose `told` resolves with the first line it is
 * given: the point at which the client has been refused as the daemon shuts
 * down and starts to wait. */
function noticeCatcher(): { notice: (line: string) => void; told: Promise<string> } {
  let tell = (_line: string): void => {};
  const told = new Promise<string>((resolve) => {
    tell = resolve;
  });
  return { notice: (line) => tell(line), told };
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

      const waiting = noticeCatcher();
      const ensured = ensureDaemon(resolvePaths(), { role: "user" }, process.env, waiting.notice);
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
        waiting.told.then(() => "the stopping daemon refused the hello"),
      ]);
      expect(first).toBe("the stopping daemon refused the hello");
      expect(await waiting.told).toBe(
        `ccmsg: the daemon is shutting down; waiting up to 120 s for it to exit before connecting again (see ${env.log})`,
      );
      expect(fs.readFileSync(env.log, "utf8")).toContain(
        "hello from user refused: the daemon is shutting down",
      );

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
        await connectAndHello(paths, process.env, { role: "user" }, () => {}, 300);
      } catch (e) {
        message = e instanceof Error ? e.message : String(e);
      }
      // The wait's limit in whole seconds (0 for the test's 300 ms), why, where
      // to look and what to do.
      expect(message).toMatch(
        new RegExp(
          "^ccmsg: the daemon is still shutting down after \\d+ s: it may be waiting for " +
            "session launches or agy runs it took before the shutdown \\(see (.+)\\)\\. " +
            "Run the command again once it has exited; if it does not exit, " +
            "`ccmsg status` shows its pid to stop\\.$",
        ),
      );
      expect(message).toContain(`(see ${paths.log})`);
      await gate.release();
      expect((await launched).ok).toBe(true);
      asker.close();
    } finally {
      await gate.releaseIfWaiting();
      await proc.exited;
    }
  }, 30_000);

  test("a client of another major waits for the old daemon's exit after reading its version by ping", async () => {
    // A daemon of another major refuses this client's hello (bad_request) and
    // answers a ping, so the client reads its version there and replaces it
    // (version-mismatch.test.ts). Once it shuts down, its refusal says so
    // (daemon_shutting_down, hello-during-shutdown.test.ts), and the client
    // waits for its exit. No daemon of another major is at hand: a UDS server
    // answers as one, its exit being the test's release.
    const oldMajor = { major: PROTOCOL_VERSION.major - 1, minor: 0 };
    let stopping = false;
    const ops: string[] = [];
    const sockets = new Set<Bun.Socket<undefined>>();
    const reply = (socket: Bun.Socket<undefined>, body: object): void => {
      socket.write(`${JSON.stringify(body)}\n`);
    };
    const oldDaemon = Bun.listen<undefined>({
      unix: env.sock,
      socket: {
        open(socket) {
          sockets.add(socket);
        },
        data(socket, chunk) {
          for (const line of new TextDecoder().decode(chunk).split("\n")) {
            if (line.trim() === "") continue;
            const read = readRequest(line);
            if (read.kind !== "request") continue;
            const { request_id: requestId } = read.request;
            ops.push(`${read.request.op}${stopping ? " (stopping)" : ""}`);
            if (read.request.op === "hello") {
              reply(socket, {
                ok: false,
                error: stopping
                  ? {
                      code: "daemon_shutting_down",
                      msg: "the daemon is shutting down; run the command again once it has exited",
                    }
                  : {
                      code: "bad_request",
                      msg: "client speaks protocol 2.x, this daemon speaks 1.0",
                    },
                request_id: requestId,
              });
            } else if (read.request.op === "ping") {
              reply(socket, {
                ok: true,
                pong: true,
                version: OLD_VERSION,
                protocol: oldMajor,
                uptime: 1,
                pid: 1,
                clients: 1,
                http: [],
                httpAllow: [],
                network: "off",
                request_id: requestId,
              });
            } else if (read.request.op === "shutdown") {
              stopping = true;
              reply(socket, { ok: true, stopping: true, request_id: requestId });
            }
          }
        },
        close(socket) {
          sockets.delete(socket);
        },
        error() {},
      },
    });
    let exited = false;
    /** The old daemon's exit: its socket stops answering and its connections close. */
    const exit = (): void => {
      if (exited) return;
      exited = true;
      oldDaemon.stop(true);
      for (const socket of sockets) socket.end();
    };
    try {
      const waiting = noticeCatcher();
      const ensured = ensureDaemon(resolvePaths(), { role: "user" }, process.env, waiting.notice);
      const first = await Promise.race([
        ensured.then(
          () => "connected to a daemon",
          () => "ensureDaemon failed",
        ),
        waiting.told.then(() => "the stopping daemon refused the hello"),
      ]);
      expect(first).toBe("the stopping daemon refused the hello");
      exit();
      const client = await ensured;
      const pong = await client.request({ op: "ping" });
      if (!pong.ok) throw new Error(pong.error.msg);
      expect(pong.version).toBe(VERSION);
      client.close();
      // Its hello refused for its major, its version read by ping, then the
      // shutdown, and the hellos refused while it shut down.
      expect(ops.slice(0, 3)).toEqual(["hello", "ping", "shutdown"]);
      expect(ops.slice(3).length).toBeGreaterThan(0);
      expect(ops.slice(3).every((op) => op === "hello (stopping)")).toBe(true);
    } finally {
      exit();
    }
  }, 60_000);

  test("the CLI tells the wait on standard error and keeps standard output its JSON", async () => {
    const gate = gatedLauncher(env);
    const proc = spawnDaemonProc(env.stateDir, env.dataDir);
    let cli: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
    try {
      await waitConnectable(env.sock);
      const asker = await userConn({ sock: env.sock });
      const launched = asker.request({
        op: "session_launch",
        launch: { cwd: env.launchDir, continue: true },
      });
      await gate.started;
      await asker.requestOk({ op: "shutdown", reason: "test" });
      // This process's environment points at the test's dirs (setupEnv).
      cli = Bun.spawn([process.execPath, CLI, "peers"], {
        env: process.env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = new Response(cli.stdout).text();
      // Standard error up to the line that says the wait began.
      const reader = cli.stderr.getReader();
      const decoder = new TextDecoder();
      let err = "";
      while (!err.includes("\n")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        err += decoder.decode(chunk.value, { stream: true });
      }
      expect(err).toBe(
        `ccmsg: the daemon is shutting down; waiting up to 120 s for it to exit before connecting again (see ${env.log})\n`,
      );
      await gate.release();
      expect((await launched).ok).toBe(true);
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        err += decoder.decode(chunk.value, { stream: true });
      }
      expect(await cli.exited).toBe(0);
      // Nothing more on standard error, and standard output is the JSON alone.
      expect(err.split("\n").filter((line) => line !== "")).toHaveLength(1);
      const peers = parseWith(
        jsonText(v.object({ ok: v.literal(true), peers: v.array(v.object({})) })),
        (await out).trim(),
      );
      expect(peers.ok).toBe(true);
      asker.close();
    } finally {
      await gate.releaseIfWaiting();
      cli?.kill();
      await proc.exited;
    }
  }, 90_000);
});

/** `ccmsg <args>` run with this process's environment (setupEnv points it at
 * the test's dirs): its standard output, whole once it exits, and its
 * standard error read in two parts. */
interface WatchedCli {
  readonly proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  readonly out: Promise<string>;
  /** Standard error up to its first newline, or what came before it closed
   * ("" when the command wrote nothing there). */
  firstErrLine(): Promise<string>;
  /** Standard error after what firstErrLine read, to its end. */
  restOfErr(): Promise<string>;
  /** firstErrLine, or, when the command wrote nothing there, what it printed
   * on exit: an assertion on the line then shows what the command said. */
  toldOrPrinted(): Promise<string>;
}

function watchedCli(args: readonly string[]): WatchedCli {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    env: process.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = new Response(proc.stdout).text();
  const reader = proc.stderr.getReader();
  const decoder = new TextDecoder();
  let err = "";
  const firstErrLine = async (): Promise<string> => {
    while (!err.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      err += decoder.decode(chunk.value, { stream: true });
    }
    return err;
  };
  return {
    proc,
    out,
    firstErrLine,
    restOfErr: async () => {
      const before = err.length;
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        err += decoder.decode(chunk.value, { stream: true });
      }
      return err.slice(before);
    },
    toldOrPrinted: async () => {
      const told = await firstErrLine();
      if (told !== "") return told;
      return `exited ${String(await proc.exited)} without a line on standard error, printing ${await out}`;
    },
  };
}

describe("daemon stop and daemon start against a daemon whose shutdown outlasts the client's wait", () => {
  let env: Env;
  beforeEach(() => {
    env = setupEnv();
  });
  afterEach(async () => {
    await stopDaemon(env);
    fs.rmSync(env.base, { recursive: true, force: true });
    env.restoreEnv();
  });

  test("daemon stop waits for the daemon to exit and says stopped only then", async () => {
    const gate = gatedLauncher(env);
    const proc = spawnDaemonProc(env.stateDir, env.dataDir);
    let cli: WatchedCli | undefined;
    try {
      await waitConnectable(env.sock);
      const asker = await userConn({ sock: env.sock });
      // A launch the daemon's shutdown waits for (DR-0018 §3.5).
      const launched = asker.request({
        op: "session_launch",
        launch: { cwd: env.launchDir, continue: true },
      });
      await gate.started;
      cli = watchedCli(["daemon", "stop"]);
      // The stop's wait for the daemon to leave (about 6 s) ends while the
      // daemon still waits for the launch: the stop says on standard error
      // that it goes on waiting, and has not finished.
      expect(await cli.toldOrPrinted()).toBe(
        `ccmsg: the daemon is shutting down; waiting up to 120 s for it to exit (see ${env.log})\n`,
      );
      expect(proc.exitCode).toBeNull();

      await gate.release();
      expect((await launched).ok).toBe(true);
      expect(await cli.restOfErr()).toBe("");
      expect(await cli.proc.exited).toBe(0);
      expect(printed(CliStatusSchema, (await cli.out).trim())).toEqual({ ok: true, stopped: true });
      expect(await proc.exited).toBe(0);
      asker.close();
    } finally {
      await gate.releaseIfWaiting();
      cli?.proc.kill();
      await proc.exited;
    }
  }, 90_000);

  test("past the wait's limit, daemon stop does not say stopped and says why and what to do", async () => {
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
      const paths = resolvePaths();
      const waiting = noticeCatcher();
      const result = await stopRunningDaemon(paths, waiting.notice, 300);
      expect(await waiting.told).toBe(
        `ccmsg: the daemon is shutting down; waiting up to 0 s for it to exit (see ${paths.log})`,
      );
      // The wait's limit in whole seconds (0 for the test's 300 ms), why,
      // where to look and what to do.
      expect(result).toEqual({
        ok: false,
        stopped: false,
        error: {
          code: "daemon_shutting_down",
          msg:
            "ccmsg daemon stop: the daemon is still shutting down after 0 s: it may be waiting for " +
            `session launches or agy runs it took before the shutdown (see ${paths.log}). ` +
            "It exits once they end: run `ccmsg daemon stop` again to wait for it; " +
            "if it does not exit, `ccmsg status` shows its pid to stop.",
        },
      });
      expect(proc.exitCode).toBeNull();
      await gate.release();
      expect((await launched).ok).toBe(true);
      expect(await proc.exited).toBe(0);
      asker.close();
    } finally {
      await gate.releaseIfWaiting();
      await proc.exited;
    }
  }, 30_000);

  test("daemon start waits for a daemon shutting down and starts the next one", async () => {
    const gate = gatedLauncher(env);
    const proc = spawnDaemonProc(env.stateDir, env.dataDir);
    let cli: WatchedCli | undefined;
    try {
      await waitConnectable(env.sock);
      const asker = await userConn({ sock: env.sock });
      const oldPid = (await asker.requestOk({ op: "ping" })).pid;
      const launched = asker.request({
        op: "session_launch",
        launch: { cwd: env.launchDir, continue: true },
      });
      await gate.started;
      await asker.requestOk({ op: "shutdown", reason: "test" });
      cli = watchedCli(["daemon", "start"]);
      // The daemon answers a ping while it shuts down; the start does not take
      // that for a running daemon, and waits as ensureDaemon does.
      expect(await cli.toldOrPrinted()).toBe(
        `ccmsg: the daemon is shutting down; waiting up to 120 s for it to exit before connecting again (see ${env.log})\n`,
      );

      await gate.release();
      expect((await launched).ok).toBe(true);
      expect(await cli.restOfErr()).toBe("");
      expect(await cli.proc.exited).toBe(0);
      const started = printed(CliStatusSchema, (await cli.out).trim());
      expect(started.ok).toBe(true);
      expect(started.running).toBe(true);
      expect(started.started).toBe(true);
      expect(started.version).toBe(VERSION);
      expect(started.pid).not.toBe(oldPid);
      expect(await proc.exited).toBe(0);
      asker.close();
    } finally {
      await gate.releaseIfWaiting();
      cli?.proc.kill();
      await proc.exited;
    }
  }, 90_000);
});
