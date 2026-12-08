// `ccmsg service`: ログイン時に launchd で daemon を起動するジョブの登録と、
// ジョブが実行する処理 (DR-0074 §10、DR-0002 §2)。
//
// - plist: `RunAtLoad` を真、`KeepAlive` を設定しない (版の入れ替えはクライアント
//   が行い、launchd に daemon を常駐させない)。ジョブは PATH ランチャー経由で
//   `ccmsg service run` を実行し、登録したシェルの CLAUDE_CONFIG_DIR と、
//   daemon のファイルの場所を決める環境変数 (PATH_ENV_KEYS) を固定する
// - ジョブはログインシェル (`$SHELL -lic`) の環境を 1 回読み、その環境で daemon
//   を起動する。シェルの出力は印で区切って読み、設定ファイルが出力する他の
//   文字列と区別する。時間内に完了しない・失敗した場合は launchd の環境のまま
//   起動する
// - macOS 以外では、原因と対処を記載したエラーを返す
// - クライアントは、daemon のログインが自分と異なり、自分が現在のログインの
//   場合にのみ daemon を入れ替える (経路 A)
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { PATH_ENV_KEYS, resolvePaths } from "@ccmsg/protocol";
import { replacesDaemonForLogin } from "../src/client.ts";
import {
  envFromShellOutput,
  findLauncher,
  jobEnvironment,
  jobSpecOf,
  LAUNCHER_MARKER,
  launchAgentPlist,
  loginShellArgs,
  plistPathOf,
  readJobState,
  readLoginShellEnv,
  registerService,
  serviceStatus,
  unregisterService,
  type Launchctl,
  type LaunchctlRun,
  type ServiceDeps,
} from "../src/service.ts";
import { writeMockBin } from "../../testkit/src/mock-bin.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";
import { runCli } from "./run-cli.ts";

const tmp = perTestTmpDir();
const LABEL = "com.github.kawaz.claude-ccmsg.test";
/** The shell's limits in these tests: room for a slow machine. */
const LIMITS = { timeoutMs: 10_000, exitWaitMs: 1_000 };

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** End the process whose pid `file` holds, when the file is there. */
function killPidIn(file: string): void {
  let pid: number;
  try {
    pid = Number(fs.readFileSync(file, "utf8").trim());
  } catch {
    return;
  }
  if (pid > 0 && isAlive(pid)) process.kill(pid, "SIGKILL");
}

/** Wait until `done` holds, reading after each turn of 5 ms. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(done()).toBe(true);
}

/** `dir` に PATH ランチャー (2 行目が印の行のファイル) を置き、そのパスを返す。 */
function placeLauncher(dir: string): string {
  const file = path.join(dir, "ccmsg");
  fs.writeFileSync(file, `#!/bin/sh\n${LAUNCHER_MARKER}\n`, { mode: 0o755 });
  return file;
}

/** jq と bun を `/opt/x/bin` で見つける which。 */
const whichBoth = (command: string): string | null =>
  command === "jq" || command === "bun" ? `/opt/x/bin/${command}` : null;

describe("launchAgentPlist", () => {
  // plist はログイン時に 1 回実行するジョブ: RunAtLoad を真とし、KeepAlive を
  // 持たない。daemon は detached で自分のプロセスグループを持つが、ジョブの
  // 終了で launchd が子を終了させないよう AbandonProcessGroup を真にする。
  // ProcessType を Interactive とし、launchd が既定で適用する CPU・I/O の制限
  // を避ける。
  // 環境変数は鍵の順に並べ、同じ内容なら同じ文字列になる (再登録の比較)。
  // XML の特殊文字はエスケープする。
  test("a job run once at load, not kept alive, its environment in key order", () => {
    const xml = launchAgentPlist({
      label: LABEL,
      programArguments: ["/u/bin/ccmsg", "service", "run"],
      environment: { PATH: "/a:/b", CLAUDE_CONFIG_DIR: "/c <&> d" },
      logPath: "/s/service.log",
    });
    expect(xml).toContain(`<key>Label</key><string>${LABEL}</string>`);
    expect(xml).toContain("<key>RunAtLoad</key><true/>");
    expect(xml).toContain("<key>AbandonProcessGroup</key><true/>");
    expect(xml).toContain("<key>ProcessType</key><string>Interactive</string>");
    expect(xml).not.toContain("KeepAlive");
    expect(xml).toContain("<string>/u/bin/ccmsg</string>");
    expect(xml).toContain("<string>/c &lt;&amp;&gt; d</string>");
    expect(xml.indexOf("CLAUDE_CONFIG_DIR")).toBeLessThan(xml.indexOf("<key>PATH</key>"));
    expect(xml).toContain("<key>StandardErrorPath</key><string>/s/service.log</string>");
  });

  // macOS の plutil が plist として受け付ける形であること。
  test.skipIf(process.platform !== "darwin")("plutil reads it", () => {
    const dir = tmp("ccmsg-plist-");
    const file = path.join(dir, "job.plist");
    fs.writeFileSync(
      file,
      launchAgentPlist({
        label: LABEL,
        programArguments: ["/u/bin/ccmsg", "service", "run"],
        environment: { PATH: "/a", X: "a&b" },
        logPath: "/s/service.log",
      }),
    );
    const lint = Bun.spawnSync(["/usr/bin/plutil", "-lint", file], { stdout: "pipe" });
    expect(lint.exitCode).toBe(0);
  });
});

describe("jobSpecOf: what register writes for this shell", () => {
  // ジョブは PATH 上の PATH ランチャーを実行する (plugin の更新でパスが変わら
  // ないため)。PATH には、ランチャーが実行する jq と bun のディレクトリと基本の
  // コマンドのディレクトリのみを重複なく記載する (登録のたびに長くならない)。
  // CLAUDE_CONFIG_DIR と PATH_ENV_KEYS は、このシェルに値がある場合のみ記載する
  // (値の無い変数を記載しないことで「無い」状態を固定する)。
  test("the launcher on PATH, a short PATH, and this shell's location variables", () => {
    const dir = tmp("ccmsg-launcher-");
    const other = tmp("ccmsg-other-");
    fs.writeFileSync(path.join(other, "ccmsg"), "#!/bin/sh\n# something else\n");
    const launcher = placeLauncher(dir);
    const job = jobSpecOf(
      {
        PATH: `${other}:${dir}:/usr/bin`,
        CLAUDE_CONFIG_DIR: "/h/.claude-x",
        CCMSG_STATE_DIR: "/st",
        XDG_CONFIG_HOME: "/xc",
        XDG_DATA_HOME: "",
        UNRELATED: "u",
      },
      LABEL,
      whichBoth,
    );
    if (!job.ok) throw new Error(job.error.msg);
    expect(job.spec.programArguments).toEqual([launcher, "service", "run"]);
    expect(job.spec.environment).toEqual({
      PATH: "/opt/x/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      CLAUDE_CONFIG_DIR: "/h/.claude-x",
      CCMSG_STATE_DIR: "/st",
      XDG_CONFIG_HOME: "/xc",
    });
    expect(job.spec.logPath).toBe("/st/service.log");
  });

  // PATH ランチャーが無い場合は、原因 (ジョブが経由する安定したパスが無い) と
  // 対処 (just install-launcher) を記載したエラーにする。
  test("no launcher on PATH is refused with how to install it", () => {
    const job = jobSpecOf({ PATH: tmp("ccmsg-empty-") }, LABEL, whichBoth);
    expect(job.ok).toBe(false);
    if (job.ok) return;
    expect(job.error.code).toBe("launcher_not_found");
    expect(job.error.msg).toContain("just install-launcher");
  });

  // ランチャーが実行する jq か bun が無い場合も、名前と対処を記載したエラーにする。
  test("no jq or bun on PATH is refused naming it", () => {
    const dir = tmp("ccmsg-launcher-");
    placeLauncher(dir);
    const job = jobSpecOf({ PATH: dir }, LABEL, (c) => (c === "bun" ? "/b/bun" : null));
    expect(job.ok ? "" : job.error.msg).toContain("jq is not on PATH");
  });

  // PATH_ENV_KEYS は resolvePaths が読む変数と一致する: resolvePaths が環境から
  // 読んだ変数の名前を記録し、一覧と集合として等しいことを確認する (一覧に無い
  // 変数を resolvePaths が読むようになった場合と、一覧の変数を読まなくなった
  // 場合のどちらも検出する)。加えて、どの変数を変えても場所が変わること。
  test("PATH_ENV_KEYS are exactly what resolvePaths reads", () => {
    const touched = new Set<string>();
    const env = new Proxy<NodeJS.ProcessEnv>(
      {},
      {
        get(_target, key) {
          if (typeof key === "string") touched.add(key);
          return undefined;
        },
      },
    );
    const base = resolvePaths(env);
    expect([...touched].toSorted()).toEqual([...PATH_ENV_KEYS].toSorted());
    for (const key of PATH_ENV_KEYS) {
      expect(resolvePaths({ [key]: "/elsewhere" })).not.toEqual(base);
    }
  });

  test("findLauncher skips a ccmsg that is not the launcher", () => {
    const other = tmp("ccmsg-other-");
    fs.writeFileSync(path.join(other, "ccmsg"), "#!/bin/sh\nexec bun x\n");
    expect(findLauncher(`${other}:relative`)).toBeUndefined();
  });
});

describe("the login shell's environment", () => {
  const MARK = "ccmsg-env-test";

  // 印の間の NUL 区切りの項目を環境として読む。設定ファイルが印の前後に出力
  // した文字列は読まない。値に改行や `=` を含む項目も 1 つの項目として読む。
  test("the entries between the marks, whatever the startup files print around them", () => {
    const out =
      "Last login: today\nwelcome\0\0\n" +
      `\0${MARK}\0` +
      "A=1\0B=x=y\0C=line1\nline2\0EMPTY=\0" +
      `\0${MARK}-end\0` +
      "bye from .zlogout\n";
    expect(envFromShellOutput(out, MARK)).toEqual({
      A: "1",
      B: "x=y",
      C: "line1\nline2",
      EMPTY: "",
    });
  });

  // 印が揃っていない出力 (コマンドに到達しなかった、途中で終了した) は、環境
  // を読み取れなかったものとする。
  test("an output without both marks is not an environment", () => {
    expect(envFromShellOutput("no marks here", MARK)).toBeUndefined();
    expect(envFromShellOutput(`\0${MARK}\0A=1\0`, MARK)).toBeUndefined();
    expect(envFromShellOutput(`\0${MARK}\0\0${MARK}-end\0`, MARK)).toEqual({});
  });

  /** 引数を無視し、`body` を実行する偽のシェル。印は 4 番目の引数
   * (loginShellArgs の `"$1"` に当たる値)。 */
  function fakeShell(body: string): string {
    return writeMockBin(path.join(tmp("ccmsg-shell-"), "sh"), `#!/bin/sh\nmark="$4"\n${body}\n`);
  }

  // 偽のシェルが印の前後に文字列を出力し、印の間に環境を出力する場合、その
  // 環境を読む。シェルには loginShellArgs の引数 (`-lic`、コマンド、印) を渡す。
  test("a shell that prints its environment between the marks", async () => {
    const shell = fakeShell(
      `printf 'motd\\n'; printf '\\0%s\\0' "$mark"; printf 'K=v\\0'; printf '\\0%s-end\\0' "$mark"; printf 'tail'`,
    );
    const read = await readLoginShellEnv(loginShellArgs(shell, MARK), MARK, {}, LIMITS);
    expect(read).toEqual({ ok: true, env: { K: "v" } });
  });

  // 設定ファイルが標準出力を継承した常駐プロセスを起動した場合も、終了の印を
  // 読み取った時点で取得を完了する (出力が閉じるまで待たない)。
  test("the end mark completes the read, though a process the startup files left holds the output", async () => {
    const dir = tmp("ccmsg-resident-");
    const pidFile = path.join(dir, "resident.pid");
    const shell = fakeShell(
      `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; printf '\\0%s\\0K=v\\0\\0%s-end\\0' "$mark" "$mark"; exit 0`,
    );
    try {
      const started = performance.now();
      const read = await readLoginShellEnv(loginShellArgs(shell, MARK), MARK, {}, LIMITS);
      expect(read).toEqual({ ok: true, env: { K: "v" } });
      expect(performance.now() - started).toBeLessThan(LIMITS.timeoutMs);
    } finally {
      killPidIn(pidFile);
    }
  });

  // 環境を出力した後に 0 以外で終了したシェルは失敗とする (設定ファイルの途中で
  // 失敗した環境を採用しない)。
  test("a shell that prints its environment and exits other than 0 fails", async () => {
    const shell = fakeShell(`printf '\\0%s\\0K=v\\0\\0%s-end\\0' "$mark" "$mark"; exit 3`);
    const read = await readLoginShellEnv(loginShellArgs(shell, MARK), MARK, {}, LIMITS);
    expect(read.ok ? "" : read.error.msg).toContain("exited 3");
  });

  // 環境を出力した後、終了の待機の上限までに終了しないシェル (待機する
  // ログアウトの設定ファイル) は待たず、出力した環境を採用する。
  test("a shell still running past the exit wait has what it printed taken", async () => {
    const dir = tmp("ccmsg-lingering-");
    const pidFile = path.join(dir, "shell.pid");
    const shell = fakeShell(
      `echo $$ > ${JSON.stringify(pidFile)}; printf '\\0%s\\0K=v\\0\\0%s-end\\0' "$mark" "$mark"; exec sleep 30`,
    );
    try {
      const read = await readLoginShellEnv(
        loginShellArgs(shell, MARK),
        MARK,
        {},
        {
          timeoutMs: 10_000,
          exitWaitMs: 200,
        },
      );
      expect(read).toEqual({ ok: true, env: { K: "v" } });
    } finally {
      killPidIn(pidFile);
    }
  });

  // 環境を出力せずに終了したシェルは失敗とする (呼び出し側は launchd の環境で
  // 起動する)。
  test("a shell that ends without printing it fails", async () => {
    const shell = fakeShell("echo broken rc >&2; exit 1");
    const read = await readLoginShellEnv(loginShellArgs(shell, MARK), MARK, {}, LIMITS);
    expect(read.ok ? "" : read.error.code).toBe("shell_failed");
  });

  // 制限時間内に完了しないシェルは打ち切り、失敗とする。シェルは別の
  // プロセスグループで起動し、打ち切りの際はグループ単位で終了させる
  // (設定ファイルが起動した子プロセスを残さない)。
  test("a shell that does not finish in time is ended with the processes it started", async () => {
    const dir = tmp("ccmsg-slow-");
    const pidFile = path.join(dir, "child.pid");
    const shell = fakeShell(`sleep 30 & echo $! > ${JSON.stringify(pidFile)}; exec sleep 30`);
    try {
      const started = performance.now();
      const read = await readLoginShellEnv(
        loginShellArgs(shell, MARK),
        MARK,
        {},
        {
          timeoutMs: 500,
          exitWaitMs: 200,
        },
      );
      expect(read.ok ? "" : read.error.code).toBe("shell_timeout");
      expect(performance.now() - started).toBeLessThan(10_000);
      const child = Number(fs.readFileSync(pidFile, "utf8").trim());
      await until(() => !isAlive(child));
    } finally {
      killPidIn(pidFile);
    }
  });

  // 実物の zsh (設定ファイルの無い HOME) で、loginShellArgs の形が環境を出力
  // することを確認する。標準入力は /dev/null。
  test.skipIf(!fs.existsSync("/bin/zsh"))("a real zsh prints its environment", async () => {
    const home = tmp("ccmsg-zsh-home-");
    const mark = `ccmsg-env-${crypto.randomUUID()}`;
    const read = await readLoginShellEnv(
      loginShellArgs("/bin/zsh", mark),
      mark,
      { HOME: home, PATH: "/usr/bin:/bin", ZDOTDIR: home, MARKED: "a\nb" },
      { timeoutMs: 10_000, exitWaitMs: 1_000 },
    );
    if (!read.ok) throw new Error(read.error.msg);
    expect(read.env.HOME).toBe(home);
    expect(read.env.MARKED).toBe("a\nb");
  });

  // ジョブの環境: launchd の環境の上にログインシェルの環境を重ね、plist に
  // 固定した変数 (CLAUDE_CONFIG_DIR と daemon のファイルの場所を決める変数) は
  // plist の値 (launchd の環境にある値) とする。plist に無い変数は、ログイン
  // シェルに値があっても含めない (登録したシェルと同じ daemon と plugin に
  // 到達するため)。
  test("the login shell's over launchd's, the plist's fixed values over both", () => {
    const env = jobEnvironment(
      {
        PATH: "/usr/bin",
        HOME: "/h",
        CCMSG_STATE_DIR: "/plist-state",
        CLAUDE_CONFIG_DIR: "/plist-claude",
        XPC: "1",
      },
      {
        PATH: "/long:/usr/bin",
        CCMSG_STATE_DIR: "/shell-state",
        CLAUDE_CONFIG_DIR: "/shell-claude",
        XDG_STATE_HOME: "/x",
        Z: "z",
      },
    );
    expect(env).toEqual({
      PATH: "/long:/usr/bin",
      HOME: "/h",
      XPC: "1",
      Z: "z",
      CCMSG_STATE_DIR: "/plist-state",
      CLAUDE_CONFIG_DIR: "/plist-claude",
    });
    expect(jobEnvironment({ PATH: "/usr/bin" }, undefined)).toEqual({ PATH: "/usr/bin" });
  });
});

/** 呼び出しを記録し、`answer` で応答する偽の launchctl。 */
function fakeLaunchctl(answer: (args: readonly string[]) => LaunchctlRun): {
  launchctl: Launchctl;
  calls: string[][];
} {
  const calls: string[][] = [];
  return {
    calls,
    launchctl: {
      run: async (args) => {
        calls.push([...args]);
        return answer(args);
      },
    },
  };
}

/** 一時的な HOME と PATH ランチャーを持つ ServiceDeps。launchd の状態は
 * `loaded` (bootstrap で真、bootout で偽になる)。 */
function depsOf(overrides: Partial<ServiceDeps> = {}) {
  const home = tmp("ccmsg-home-");
  const bin = tmp("ccmsg-bin-");
  placeLauncher(bin);
  const state = { loaded: false };
  const fake = fakeLaunchctl((args) => {
    if (args[0] === "print") {
      return state.loaded
        ? { code: 0, output: `${LABEL} = {\n\tstate = not running\n\tlast exit code = 0\n}` }
        : { code: 113, output: `Could not find service "${LABEL}" in domain for user gui: 501` };
    }
    if (args[0] === "bootstrap") state.loaded = true;
    if (args[0] === "bootout") state.loaded = false;
    return { code: 0, output: "" };
  });
  const deps: ServiceDeps = {
    platform: "darwin",
    uid: 501,
    home,
    env: { PATH: bin, CCMSG_STATE_DIR: path.join(home, "state") },
    label: LABEL,
    launchctl: fake.launchctl,
    which: whichBoth,
    ...overrides,
  };
  return { deps, calls: fake.calls, state, file: plistPathOf(home, LABEL) };
}

describe("register, unregister, status", () => {
  // 登録: plist を ~/Library/LaunchAgents/<label>.plist に書き、GUI のログイン
  // のドメイン (gui/<uid>) に bootstrap する。
  test("register writes the plist and bootstraps it into the GUI domain", async () => {
    const { deps, calls, file } = depsOf();
    const out = await registerService(deps, false);
    expect(out).toEqual({ ok: true, registered: true, changed: true, label: LABEL, path: file });
    expect(fs.readFileSync(file, "utf8")).toContain("<string>service</string>");
    // plist は LaunchAgents の通常の権限 0644 で書く (umask によらない)。
    expect(fs.statSync(file).mode & 0o777).toBe(0o644);
    expect(calls).toContainEqual(["bootstrap", "gui/501", file]);
    expect(await serviceStatus(deps)).toEqual({
      ok: true,
      registered: true,
      label: LABEL,
      path: file,
      service: { loaded: true, running: false, last_exit: 0 },
    });
  });

  // 同じ内容の再登録は何も変更しない (読み込み済みなら bootstrap しない)。
  test("registering the same again changes nothing", async () => {
    const { deps, calls } = depsOf();
    await registerService(deps, false);
    calls.length = 0;
    const again = await registerService(deps, false);
    expect(again.ok && again.changed).toBe(false);
    expect(calls.filter((c) => c[0] !== "print")).toEqual([]);
  });

  // 別の値で登録済みの plist は、差分を示して置き換えない (登録したシェルの
  // daemon の場所を決める変数が今のシェルと異なる可能性があるため)。--force で
  // 置き換え、読み込み済みのジョブは bootout してから bootstrap する。
  test("a plist registered with other values is kept unless forced", async () => {
    const { deps, calls, file } = depsOf();
    await registerService(deps, false);
    const moved: ServiceDeps = {
      ...deps,
      env: { ...deps.env, CCMSG_STATE_DIR: path.join(deps.home, "other") },
    };
    const refused = await registerService(moved, false);
    expect(refused.ok ? "" : refused.error.code).toBe("registered_differently");
    expect(refused.ok ? "" : refused.error.msg).toContain("--force");
    expect(fs.readFileSync(file, "utf8")).not.toContain("other");
    calls.length = 0;
    const forced = await registerService(moved, true);
    expect(forced.ok && forced.changed).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toContain(path.join(deps.home, "other"));
    expect(calls.map((c) => c[0])).toEqual(["print", "bootout", "bootstrap"]);
  });

  // bootstrap の失敗は、launchctl の出力と、plist が次のログインで読み込まれる
  // ことを記載したエラーにする。
  test("a bootstrap that fails is reported with launchctl's words", async () => {
    const fake = fakeLaunchctl((args) =>
      args[0] === "bootstrap"
        ? { code: 5, output: "Bootstrap failed: 5: Input/output error" }
        : { code: 113, output: "" },
    );
    const { deps } = depsOf({ launchctl: fake.launchctl });
    const out = await registerService(deps, false);
    expect(out.ok ? "" : out.error.code).toBe("bootstrap_failed");
    expect(out.ok ? "" : out.error.msg).toContain("Input/output error");
  });

  // 解除: 読み込み済みのジョブを bootout し、plist を削除する。解除の後は
  // plist もジョブも残らない。登録の無い状態の解除は何もせず unregistered を偽
  // で返す。
  test("unregister boots the job out and removes the plist", async () => {
    const { deps, calls, file } = depsOf();
    await registerService(deps, false);
    const out = await unregisterService(deps);
    expect(out).toEqual({ ok: true, unregistered: true, label: LABEL, path: file });
    expect(fs.existsSync(file)).toBe(false);
    expect(calls).toContainEqual(["bootout", `gui/501/${LABEL}`]);
    expect(await serviceStatus(deps)).toMatchObject({
      registered: false,
      service: { loaded: false, running: false },
    });
    const again = await unregisterService(deps);
    expect(again.ok && again.unregistered).toBe(false);
  });

  // 置き換えの際に読み込み済みのジョブを bootout できない場合は、plist を
  // 置き換えず、launchctl の出力と対処を記載したエラーにする。
  test("a replacement whose bootout fails leaves the plist as it was", async () => {
    const { deps, file } = depsOf();
    await registerService(deps, false);
    const before = fs.readFileSync(file, "utf8");
    const failing = fakeLaunchctl((args) =>
      args[0] === "bootout"
        ? { code: 5, output: "Boot-out failed: 5: Input/output error" }
        : { code: 0, output: `${LABEL} = {\n\tstate = not running\n}` },
    );
    const moved: ServiceDeps = {
      ...deps,
      launchctl: failing.launchctl,
      env: { ...deps.env, CCMSG_STATE_DIR: path.join(deps.home, "other") },
    };
    const out = await registerService(moved, true);
    expect(out.ok ? "" : out.error.code).toBe("bootout_failed");
    expect(out.ok ? "" : out.error.msg).toContain("Input/output error");
    expect(out.ok ? "" : out.error.msg).toContain("register --force");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(failing.calls.map((c) => c[0])).toEqual(["print", "bootout"]);
  });

  // 解除で bootout できない場合も、plist を削除せず、対処を記載したエラーにする。
  test("an unregister whose bootout fails keeps the plist", async () => {
    const { deps, file } = depsOf();
    await registerService(deps, false);
    const failing = fakeLaunchctl((args) =>
      args[0] === "bootout"
        ? { code: 5, output: "Boot-out failed: 5: Input/output error" }
        : { code: 0, output: "" },
    );
    const out = await unregisterService({ ...deps, launchctl: failing.launchctl });
    expect(out.ok ? "" : out.error.code).toBe("bootout_failed");
    expect(out.ok ? "" : out.error.msg).toContain("service unregister");
    expect(fs.existsSync(file)).toBe(true);
  });

  // macOS 以外では、launchd が無いことと代わりの起動方法を記載したエラーにする。
  test("on another OS each command says why and what to do instead", async () => {
    const { deps, file } = depsOf({ platform: "linux" });
    for (const out of [
      await registerService(deps, false),
      await unregisterService(deps),
      await serviceStatus(deps),
    ]) {
      expect(out.ok ? "" : out.error.code).toBe("unsupported_platform");
      expect(out.ok ? "" : out.error.msg).toContain("ccmsg daemon start");
    }
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("ccmsg service on the command line", () => {
  // 引数の無い `ccmsg service` は help を表示し、未知のサブコマンドは help を
  // 添えて終了コード 1 で終了する。
  test("no subcommand prints its help; an unknown one exits 1", async () => {
    const help = await runCli(["service"], {});
    expect(help.code).toBe(0);
    expect(help.out).toContain("register [--force]");
    const unknown = await runCli(["service", "bogus"], {});
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain("unknown service command 'bogus'");
  });

  // サブコマンドが受け付けないオプションは、usage を添えて拒否する (--force は
  // register のみ)。`--help-full` は全体の help を表示する。
  test("an option a subcommand does not take is refused; --help-full prints the full help", async () => {
    const force = await runCli(["service", "status", "--force"], {});
    expect(force.code).toBe(1);
    expect(force.err).toContain("unknown option --force");
    const typo = await runCli(["service", "register", "--forse"], {});
    expect(typo.code).toBe(1);
    expect(typo.err).toContain("usage: ccmsg service register [--force]");
    const full = await runCli(["service", "--help-full"], {});
    expect(full.code).toBe(0);
    expect(full.out).toContain("service register");
    expect(full.out).toContain("Command Options:");
  });
});

describe("replacesDaemonForLogin: whether a client replaces the daemon (DR-0074 §10)", () => {
  const BOOT = "F43D1F64-B0CE-4F28-B399-0D881D03E2F0";
  const OLD = { bootsessionuuid: BOOT, asid: 100023 };
  const NEW = { bootsessionuuid: BOOT, asid: 100500 };
  const CURRENT = { state: "known", asid: 100500 } as const;
  const at = (version: string, login?: typeof OLD) => ({ version, login });

  // 現在のログインの同じ版のクライアントは、以前のログインの daemon を入れ替える。
  // クライアントの方が新しい場合も入れ替える。
  test("a client of the current login and of the daemon's build or newer replaces a daemon of an earlier login", () => {
    expect(replacesDaemonForLogin(at("1.2.0", OLD), at("1.2.0", NEW), CURRENT)).toBe(true);
    expect(replacesDaemonForLogin(at("1.2.0", OLD), at("1.3.0", NEW), CURRENT)).toBe(true);
  });

  // daemon の方が新しい場合は入れ替えない。入れ替えると daemon を旧い版に戻し、
  // 新しい版のクライアントが版の比較で再び入れ替え、交互に入れ替わるため。
  test("an older client leaves a newer daemon of an earlier login as it is", () => {
    expect(replacesDaemonForLogin(at("1.3.0", OLD), at("1.2.0", NEW), CURRENT)).toBe(false);
  });

  // 以前のログインに残ったクライアント (または遠隔接続の端末のクライアント) は、
  // 現在のログインの daemon を入れ替えない (daemon を以前のログインに戻さない)。
  test("a client left in an earlier login leaves the daemon of the current one", () => {
    expect(replacesDaemonForLogin(at("1.2.0", NEW), at("1.2.0", OLD), CURRENT)).toBe(false);
  });

  // 同じログインの daemon、ログインを名乗らない daemon (macOS 以外、DR-0074 より
  // 前の版)、現在のログインが不明かログインなしの場合は入れ替えない。
  test("the same login, no login said, or a current login not known: left as it is", () => {
    const v = "1.2.0";
    expect(replacesDaemonForLogin(at(v, NEW), at(v, NEW), CURRENT)).toBe(false);
    expect(replacesDaemonForLogin(at(v), at(v, NEW), CURRENT)).toBe(false);
    expect(replacesDaemonForLogin(at(v, OLD), at(v), CURRENT)).toBe(false);
    expect(replacesDaemonForLogin(at(v, OLD), at(v, NEW), { state: "none" })).toBe(false);
    expect(replacesDaemonForLogin(at(v, OLD), at(v, NEW), { state: "unknown", why: "test" })).toBe(
      false,
    );
  });
});

describe("readJobState: what launchd says of the job", () => {
  // launchctl print gui/<uid>/<label> の最上位の state・pid・last exit code
  // の行を読む。入れ子の行 (二重の字下げ) は読まない。読めない値の項目は
  // 省略する。読み込まれていない (終了コードが 0 以外) 場合は loaded と
  // running を偽とする。
  test("the top-level state, pid and last exit code lines", () => {
    const running = `${LABEL} = {\n\tstate = running\n\tpid = 4242\n\tlast exit code = (never exited)\n\tendpoints = {\n\t\tstate = active\n\t}\n}`;
    expect(readJobState(0, running)).toEqual({ loaded: true, running: true, pid: 4242 });
    const ended = `${LABEL} = {\n\tstate = not running\n\tlast exit code = 78: EX_CONFIG\n}`;
    expect(readJobState(0, ended)).toEqual({ loaded: true, running: false, last_exit: 78 });
    expect(readJobState(0, "")).toEqual({ loaded: true });
    expect(readJobState(113, "Could not find service")).toEqual({ loaded: false, running: false });
  });
});
