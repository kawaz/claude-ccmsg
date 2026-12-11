// launch_tool, a session's `launch` tool (DR-0018 §3.7): the launch command's
// outcome when it ends within the daemon's wait, and otherwise `running`, the
// outcome then going into the asking conversation (a fake harness,
// peer-harness.ts, as the session; its state file names the live stand-in
// process of the session's module run, because only running processes are
// sent to).
//
// 何を保証するか (各 test の doc comment 参照):
//   - 待機時間内に終わった起動は、session_launch と同じ結果 (+ outcome: "done") を返す
//   - 待機時間を超えた起動は running を返し、完了時に呼び出し元セッションの会話へ
//     daemon からの通知として送る
//   - subagent からの起動結果はその subagent 宛て。届かなければ daemon.log に記録する
//   - 拒否された起動は session_launch と同じ error。user role は拒否する
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { LaunchCommandInputSchema, jsonText, parseWith } from "@ccmsg/protocol";
import type { CcmsgConfig } from "../src/config.ts";
import { createLoginWatch } from "../src/server.ts";
import { writeMockBin } from "../../testkit/src/mock-bin.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";
import {
  startInProcessDaemon,
  stopInProcessDaemon,
  userConn,
  type InProcessDaemon,
  type TestClient,
} from "./helpers.ts";
import { type ModuleRun, openHarnessedRun } from "./module-run.ts";
import { parseEnvelope, sessionWithConfig, type FakeHarness } from "./peer-harness.ts";

const tmp = perTestTmpDir();
const SID = "aaaaaaaa-4444-4333-8444-555555555555";
/** A process that runs for as long as the test does. */

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

/** A launch command that prints its standard input, then exits 0. */
function echoCommand(dir: string): string {
  return writeMockBin(path.join(dir, "echo-launch"), "#!/bin/sh\ncat\n");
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

function launcherConfig(command: string, root: string): CcmsgConfig {
  return { session_launcher: { launch_command: [command], root_dirs: [root] } };
}

async function daemon(config: CcmsgConfig): Promise<InProcessDaemon> {
  const ctx = await startInProcessDaemon({ config });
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

describe("launch_tool", () => {
  // 何を保証するか: 待機時間内に終わった起動は、session_launch の応答フィールドに
  // outcome: "done" を付けて同期で返す。起動コマンドには session_launch と同じ入力
  // (新しいセッションの id 付き) が渡る。
  test("a launch that ends within the wait is answered with what the command did", async () => {
    const dir = fs.realpathSync(tmp("ccmsg-launch-tool-"));
    const ctx = await daemon(launcherConfig(echoCommand(dir), dir));
    const { c } = await liveSession(ctx);
    const reply = await c.requestOk({
      op: "launch_tool",
      launch: { cwd: dir, model: "haiku", effort: "low", prompt: "p" },
    });
    if (reply.outcome !== "done") throw new Error(`not done: ${JSON.stringify(reply)}`);
    expect(reply.exit_code).toBe(0);
    const read = parseWith(jsonText(LaunchCommandInputSchema), reply.stdout);
    if (!read.ok) throw new Error(read.failure.summary);
    expect(read.value).toEqual({
      cwd: dir,
      model: "haiku",
      effort: "low",
      prompt: "p",
      session_id: reply.session_id ?? "missing",
    });
  });

  // 何を保証するか: prompt の無い起動も受け付け、起動コマンドの入力に prompt を付けない (kawaz 2026-12-08: hooks module は起動時に名乗るため、prompt は必須ではない)。
  test("a launch without a prompt is taken, and the command reads no prompt", async () => {
    const dir = fs.realpathSync(tmp("ccmsg-launch-tool-"));
    const ctx = await daemon(launcherConfig(echoCommand(dir), dir));
    const { c } = await liveSession(ctx);
    const reply = await c.requestOk({
      op: "launch_tool",
      launch: { cwd: dir, model: "haiku", effort: "low" },
    });
    if (reply.outcome !== "done") throw new Error(`not done: ${JSON.stringify(reply)}`);
    expect(reply.exit_code).toBe(0);
    const read = parseWith(jsonText(LaunchCommandInputSchema), reply.stdout);
    if (!read.ok) throw new Error(read.failure.summary);
    expect(read.value).toEqual({
      cwd: dir,
      model: "haiku",
      effort: "low",
      session_id: reply.session_id ?? "missing",
    });
  });

  // 何を保証するか: 待機時間を超えた起動は running を返し、起動コマンド終了時に
  // 結果を呼び出し元セッションの会話へ daemon からの通知として送る。本文は
  // 同期時のツール結果と同じ JSON。
  test("a launch past the wait is answered running, and its outcome is told when it ends", async () => {
    const dir = fs.realpathSync(tmp("ccmsg-launch-tool-"));
    const ctx = await daemon(launcherConfig(gatedCommand(dir), dir));
    ctx.daemon.toolWaitMs = 50;
    const { h, c } = await liveSession(ctx);
    expect(await c.requestOk({ op: "launch_tool", launch: { cwd: dir, continue: true } })).toEqual({
      ok: true,
      outcome: "running",
    });
    await releaseGate(dir);
    const frame = await h.nextUser();
    const { attrs, body } = parseEnvelope(frame.message.content);
    expect(attrs.from).toBe("ccmsg:daemon");
    const told = JSON.stringify({
      exit_code: 0,
      stdout: JSON.stringify({ cwd: dir, continue: true }),
      stderr: "",
    });
    expect(body).toContain(`ccmsg の launch (cwd: ${dir}) が終わった: ${told}`);
  });

  // 何を保証するか: subagent からの起動結果はその subagent 宛て。subagent へ
  // 届けられない場合 (ここでは module がその subagent は無いと答える) は、
  // main には送らず daemon.log に残す。
  test("a subagent's launch past the wait is told to it, and logged when it cannot be", async () => {
    const dir = fs.realpathSync(tmp("ccmsg-launch-tool-"));
    const ctx = await daemon(launcherConfig(gatedCommand(dir), dir));
    ctx.daemon.toolWaitMs = 50;
    const { h, c, run } = await liveSession(ctx);
    expect(
      await c.requestOk({
        op: "launch_tool",
        launch: { cwd: dir, continue: true },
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
      new RegExp(`launch_tool: told ${SID} agent a1: (not_delivered|unconfirmed)`),
    );
    expect(h.frames.filter((f) => f.type === "user")).toEqual([]);
  });

  // 何を保証するか: 起動前に拒否する条件は session_launch と同じ error を返す。
  // user role は拒否する (ユーザーからの起動は session_launch を使う)。
  test("a refused launch answers the error; the user role is refused", async () => {
    const dir = fs.realpathSync(tmp("ccmsg-launch-tool-"));
    const ctx = await daemon(launcherConfig(echoCommand(dir), dir));
    const { c } = await liveSession(ctx);
    expect(
      await c.request({ op: "launch_tool", launch: { cwd: path.join(dir, "no"), continue: true } }),
    ).toMatchObject({ ok: false, error: { code: "invalid_args" } });
    const user = await userConn(ctx);
    cleanups.push(() => user.close());
    expect(await user.request({ op: "launch_tool", launch: { cwd: dir, continue: true } })).toEqual(
      { ok: false, error: { code: "bad_request", msg: "op 'launch_tool' requires session role" } },
    );
  });
});

describe("launch_tool and the current login", () => {
  // 何を保証するか: tool `launch` による起動の直前に、現在のログインを読み直す
  // (DR-0074 §9 の契機)。読み取りは差し替え (createLoginWatch) で数える。
  test("a launch reads the current login again", async () => {
    const dir = fs.realpathSync(tmp("ccmsg-launch-tool-"));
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
      op: "launch_tool",
      launch: { cwd: dir, model: "haiku", effort: "low", prompt: "p" },
    });
    expect(reply.outcome).toBe("done");
    expect(reads).toBe(1);
  });
});
