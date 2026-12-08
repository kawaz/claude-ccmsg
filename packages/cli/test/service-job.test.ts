// `ccmsg service run` (runServiceJob): launchd のログイン時のジョブが実行する処理
// (DR-0074 §10)。
//
// - 同じログイン・同じ版以上の daemon が動作中であれば、ログインシェルを実行せず
//   何もしない
// - それ以外では、ログインシェルの環境を取得して daemon を起動する。取得に
//   失敗した場合は launchd の環境のまま起動し、その旨を記録する
// - 記録はジョブの記録 (service.log へ出る標準エラー) にのみ書き、daemon.log
//   には書かない
// - macOS 以外では拒否する
//
// ジョブの環境は引数で渡す。daemon の起動はこのプロセスの ensureDaemon が行う
// ため、daemon の入口 (CCMSG_DAEMON_ENTRY、client.ts の試験用シーム) はこの
// プロセスの環境に置く。platform は darwin として渡し、OS によらず同じ処理を
// 確認する (macOS 以外ではログインを名乗らない daemon と CLI を同じログインと
// 扱う)。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { runServiceJob, type JobDeps } from "../src/service.ts";
import {
  connect,
  testConfigDir,
  testHomeEnv,
  testProcessEnv,
  watchDaemonExit,
} from "../../daemon/test/helpers.ts";
import { writeMockBin } from "../../testkit/src/mock-bin.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";

const DAEMON_ENTRY = fileURLToPath(new URL("../../daemon/src/index.ts", import.meta.url));

interface Setup {
  base: string;
  stateDir: string;
  /** The job's own environment, as launchd gives it with the plist's values. */
  own: Record<string, string>;
  lines: string[];
}

let previousEntry: string | undefined;
let setup: Setup;

beforeEach(() => {
  previousEntry = process.env.CCMSG_DAEMON_ENTRY;
  process.env.CCMSG_DAEMON_ENTRY = DAEMON_ENTRY;
  const base = tmp("ccmsg-job-");
  const stateDir = path.join(base, "s");
  const dataDir = path.join(base, "d");
  fs.mkdirSync(stateDir);
  fs.mkdirSync(dataDir);
  setup = {
    base,
    stateDir,
    own: {
      ...testProcessEnv(),
      ...testHomeEnv(dataDir),
      CCMSG_STATE_DIR: stateDir,
      CCMSG_CONFIG_DIR: testConfigDir(dataDir),
      CCMSG_DATA_DIR: dataDir,
      CCMSG_HTTP_BIND: "off",
      CCMSG_NETWORK_WATCH: "off",
      CCMSG_AGENTS_POLL: "off",
    },
    lines: [],
  };
});

afterEach(async () => {
  // The daemon a test started is stopped, and its end waited for, before the
  // test's temp dirs (its state dir among them) are removed: perTestTmpDir's
  // removal is registered after this.
  const sock = path.join(setup.stateDir, "daemon.sock");
  if (fs.existsSync(sock)) {
    const exit = await watchDaemonExit(sock);
    const c = await connect(sock);
    await c.request({ op: "shutdown" });
    c.close();
    await exit.gone;
  }
  if (previousEntry === undefined) delete process.env.CCMSG_DAEMON_ENTRY;
  else process.env.CCMSG_DAEMON_ENTRY = previousEntry;
});

const tmp = perTestTmpDir();

function depsWith(shell: string, platform: NodeJS.Platform = "darwin"): JobDeps {
  return {
    platform,
    env: { ...setup.own, SHELL: shell },
    limits: { timeoutMs: 10_000, exitWaitMs: 1_000 },
    log: (level, msg) => setup.lines.push(`[${level}] ${msg}`),
  };
}

/** A fake login shell that leaves `<base>/ran` when it runs, then runs `body`.
 * The mark is its 4th argument (loginShellArgs). */
function fakeShell(body: string): string {
  const ran = path.join(setup.base, "ran");
  return writeMockBin(
    path.join(tmp("ccmsg-job-shell-"), "sh"),
    `#!/bin/sh\nmark="$4"\n: > ${JSON.stringify(ran)}\n${body}\n`,
  );
}

function shellRan(): boolean {
  return fs.existsSync(path.join(setup.base, "ran"));
}

function daemonLog(): string {
  try {
    return fs.readFileSync(path.join(setup.stateDir, "daemon.log"), "utf8");
  } catch {
    return "";
  }
}

describe("ccmsg service run", () => {
  // ログインシェルが環境を出力せずに失敗した場合は、launchd の環境のまま
  // daemon を起動し、その旨を警告として記録する。記録は daemon.log に書かない。
  test("a login shell that fails: the daemon starts with launchd's environment, and that is recorded", async () => {
    const out = await runServiceJob(depsWith(fakeShell("exit 1")));
    if (!out.ok) throw new Error(out.error.msg);
    expect([out.started, out.login_shell]).toEqual([true, false]);
    expect(shellRan()).toBe(true);
    expect(
      setup.lines.some((l) => l.startsWith("[warn]") && l.includes("launchd's environment")),
    ).toBe(true);
    const c = await connect(path.join(setup.stateDir, "daemon.sock"));
    const pong = await c.requestOk({ op: "ping" });
    expect(pong.pid).toBe(out.pid);
    c.close();
    expect(daemonLog()).not.toContain("service run");
  });

  // ログインシェルが環境を出力した場合は、その環境で起動する。plist に固定した
  // daemon の場所の変数はログインシェルの値より優先するため、ログインシェルが
  // 別の状態ディレクトリを出力しても、daemon は plist の状態ディレクトリで動作する。
  test("a login shell that prints its environment: the daemon starts in it, the plist's location kept", async () => {
    const elsewhere = path.join(setup.base, "elsewhere");
    const shell = fakeShell(
      `printf '\\0%s\\0FROM_SHELL=1\\0CCMSG_STATE_DIR=${elsewhere}\\0\\0%s-end\\0' "$mark" "$mark"; exit 0`,
    );
    const out = await runServiceJob(depsWith(shell));
    if (!out.ok) throw new Error(out.error.msg);
    expect([out.started, out.login_shell]).toEqual([true, true]);
    expect(setup.lines.some((l) => l.includes("the login shell"))).toBe(true);
    expect(fs.existsSync(path.join(setup.stateDir, "daemon.sock"))).toBe(true);
    expect(fs.existsSync(elsewhere)).toBe(false);
  });

  // 同じログイン・同じ版の daemon が動作中であれば、ログインシェルを実行せず、
  // daemon を入れ替えない (登録の時点の 1 回の実行が動作中の daemon を止めない)。
  test("a daemon of this login and build runs: nothing is done, and no shell is run", async () => {
    const first = await runServiceJob(depsWith(fakeShell("exit 1")));
    if (!first.ok) throw new Error(first.error.msg);
    fs.rmSync(path.join(setup.base, "ran"));
    setup.lines.length = 0;
    const second = await runServiceJob(depsWith(fakeShell("exit 1")));
    if (!second.ok) throw new Error(second.error.msg);
    expect([second.started, second.pid]).toEqual([false, first.pid]);
    expect(shellRan()).toBe(false);
    expect(setup.lines.some((l) => l.includes("nothing to do"))).toBe(true);
  });

  // macOS 以外では、launchd が無いため拒否する (シェルも daemon も起動しない)。
  test("on another OS it is refused", async () => {
    const out = await runServiceJob(depsWith(fakeShell("exit 0"), "linux"));
    expect(out.ok ? "" : out.error.code).toBe("unsupported_platform");
    expect(shellRan()).toBe(false);
  });
});
