// DR-0002 §4 の client-driven version upgrade 経路の自動テスト。
//
// 何を保証するのか:
//   1. 旧 version を名乗る daemon が常駐しているとき、新 version の client が
//      ensureDaemon 経由で接続すると、旧 daemon が graceful shutdown され新 daemon
//      に差し替わって新 version の hello 応答が返る (= 正常系の upgrade 経路)。
//   2. shutdown 中の daemon が **接続中のクライアント** に `{ev:"restarting", reason:"upgrade"}`
//      を broadcast する (= DR-0002 §4 の restarting 通知契約、sidecar 再接続の起点)。
//   3. version が一致していれば daemon は再起動しない (= 誤爆しない側の輪郭、
//      毎ターン hook の常時 ensure がコストゼロで済むための不変条件)。
//   4. daemon が client より新しい (= client が古い) 場合も daemon は再起動しない
//      (= newer-wins ポリシー、docs/issue/archive/2026-07-10-daemon-version-flapping-on-gradual-rollout.md。
//      gradual rollout 中の新旧混在で降格・昇格の綱引きが起きないための不変条件)。
//   5. protocol の major が違って hello を断る daemon も、ping で版を読んで
//      1. と同じく入れ替えられる。
//
// テスト用シームの根拠 (Design rationale):
// - CCMSG_VERSION_OVERRIDE: 旧 version の実バイナリを別途用意しなくても
//   subprocess に synthetic version を名乗らせるため。version.ts に説明あり。
// - CCMSG_DAEMON_ENTRY: bun test では process.argv[1] が test runner を指すため、
//   client 側 daemonSpawnCmd の自動判定に頼らず daemon entry を明示する。
//   client.ts に説明あり。
// 両者とも本番コードは設定しない env-var で、既存の CCMSG_STATE_DIR 系と同じ形。
// 代替 (module mock / DI パラメータ) は本番シグネチャに test 都合を漏らすため不採用。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION, readRequest, resolvePaths } from "@ccmsg/protocol";
import { ensureDaemon } from "../src/client.ts";
import { ownLogin, readUsersGuiAsid } from "../../daemon/src/login-identity.ts";
import {
  connect,
  spawnDaemonProc,
  testHomeEnv,
  waitConnectable,
  type TestClient,
} from "../../daemon/test/helpers.ts";

const DAEMON_ENTRY = fileURLToPath(new URL("../../daemon/src/index.ts", import.meta.url));
const OLD_VERSION = "0.0.0-old-for-test";
interface Env {
  base: string;
  stateDir: string;
  dataDir: string;
  sock: string;
  pidFile: string;
  restoreEnv: () => void;
}

function setupEnv(): Env {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-vm-"));
  const stateDir = path.join(base, "s");
  const dataDir = path.join(base, "d");
  fs.mkdirSync(stateDir);
  fs.mkdirSync(dataDir);
  // 親プロセス (この test) の env を書き換える理由: ensureDaemon 内 spawnDaemon が
  // 子 daemon に process.env をそのまま渡すため、respawn される新 daemon が
  // temp dir (と testHomeEnv の HOME / Claude config dir) を見るには親側 env に
  // 置く必要がある。テスト終了時に restore する。
  const prev = {
    CCMSG_STATE_DIR: process.env.CCMSG_STATE_DIR,
    CCMSG_CONFIG_DIR: process.env.CCMSG_CONFIG_DIR,
    CCMSG_DATA_DIR: process.env.CCMSG_DATA_DIR,
    CCMSG_DAEMON_ENTRY: process.env.CCMSG_DAEMON_ENTRY,
    CCMSG_VERSION_OVERRIDE: process.env.CCMSG_VERSION_OVERRIDE,
    HOME: process.env.HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  };
  process.env.CCMSG_STATE_DIR = stateDir;
  process.env.CCMSG_CONFIG_DIR = path.join(dataDir, "config");
  process.env.CCMSG_DATA_DIR = dataDir;
  process.env.CCMSG_DAEMON_ENTRY = DAEMON_ENTRY;
  const home = testHomeEnv(dataDir);
  process.env.HOME = home.HOME;
  process.env.CLAUDE_CONFIG_DIR = home.CLAUDE_CONFIG_DIR;
  // 親側で override を設定してはいけない (= 親 = "新 version" client 役)。
  delete process.env.CCMSG_VERSION_OVERRIDE;
  const restoreEnv = (): void => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return {
    base,
    stateDir,
    dataDir,
    sock: path.join(stateDir, "daemon.sock"),
    pidFile: path.join(stateDir, "daemon.pid"),
    restoreEnv,
  };
}

async function cleanup(env: Env): Promise<void> {
  // 残っている daemon を落として temp dir を破棄。テスト失敗時にも呼ぶ。
  try {
    const c = await connect(env.sock);
    await c.request({ op: "shutdown" });
    c.close();
    // shutdown が届き socket が消えるまで少し待つ (poll は helpers 側にあり)
    for (let i = 0; i < 20; i++) {
      if (!fs.existsSync(env.sock)) break;
      await new Promise((r) => setTimeout(r, 25));
    }
  } catch {
    // 既に居ない
  }
  try {
    fs.rmSync(env.base, { recursive: true, force: true });
  } catch {
    // best effort
  }
  env.restoreEnv();
}

function readPid(pidFile: string): number | null {
  try {
    const raw = fs.readFileSync(pidFile, "utf8").trim();
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

describe("DR-0002 §4 version mismatch upgrade", () => {
  let env: Env;
  beforeEach(() => {
    env = setupEnv();
  });
  afterEach(async () => {
    await cleanup(env);
  });

  test("旧 version daemon が新 version client の接続で自動 upgrade される", async () => {
    // 「本テストが検出すべき仕様」: version.ts の実 VERSION と一致しない override
    // でなければ mismatch 経路を通らないので、事前に等しくないことを assert。
    expect(OLD_VERSION).not.toBe(VERSION);

    // 旧 version の daemon を先に立てる (subprocess の env に override を注入)。
    const oldProc = spawnDaemonProc(env.stateDir, env.dataDir, {
      CCMSG_VERSION_OVERRIDE: OLD_VERSION,
    });
    await waitConnectable(env.sock);
    const oldPid = readPid(env.pidFile);
    expect(oldPid).not.toBeNull();

    // 新 version 側の client として ensureDaemon を呼ぶ。
    const paths = resolvePaths();
    const client = await ensureDaemon(paths, {
      role: "session",
      sid: "5a000001-0000-4000-8000-000000000000",
      cwd: "/tmp",
    });

    // ensureDaemon が完了した時点で、繋がっている daemon の version は現行 VERSION
    // でなければならない (= mismatch を検知 → shutdown → respawn が完走した証拠)。
    // ping で version を確認するのが自然 (hello の応答値は ensureDaemon 内部で消費済み)。
    const pong = await client.request({
      op: "ping",
    });
    if (!pong.ok) throw new Error(pong.error.msg);
    expect(pong.version).toBe(VERSION);

    // 旧 daemon プロセスが実際に exit していること (= graceful shutdown が届いた)。
    await oldProc.exited;
    expect(oldProc.exitCode).toBe(0);

    // 新 daemon の PID は旧 PID と別 (= 同一プロセスが version を持ち替えたのではなく
    // 本当に「差し替わった」ことの直接的証拠)。
    const newPid = readPid(env.pidFile);
    expect(newPid).not.toBeNull();
    if (newPid === null) throw new Error("no pid file after the replacement");
    expect(newPid).not.toBe(oldPid);
    expect(pong.pid).toBe(newPid);

    client.close();
  });

  test("hello を断る protocol の major 違いの旧 daemon も、ping で版を読んで入れ替える", async () => {
    // 「何を保証するか」: protocol の major を上げた plugin に更新した直後、
    // 走っている旧 daemon (major 1) は新しい client の hello を拒否する
    // (DR-0002 §4)。ensureDaemon が hello の応答だけで版を読むと、拒否された
    // まま旧 daemon を入れ替えられず、新しい client が全部止まる。hello 不要の
    // ping は旧 daemon も応答する (protocol は名乗らない) ので、そこで版を読んで
    // 入れ替える。major 1 daemon の実バイナリは無いので、hello を拒否し ping に
    // 応答して shutdown で終了する UDS サーバーで代用する。
    const shutdownReasons: Array<string | undefined> = [];
    const oldDaemon = Bun.listen<undefined>({
      unix: env.sock,
      socket: {
        data(socket, chunk) {
          for (const line of new TextDecoder().decode(chunk).split("\n")) {
            if (line.trim() === "") continue;
            const read = readRequest(line);
            if (read.kind !== "request") continue;
            const { op, request_id: requestId } = read.request;
            if (op === "hello") {
              socket.write(
                `${JSON.stringify({
                  ok: false,
                  error: { code: "invalid_args", msg: "protocol: unknown op: [object Object]" },
                  request_id: requestId,
                })}\n`,
              );
            } else if (op === "ping") {
              socket.write(
                `${JSON.stringify({
                  ok: true,
                  pong: true,
                  version: OLD_VERSION,
                  uptime: 1,
                  pid: 1,
                  clients: 1,
                  http: [],
                  httpAllow: [],
                  network: "off",
                  request_id: requestId,
                })}\n`,
              );
            } else if (read.request.op === "shutdown") {
              shutdownReasons.push(read.request.reason);
              oldDaemon.stop(true);
              fs.rmSync(env.sock, { force: true });
            }
          }
        },
        open() {},
        close() {},
        error() {},
      },
    });

    const paths = resolvePaths();
    const client = await ensureDaemon(paths, {
      role: "session",
      sid: "5a000005-0000-4000-8000-000000000000",
      cwd: "/tmp",
    });

    expect(shutdownReasons).toEqual(["upgrade"]);
    const pong = await client.request({ op: "ping" });
    if (!pong.ok) throw new Error(pong.error.msg);
    expect(pong.version).toBe(VERSION);
    client.close();
  });

  test("shutdown 時に接続中クライアントへ restarting 通知が broadcast される", async () => {
    // 「何を保証するか」: DR-0002 §4 の restarting 通知は sidecar 自動再接続の起点。
    // これが飛ばなければ sidecar は shutdown を検知できず、上流仕様に穴が空く。

    const oldProc = spawnDaemonProc(env.stateDir, env.dataDir, {
      CCMSG_VERSION_OVERRIDE: OLD_VERSION,
    });
    await waitConnectable(env.sock);

    // 事前に user role で接続 + subscribe しておく (= 「接続中の他クライアント」役)。
    const watcher: TestClient = await connect(env.sock);
    const helloRes = await watcher.hello({ role: "user" });
    expect(helloRes.ok).toBe(true);
    // subscribe しなくても gracefulShutdown は connections 全部に flush するが、
    // 実運用の sidecar は subscribe 済み前提なのでその条件を再現する。
    await watcher.request({ op: "subscribe" });

    // 別スレッドで restarting event を待つ。ensureDaemon 完了より先に来ることも
    // 後になることもあるので Promise で並行に受ける。
    const restartingSeen = watcher.readEventUntil("restarting");

    // ensureDaemon で upgrade を発動。
    const paths = resolvePaths();
    const client = await ensureDaemon(paths, {
      role: "session",
      sid: "5a000002-0000-4000-8000-000000000000",
      cwd: "/tmp",
    });

    const { ev } = await restartingSeen;
    // 通知 shape: {ev:"restarting", reason:"upgrade"}。reason は shutdown 送信時の
    // reason (= client.ts が "upgrade" 固定で送っている) をそのまま乗せる契約。
    expect(ev.ev).toBe("restarting");
    expect(ev.reason).toBe("upgrade");

    await oldProc.exited;
    watcher.close();
    client.close();
  });

  test("version 一致時は daemon を再起動しない (誤爆しない側の輪郭)", async () => {
    // 「何を保証するか」: 毎ターン hook の常時 ensure が「不必要な再起動を起こさない」
    // ことは DR-0002 §2 の軽量静寂チェック要件そのもの。ここが壊れると全 hook 呼び出し
    // ごとに daemon が生死を繰り返す最悪パターンに陥る。

    // override なしで daemon を起動 (= 現行 VERSION を名乗る)。
    const proc = spawnDaemonProc(env.stateDir, env.dataDir);
    await waitConnectable(env.sock);
    const pidBefore = readPid(env.pidFile);
    expect(pidBefore).not.toBeNull();
    if (pidBefore === null) throw new Error("no pid file for the running daemon");

    const paths = resolvePaths();
    const client = await ensureDaemon(paths, {
      role: "session",
      sid: "5a000003-0000-4000-8000-000000000000",
      cwd: "/tmp",
    });

    // version 一致経路: ping の pid が起動時の PID と同一 = 同一プロセス継続。
    const pong = await client.request({
      op: "ping",
    });
    if (!pong.ok) throw new Error(pong.error.msg);
    expect(pong.version).toBe(VERSION);
    expect(pong.pid).toBe(pidBefore);

    // proc がまだ生きている (= 再起動していない) ことを別経路でも確認: exited は
    // subprocess が終了したときに解決される Promise なので、Promise.race で
    // 短時間タイムアウトさせて「まだ生きている」を実測する。
    const stillAliveMarker = Symbol("alive");
    const raceResult = await Promise.race([
      proc.exited.then(() => "exited" as const),
      new Promise<typeof stillAliveMarker>((res) => setTimeout(() => res(stillAliveMarker), 100)),
    ]);
    expect(raceResult).toBe(stillAliveMarker);

    client.close();
  });

  test("daemon が新しい (client が古い) 場合は再起動しない (newer-wins ポリシー)", async () => {
    // 「何を保証するか」: gradual rollout 中に旧 client が新 daemon へ接続しても、
    // 旧 client 側が「version 不一致」を理由に新 daemon を降格させてはいけない
    // (docs/issue/archive/2026-07-10-daemon-version-flapping-on-gradual-rollout.md)。
    // ここでは「daemon の方が client より新しい」を、実 VERSION より大きい
    // synthetic override ("99.0.0") を daemon に名乗らせることで再現する
    // (client 側はテストプロセスの実 VERSION のままで固定、それより確実に新しい
    // 数字を daemon 側に与えれば compareVersions(VERSION, hello.version) < 0 になる)。
    const FUTURE_VERSION = "99.0.0";
    const proc = spawnDaemonProc(env.stateDir, env.dataDir, {
      CCMSG_VERSION_OVERRIDE: FUTURE_VERSION,
    });
    await waitConnectable(env.sock);
    const pidBefore = readPid(env.pidFile);
    expect(pidBefore).not.toBeNull();
    if (pidBefore === null) throw new Error("no pid file for the running daemon");

    const paths = resolvePaths();
    const client = await ensureDaemon(paths, {
      role: "session",
      sid: "5a000004-0000-4000-8000-000000000000",
      cwd: "/tmp",
    });

    // daemon はそのまま (= 降格されず FUTURE_VERSION を名乗り続け、pid も不変)。
    const pong = await client.request({
      op: "ping",
    });
    if (!pong.ok) throw new Error(pong.error.msg);
    expect(pong.version).toBe(FUTURE_VERSION);
    expect(pong.pid).toBe(pidBefore);

    // proc がまだ生きていることも別経路で確認 (version 一致テストと同じ手法)。
    const stillAliveMarker = Symbol("alive");
    const raceResult = await Promise.race([
      proc.exited.then(() => "exited" as const),
      new Promise<typeof stillAliveMarker>((res) => setTimeout(() => res(stillAliveMarker), 100)),
    ]);
    expect(raceResult).toBe(stillAliveMarker);

    client.close();
  });
});

// DR-0074 §10 の経路 A: daemon が別のログインで動作し、クライアントが現在の
// ログイン (GUI のログイン) に属し、クライアントの版が daemon の版以上の場合に、
// クライアントは `{op:"shutdown", reason:"login"}` で daemon を入れ替える。
// 版の比較 (DR-0002 §4) が先に行われ、版の入れ替えで起動した daemon はクライアント
// のログインに属するため、ログインの入れ替えは重ならない。
//
// テスト用シームの根拠 (Design rationale): CCMSG_LOGIN_OVERRIDE は、ログアウト
// せずに daemon に別のログインを名乗らせるため (login-identity.ts に説明あり)。
// クライアントの「現在のログイン」は実物の launchctl で読むため、試験のプロセスが
// GUI のログインに属する macOS でのみ実行する (遠隔接続の端末などから実行した
// 場合は、クライアントが現在のログインでないため入れ替えが起きない)。
const ownForTest = ownLogin();
const guiForTest = process.platform === "darwin" ? await readUsersGuiAsid() : undefined;
const inGuiLogin =
  ownForTest !== undefined && guiForTest?.state === "known" && guiForTest.asid === ownForTest.asid;

describe.skipIf(!inGuiLogin)("DR-0074 §10 経路 A (ログインの入れ替え)", () => {
  let env: Env;
  beforeEach(() => {
    env = setupEnv();
  });
  afterEach(async () => {
    await cleanup(env);
  });

  /** 試験のプロセスと別のログイン (asid が 1 つ異なる)。 */
  function other(): { bootsessionuuid: string; asid: number } {
    if (ownForTest === undefined) throw new Error("no own login");
    return { ...ownForTest, asid: ownForTest.asid + 1 };
  }
  /** daemon に other() を名乗らせる CCMSG_LOGIN_OVERRIDE の値。 */
  function otherLogin(): string {
    return JSON.stringify(other());
  }

  function shutdownLines(): string[] {
    return fs
      .readFileSync(path.join(env.stateDir, "daemon.log"), "utf8")
      .split("\n")
      .filter((text) => text.includes("graceful shutdown ("));
  }

  test("別のログインの同じ版の daemon は、現在のログインのクライアントが入れ替える", async () => {
    const oldProc = spawnDaemonProc(env.stateDir, env.dataDir, {
      CCMSG_LOGIN_OVERRIDE: otherLogin(),
    });
    await waitConnectable(env.sock);
    const oldPid = readPid(env.pidFile);
    // 入れ替えの前から接続しているクライアントには restarting (login) が届く。
    const watcher = await connect(env.sock);
    await watcher.hello({ role: "user" });
    await watcher.requestOk({ op: "subscribe" });

    const client = await ensureDaemon(resolvePaths(), { role: "user" });
    const pong = await client.request({ op: "ping" });
    if (!pong.ok) throw new Error(pong.error.msg);
    expect(pong.login).toEqual(ownForTest);
    expect(pong.pid).not.toBe(oldPid);
    const restarting = await watcher.readEventUntil("restarting");
    expect(restarting.ev.reason).toBe("login");
    await oldProc.exited;
    expect(oldProc.exitCode).toBe(0);
    expect(shutdownLines().map((text) => text.slice(text.indexOf("graceful")))).toEqual([
      "graceful shutdown (login)",
    ]);
    watcher.close();
    client.close();
  });

  test("別のログインでも、daemon の方が新しい版なら入れ替えない (交互の入れ替えを防ぐ)", async () => {
    const proc = spawnDaemonProc(env.stateDir, env.dataDir, {
      CCMSG_LOGIN_OVERRIDE: otherLogin(),
      CCMSG_VERSION_OVERRIDE: "99.0.0",
    });
    await waitConnectable(env.sock);
    const pidBefore = readPid(env.pidFile);
    if (pidBefore === null) throw new Error("no pid file for the running daemon");
    const client = await ensureDaemon(resolvePaths(), { role: "user" });
    const pong = await client.request({ op: "ping" });
    if (!pong.ok) throw new Error(pong.error.msg);
    expect(pong.pid).toBe(pidBefore);
    expect(pong.version).toBe("99.0.0");
    expect(pong.login).toEqual(other());
    expect(shutdownLines()).toEqual([]);
    client.close();
    expect(proc.exitCode).toBeNull();
  });

  test("旧い版かつ別のログインの daemon は、版の入れ替えの 1 回で現在のログインになる", async () => {
    const oldProc = spawnDaemonProc(env.stateDir, env.dataDir, {
      CCMSG_LOGIN_OVERRIDE: otherLogin(),
      CCMSG_VERSION_OVERRIDE: OLD_VERSION,
    });
    await waitConnectable(env.sock);
    const client = await ensureDaemon(resolvePaths(), { role: "user" });
    const pong = await client.request({ op: "ping" });
    if (!pong.ok) throw new Error(pong.error.msg);
    expect(pong.version).toBe(VERSION);
    expect(pong.login).toEqual(ownForTest);
    await oldProc.exited;
    expect(shutdownLines().map((text) => text.slice(text.indexOf("graceful")))).toEqual([
      "graceful shutdown (upgrade)",
    ]);
    client.close();
  });
});
