// session_tool, a session's tool `session` over the module's pipe (DR-0078,
// DR-0018 §3.7): each op done the daemon's own way (a launch and a continue as
// session_launch, a resume as session_launch of the stopped session where its
// transcript says it ran, a restart as session_restart, a stop as
// session_kill), answered with its result when it ends within the daemon's
// wait, and otherwise `running`, the result then going into the asking
// conversation (a fake harness, peer-harness.ts, as the session; its state
// file names the live stand-in process of the session's module run, because
// only running processes are sent to) unless the call stopped the asking
// session itself.
//
// The processes a restart or a stop signals are fakeClaude's, never this
// test's: the daemon signals only a pid whose argv[0] reads as claude's.
//
// 何を保証するか (各 test の doc comment 参照):
//   - 待機時間内に終わった呼び出しは、その op の結果 (+ outcome: "done") を返す
//   - 待機時間を超えた呼び出しは running を返し、完了時に呼び出し元の会話へ
//     daemon からの通知として送る。subagent からならその subagent 宛て
//   - 呼び出し元のセッション自身を止める stop は、遅れても通知しない
//   - resume は止まっているセッションだけを、transcript の cwd と最後の名前で開く
//   - restart と stop は session_restart / session_kill と同じ止め方で、依頼者は
//     呼び出し元のセッション
//   - 拒否された呼び出しは session_launch 等と同じ error。user role は拒否する
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { LaunchCommandInputSchema, jsonText, parseWith } from "@ccmsg/protocol";
import {
  assistantMessage,
  assistantRow,
  line,
  userRow,
} from "../../protocol/test/transcript-rows.ts";
import type { CcmsgConfig } from "../src/config.ts";
import { createLoginWatch } from "../src/server.ts";
import { writeMockBin } from "../../testkit/src/mock-bin.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";
import {
  sessionConn,
  startInProcessDaemon,
  stopInProcessDaemon,
  userConn,
  type InProcessDaemon,
  type TestClient,
} from "./helpers.ts";
import { type ModuleRun, openHarnessedRun } from "./module-run.ts";
import { fakeHarness, parseEnvelope, sessionWithConfig, type FakeHarness } from "./peer-harness.ts";

const tmp = perTestTmpDir();
/** The asking session. */
const SID = "aaaaaaaa-4444-4333-8444-555555555555";
/** The session a resume, a restart or a stop is about. */
const TARGET = "bbbbbbbb-4444-4333-8444-666666666666";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

/** A launch command that prints its standard input, and on stderr who asked
 * for the launch (CCMSG_LAUNCH_REQUESTED_BY), then exits 0. */
function echoCommand(dir: string): string {
  return writeMockBin(
    path.join(dir, "echo-launch"),
    "#!/bin/sh\ncat\nprintf '%s' \"$CCMSG_LAUNCH_REQUESTED_BY\" >&2\n",
  );
}

/** The FIFO `<dir>/gate` a gated command waits on. The test makes it before
 * the launch, so the line releaseGate writes waits for the command to open it
 * however long the command takes to start: the daemon answers `running` once
 * toolWaitMs has passed, whether or not the command has got that far.
 * One launch per gate, as each test here starts one. */
function gatePath(dir: string): string {
  return path.join(dir, "gate");
}

/** A launch command that waits for one line on `<dir>/gate` (releaseGate),
 * then prints its standard input. */
function gatedCommand(dir: string): string {
  expect(Bun.spawnSync(["mkfifo", gatePath(dir)]).exitCode).toBe(0);
  return writeMockBin(
    path.join(dir, "gated"),
    `#!/bin/sh\ninput=$(cat)\nread line < ${JSON.stringify(gatePath(dir))}\nprintf '%s' "$input"\n`,
  );
}

/** Let the gated command of `dir` go: the write opens the FIFO, which waits
 * for the command to open it for reading. */
async function releaseGate(dir: string): Promise<void> {
  await fs.promises.writeFile(gatePath(dir), "go\n");
}

/** A process whose argv[0] reads as claude's (`<dir>/claude`), standing in
 * for a session's: the running bun under a symlink named `claude`, holding a
 * timer (as session-restart.test.ts's). */
function fakeClaude(): Bun.Subprocess {
  const bin = path.join(tmp("fake-claude-"), "claude");
  fs.symlinkSync(process.execPath, bin);
  const proc = Bun.spawn([bin, "-e", "setTimeout(() => {}, 600_000)"]);
  cleanups.push(() => {
    proc.kill("SIGKILL");
  });
  return proc;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function launcherConfig(command: string, root: string): CcmsgConfig {
  return { session_launcher: { launch_command: [command], root_dirs: [root] } };
}

async function daemon(
  config: CcmsgConfig,
  env: Record<string, string> = {},
): Promise<InProcessDaemon> {
  const ctx = await startInProcessDaemon({ config, env });
  cleanups.push(() => stopInProcessDaemon(ctx));
  return ctx;
}

/** The session SID, as a fake harness its notices are written into, with a
 * run named (it has a module), and a connection that said hello as it. */
async function liveSession(
  ctx: InProcessDaemon,
): Promise<{ h: FakeHarness; c: TestClient; run: ModuleRun }> {
  const { run, h } = await openHarnessedRun(ctx, SID);
  cleanups.push(
    () => h.dispose(),
    () => run.close(),
  );
  const c = await sessionWithConfig(ctx, SID, h.configDir);
  cleanups.push(() => c.close());
  return { h, c, run };
}

/** The session SID run by `pid` (a fakeClaude, which a stop can signal), as a
 * fake harness whose state file names it, and a connection that said hello
 * as it. No module run: nothing is told to it. */
async function stoppableSession(
  ctx: InProcessDaemon,
  pid: number,
): Promise<{ h: FakeHarness; c: TestClient }> {
  const h = fakeHarness(SID, { pid });
  cleanups.push(() => h.dispose());
  const c = await sessionWithConfig(ctx, SID, h.configDir);
  cleanups.push(() => c.close());
  return { h, c };
}

/** What the launch command printed of its standard input. */
function commandInput(stdout: string): unknown {
  const read = parseWith(jsonText(LaunchCommandInputSchema), stdout);
  if (!read.ok) throw new Error(read.failure.summary);
  return read.value;
}

/** A Claude config dir holding TARGET's process state file (for `pid`, when
 * given; a restart or a stop reaches it where the session is connected from,
 * or where the daemon serves the dir, CCMSG_CLAUDE_CONFIG_DIRS, as
 * session_kill does) and its transcript: started in `cwd`, renamed `first` then
 * `second`, last answering as opus at high. */
function targetConfigDir(dir: string, cwd: string, pid?: number): void {
  if (pid !== undefined) {
    fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "sessions", `${String(pid)}.json`),
      JSON.stringify({ pid, sessionId: TARGET, cwd, kind: "interactive", name: "running-name" }),
    );
  }
  const project = path.join(dir, "projects", "-w");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(
    path.join(project, `${TARGET}.jsonl`),
    [
      line(userRow({ cwd })),
      line({ type: "custom-title", customTitle: "first", sessionId: TARGET }),
      line(
        assistantRow({
          cwd,
          effort: "high",
          message: assistantMessage({ model: "claude-opus-5-5[1m]" }),
        }),
      ),
      line({ type: "custom-title", customTitle: "second", sessionId: TARGET }),
    ].join("\n") + "\n",
  );
}

describe("session_tool: launch and continue", () => {
  // 何を保証するか: 待機時間内に終わった起動は、session_launch の応答フィールドを
  // result (op 付き) に入れて outcome: "done" で返す。起動コマンドには
  // session_launch と同じ入力 (新しいセッションの id 付き) が渡り、依頼者は呼び出し元。
  test("a launch that ends within the wait is answered with what the command did", async () => {
    const dir = fs.realpathSync(tmp("ccmsg-session-tool-"));
    const ctx = await daemon(launcherConfig(echoCommand(dir), dir));
    const { c } = await liveSession(ctx);
    const reply = await c.requestOk({
      op: "session_tool",
      call: {
        op: "launch",
        launch: { cwd: dir, model: "haiku", effort: "low", prompt: "p" },
      },
    });
    if (reply.outcome !== "done" || reply.result.op !== "launch") {
      throw new Error(`not a launch's result: ${JSON.stringify(reply)}`);
    }
    expect(reply.result.exit_code).toBe(0);
    expect(reply.result.stderr).toBe(SID);
    expect(commandInput(reply.result.stdout)).toEqual({
      cwd: dir,
      model: "haiku",
      effort: "low",
      prompt: "p",
      session_id: reply.result.session_id ?? "missing",
    });
  });

  // 何を保証するか: effort の無い新規の起動を受け付け、起動コマンドの入力に effort を
  // 付けない (統括の判断 E: 既定は起動コマンドが model ごとに決める)。
  test("a launch without an effort is taken, and the command reads none", async () => {
    const dir = fs.realpathSync(tmp("ccmsg-session-tool-"));
    const ctx = await daemon(launcherConfig(echoCommand(dir), dir));
    const { c } = await liveSession(ctx);
    const reply = await c.requestOk({
      op: "session_tool",
      call: { op: "launch", launch: { cwd: dir, model: "opus", prompt: "p" } },
    });
    if (reply.outcome !== "done" || reply.result.op !== "launch") {
      throw new Error(`not a launch's result: ${JSON.stringify(reply)}`);
    }
    expect(commandInput(reply.result.stdout)).toEqual({
      cwd: dir,
      model: "opus",
      prompt: "p",
      session_id: reply.result.session_id ?? "missing",
    });
  });

  // 何を保証するか: 待機時間を超えた continue は running を返し、起動コマンド終了時に
  // 結果を呼び出し元セッションの会話へ daemon からの通知として送る。本文は op と
  // 対象と、同期時のツール結果と同じ JSON。
  test("a continue past the wait is answered running, and its outcome is told when it ends", async () => {
    const dir = fs.realpathSync(tmp("ccmsg-session-tool-"));
    const ctx = await daemon(launcherConfig(gatedCommand(dir), dir));
    ctx.daemon.toolWaitMs = 50;
    const { h, c } = await liveSession(ctx);
    expect(
      await c.requestOk({
        op: "session_tool",
        call: { op: "continue", cwd: dir, prompt: "process resumed" },
      }),
    ).toEqual({ ok: true, outcome: "running" });
    await releaseGate(dir);
    const frame = await h.nextUser();
    const { attrs, body } = parseEnvelope(frame.message.content);
    expect(attrs.from).toBe("ccmsg:daemon");
    const told = JSON.stringify({
      exit_code: 0,
      stdout: JSON.stringify({ cwd: dir, continue: true, prompt: "process resumed" }),
      stderr: "",
    });
    expect(body).toContain(`ccmsg の session の continue (cwd: ${dir}) が終わった: ${told}`);
  });

  // 何を保証するか: subagent からの呼び出しの結果はその subagent 宛て。subagent へ
  // 届けられない場合 (ここでは module がその subagent は無いと答える) は、
  // main には送らず daemon.log に残す。
  test("a subagent's call past the wait is told to it, and logged when it cannot be", async () => {
    const dir = fs.realpathSync(tmp("ccmsg-session-tool-"));
    const ctx = await daemon(launcherConfig(gatedCommand(dir), dir));
    ctx.daemon.toolWaitMs = 50;
    const { h, c, run } = await liveSession(ctx);
    expect(
      await c.requestOk({
        op: "session_tool",
        call: { op: "continue", cwd: dir, prompt: "p" },
        agent_id: "a1",
      }),
    ).toEqual({ ok: true, outcome: "running" });
    await releaseGate(dir);
    const told = await run.nextRequest();
    expect(told).toMatchObject({ op: "agent.send", args: { agentId: "a1" } });
    await run.reply({
      id: told.id,
      ok: true,
      result: { outcome: "not_delivered", reason: "no_agent", message: "no such agent" },
    });
    await Promise.all(ctx.daemon.launches);
    await Promise.all(ctx.daemon.toolNotices);
    expect(fs.readFileSync(ctx.daemon.paths.log, "utf8")).toMatch(
      new RegExp(`session_tool: told ${SID} agent a1: (not_delivered|unconfirmed)`),
    );
    expect(h.frames.filter((f) => f.type === "user")).toEqual([]);
  });

  // 何を保証するか: 起動前に拒否する条件は session_launch と同じ error を返す。
  // user role は拒否する (ユーザーからの操作は session_launch 等を使う)。
  test("a refused launch answers the error; the user role is refused", async () => {
    const dir = fs.realpathSync(tmp("ccmsg-session-tool-"));
    const ctx = await daemon(launcherConfig(echoCommand(dir), dir));
    const { c } = await liveSession(ctx);
    expect(
      await c.request({
        op: "session_tool",
        call: { op: "continue", cwd: path.join(dir, "no"), prompt: "p" },
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_args" } });
    const user = await userConn(ctx);
    cleanups.push(() => user.close());
    expect(
      await user.request({
        op: "session_tool",
        call: { op: "continue", cwd: dir, prompt: "p" },
      }),
    ).toEqual({
      ok: false,
      error: { code: "bad_request", msg: "op 'session_tool' requires session role" },
    });
  });
});

describe("session_tool: resume", () => {
  // 何を保証するか (統括の判断 A・F): resume は sid だけで、transcript の最初の cwd で、
  // 最後の名前 (custom-title) を name にして開く。model / effort は resume の
  // 補完 (DR-0018 §3.2) で transcript の値になる。
  test("a stopped session is opened where its transcript ran, under its last name", async () => {
    const cwd = fs.realpathSync(tmp("ccmsg-resume-cwd-"));
    const dir = fs.realpathSync(tmp("ccmsg-session-tool-"));
    const ctx = await daemon(launcherConfig(echoCommand(dir), cwd));
    targetConfigDir(path.join(ctx.daemon.home, ".claude-t"), cwd);
    const { c } = await liveSession(ctx);
    const reply = await c.requestOk({
      op: "session_tool",
      call: { op: "resume", session_id: TARGET, prompt: "process resumed" },
    });
    if (reply.outcome !== "done" || reply.result.op !== "resume") {
      throw new Error(`not a resume's result: ${JSON.stringify(reply)}`);
    }
    expect(reply.result.exit_code).toBe(0);
    expect(reply.result.session_id).toBeUndefined();
    expect(commandInput(reply.result.stdout)).toEqual({
      cwd,
      resume: TARGET,
      name: "second",
      prompt: "process resumed",
      model: "opus",
      effort: "high",
    });
  });

  // 何を保証するか (統括の判断 B): 動いているセッションの resume は拒否し、restart を
  // 案内する。プロセスには何もしない。
  test("a running session is refused, pointing to restart, and left running", async () => {
    const cwd = fs.realpathSync(tmp("ccmsg-resume-cwd-"));
    const dir = fs.realpathSync(tmp("ccmsg-session-tool-"));
    const ctx = await daemon(launcherConfig(echoCommand(dir), cwd));
    const target = fakeClaude();
    targetConfigDir(path.join(ctx.daemon.home, ".claude-t"), cwd, target.pid);
    const { c } = await liveSession(ctx);
    const reply = await c.requestError({
      op: "session_tool",
      call: { op: "resume", session_id: TARGET, prompt: "p" },
    });
    expect(reply.error.code).toBe("invalid_args");
    expect(reply.error.msg).toContain("restart");
    expect(isAlive(target.pid)).toBe(true);
  });

  test("a session with no transcript is session_not_found", async () => {
    const dir = fs.realpathSync(tmp("ccmsg-session-tool-"));
    const ctx = await daemon(launcherConfig(echoCommand(dir), dir));
    const { c } = await liveSession(ctx);
    const reply = await c.requestError({
      op: "session_tool",
      call: { op: "resume", session_id: TARGET, prompt: "p" },
    });
    expect(reply.error.code).toBe("session_not_found");
  });
});

describe("session_tool: restart and stop", () => {
  // 何を保証するか: restart は session_restart と同じく止めてから同じ id で開き直し、
  // model / effort は今の値 (transcript の opus / high)、名前はプロセスの記録の名前、
  // prompt は呼び出しのもの。起動コマンドへの依頼者は呼び出し元のセッション。
  test("a restart stops the process and resumes it as it ran, asked by the calling session", async () => {
    const cwd = fs.realpathSync(tmp("ccmsg-restart-cwd-"));
    const config = fs.realpathSync(tmp("claude-config-"));
    const dir = fs.realpathSync(tmp("ccmsg-session-tool-"));
    const target = fakeClaude();
    targetConfigDir(config, cwd, target.pid);
    const ctx = await daemon(launcherConfig(echoCommand(dir), cwd));
    // The target as a running session is: connected, its transcript known.
    const running = await sessionConn(ctx, TARGET, {
      cwd,
      config_dir: config,
      transcript_path: path.join(config, "projects", "-w", `${TARGET}.jsonl`),
    });
    cleanups.push(() => running.close());
    const { c } = await liveSession(ctx);
    const reply = await c.requestOk({
      op: "session_tool",
      call: { op: "restart", session_id: TARGET, prompt: "process resumed" },
    });
    if (reply.outcome !== "done" || reply.result.op !== "restart") {
      throw new Error(`not a restart's result: ${JSON.stringify(reply)}`);
    }
    expect(reply.result.restarted).toBe(true);
    expect(reply.result.session_id).toBe(TARGET);
    expect(reply.result.stderr).toBe(SID);
    expect(commandInput(reply.result.stdout)).toEqual({
      cwd,
      resume: TARGET,
      model: "opus",
      effort: "high",
      name: "running-name",
      prompt: "process resumed",
    });
    await target.exited;
  });

  // 何を保証するか: stop は session_kill と同じ止め方で止め、terminated を返す。
  test("a stop stops the process and says it is gone", async () => {
    const cwd = fs.realpathSync(tmp("ccmsg-stop-cwd-"));
    const config = fs.realpathSync(tmp("claude-config-"));
    const target = fakeClaude();
    targetConfigDir(config, cwd, target.pid);
    const ctx = await daemon({}, { CCMSG_CLAUDE_CONFIG_DIRS: config });
    const { c } = await liveSession(ctx);
    expect(
      await c.requestOk({ op: "session_tool", call: { op: "stop", session_id: TARGET } }),
    ).toEqual({
      ok: true,
      outcome: "done",
      result: { op: "stop", terminated: true },
    });
    await target.exited;
  });

  test("a stop of a session with no process is not_found, and a restart without a launcher is refused", async () => {
    const ctx = await daemon({});
    const { c } = await liveSession(ctx);
    expect(
      (await c.requestError({ op: "session_tool", call: { op: "stop", session_id: TARGET } })).error
        .code,
    ).toBe("not_found");
    expect(
      (
        await c.requestError({
          op: "session_tool",
          call: { op: "restart", session_id: TARGET, prompt: "p" },
        })
      ).error.code,
    ).toBe("launcher_not_configured");
  });

  // 何を保証するか (統括の判断 C): 呼び出し元のセッション自身を止める stop は、待機
  // 時間を超えても会話へ通知しない (会話のプロセスごと終わる)。daemon.log には残す。
  test("a stop of the asking session itself past the wait is not told, and logged", async () => {
    const asker = fakeClaude();
    const ctx = await daemon({});
    ctx.daemon.toolWaitMs = 1;
    const { h, c } = await stoppableSession(ctx, asker.pid);
    expect(
      await c.requestOk({ op: "session_tool", call: { op: "stop", session_id: SID } }),
    ).toEqual({
      ok: true,
      outcome: "running",
    });
    await asker.exited;
    await Promise.all(ctx.daemon.toolNotices);
    expect(fs.readFileSync(ctx.daemon.paths.log, "utf8")).toContain(
      `session_tool: stop of the asking session ${SID} ended (ok): not told`,
    );
    expect(h.frames.filter((f) => f.type === "user")).toEqual([]);
  });
});

describe("session_tool and the current login", () => {
  // 何を保証するか: tool `session` による起動の直前に、現在のログインを読み直す
  // (DR-0074 §9 の契機)。読み取りは差し替え (createLoginWatch) で数える。
  test("a launch reads the current login again", async () => {
    const dir = fs.realpathSync(tmp("ccmsg-session-tool-"));
    const ctx = await daemon(launcherConfig(echoCommand(dir), dir));
    const { c } = await liveSession(ctx);
    let reads = 0;
    ctx.daemon.login = createLoginWatch(
      () => ctx.daemon,
      { bootsessionuuid: "F43D1F64-B0CE-4F28-B399-0D881D03E2F0", asid: 100023 },
      async () => {
        reads += 1;
        return { state: "known", asid: 100023 };
      },
    );
    const reply = await c.requestOk({
      op: "session_tool",
      call: { op: "launch", launch: { cwd: dir, model: "haiku", effort: "low", prompt: "p" } },
    });
    expect(reply.outcome).toBe("done");
    expect(reads).toBe(1);
  });
});
