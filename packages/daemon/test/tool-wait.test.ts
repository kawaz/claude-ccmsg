// The wait of the requests a tool's hook waits on (DR-0071 Q12): the hook's
// wait for its pipe's reply counts against its 10 s budget, so the daemon
// answers `send_message` and `agy_run` within TOOL_REPLY_WAIT_MS, as it does
// `launch_tool` (launch-tool.test.ts), and their work goes on past it.
//
// 何を保証するか (各 test の doc comment 参照):
//   - tool の待ちは hook の 10 秒の予算の内
//   - 待ちの内に配送が終わらなかった send_message は、宛先を unconfirmed で
//     答え、配送は続けて daemon.log に結果を書く
//   - 待ちの内に受け付けも断りもしなかった agy_run は running で答え、
//     受け付けた結果 (agyid・seq・ahead と、新しい会話なら agy の TMPDIR) を
//     呼んだセッションの会話へ daemon からの知らせとして入れる
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import { TOOL_REPLY_WAIT_MS } from "@ccmsg/protocol";
import { jsonText, parseWith } from "@ccmsg/protocol/parse";
import { perTestLivePid } from "../../testkit/src/live-pid.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";
import type { CcmsgConfig } from "../src/config.ts";
import {
  startInProcessDaemon,
  stopInProcessDaemon,
  type InProcessDaemon,
  type TestClient,
} from "./helpers.ts";
import { fakeHarness, parseEnvelope, sessionWithConfig, type FakeHarness } from "./peer-harness.ts";

const FAKE_AGY = fileURLToPath(new URL("./fake-agy.ts", import.meta.url));
const tmp = perTestTmpDir();
const SENDER = "aaaaaaaa-4444-4333-8444-555555555555";
const PEER = "bbbbbbbb-4444-4333-8444-555555555555";
/** This test process, and a second process: both run as long as the test. */
const LIVE_PID = process.pid;
const otherLivePid = perTestLivePid();

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

async function daemon(
  config: CcmsgConfig = {},
  env: Record<string, string> = {},
): Promise<InProcessDaemon> {
  const ctx = await startInProcessDaemon({ config, env });
  cleanups.push(async () => {
    const pids = ctx.daemon.agy.livePids();
    await stopInProcessDaemon(ctx, { keepBase: true });
    // agy outlives its daemon (DR-0066 §10): the test's are stopped here, and
    // their ends recorded before the state dir goes.
    for (const pid of pids) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // gone
      }
    }
    await ctx.daemon.agy.endsRecorded();
    fs.rmSync(ctx.base, { recursive: true, force: true });
  });
  return ctx;
}

/** The session `sid`, as a fake harness its messages are written into, and
 * a connection that said hello as it with a run named (it has a module). */
async function liveSession(
  ctx: InProcessDaemon,
  sid: string,
  pid: number,
): Promise<{ h: FakeHarness; c: TestClient }> {
  const h = fakeHarness(sid, { pid });
  cleanups.push(() => h.dispose());
  const c = await sessionWithConfig(ctx, sid, h.configDir);
  await c.requestOk({
    op: "sidecar_hello",
    run_id: `run${sid.slice(0, 4)}`,
    started_at: Date.now(),
  });
  cleanups.push(() => c.close());
  return { h, c };
}

async function untilLogged(ctx: InProcessDaemon, pattern: RegExp): Promise<string> {
  for (let i = 0; i < 200; i++) {
    const log = fs.readFileSync(ctx.daemon.paths.log, "utf8");
    if (pattern.test(log)) return log;
    await Bun.sleep(25);
  }
  throw new Error(`not logged: ${String(pattern)}`);
}

describe("the wait of a tool's request", () => {
  // 何を保証するか: tool の hook は返事の待ちが 10 秒の予算に数えられるので、
  // daemon の待ちはその内に収まり、module の待ち (1 秒上) も収まる。
  test("is inside a hook's 10 s budget, and the daemon's default", async () => {
    expect(TOOL_REPLY_WAIT_MS).toBeLessThan(10_000 - 1_000);
    const ctx = await daemon();
    expect(ctx.daemon.toolWaitMs).toBe(TOOL_REPLY_WAIT_MS);
  });

  // 何を保証するか: 待ちの内に配送が終わらなかった send_message は、宛先の
  // セッションを unconfirmed (tool は「届いたか確かめられなかった」と返す) で
  // 答え、配送は続く (宛先に届く)。終わった配送の結果は daemon.log に残る。
  test("a send not delivered within the wait is answered unconfirmed, and goes on", async () => {
    const ctx = await daemon();
    ctx.daemon.toolWaitMs = 1;
    const { c } = await liveSession(ctx, SENDER, LIVE_PID);
    const peer = await liveSession(ctx, PEER, otherLivePid());
    expect(
      await c.requestOk({ op: "send_message", to: { session_id: PEER }, text: "late hi" }),
    ).toEqual({ ok: true, results: [{ sid: PEER, outcome: "unconfirmed" }] });
    const frame = await peer.h.nextUser();
    expect(parseEnvelope(frame.message.content).body).toContain("late hi");
    await untilLogged(
      ctx,
      new RegExp(`send_message from ${SENDER}: ended after its answer: ${PEER} delivered`),
    );
  });

  // 何を保証するか: agy の起動 (init の待ち) が待ちを超えた agy_run は running で
  // 答え、受け付けた時に agyid・seq・ahead と、新しい会話の agy の TMPDIR (呼んだ
  // セッションの TMPDIR の下に作ったもの、§2) を呼んだセッションの会話へ daemon
  // からの知らせとして入れる (DR-0066 §6、launch の running と同じ経路)。
  test("an agy run not taken within the wait is answered running, and told when taken", async () => {
    const work = fs.realpathSync(tmp("ccmsg-tool-wait-"));
    const sessionTmpdir = fs.realpathSync(tmp("ccmsg-tool-wait-session-"));
    const ctx = await daemon({ agy: { command: [process.execPath, FAKE_AGY] } });
    ctx.daemon.toolWaitMs = 1;
    const { h, c } = await liveSession(ctx, SENDER, LIVE_PID);
    expect(
      await c.requestOk({
        op: "agy_run",
        run: { prompt: "hello", model: "carbon", cwd: work },
        tmpdir: sessionTmpdir,
      }),
    ).toEqual({ ok: true, outcome: "running" });
    const frame = await h.nextUser();
    const { attrs, body } = parseEnvelope(frame.message.content);
    expect(attrs.from).toBe("ccmsg:daemon");
    const prefix = "ccmsg の agy の run を受け付けた: ";
    const at = body.indexOf(prefix);
    expect(at).toBeGreaterThanOrEqual(0);
    const taken = parseWith(
      jsonText(
        v.object({ agyid: v.string(), seq: v.number(), ahead: v.number(), tmpdir: v.string() }),
      ),
      body.slice(at + prefix.length).split("\n")[0] ?? "",
    );
    if (!taken.ok) throw new Error(taken.failure.summary);
    expect(taken.value.seq).toBe(1);
    expect(taken.value.ahead).toBe(0);
    expect(fs.readdirSync(sessionTmpdir).map((name) => `${sessionTmpdir}/${name}`)).toEqual([
      taken.value.tmpdir,
    ]);
    await untilLogged(ctx, new RegExp(`agy_run: told ${SENDER}: delivered`));
  });

  // 何を保証するか: 待ちを超えて断られた agy_run (ここでは agy が init の前に
  // 終わる、A23) は、断りの文 (tool が同期で返すのと同じ agyRefusalText) を
  // 知らせで入れる。
  test("an agy run refused after the wait is told with the refusal's words", async () => {
    const work = fs.realpathSync(tmp("ccmsg-tool-wait-"));
    const sessionTmpdir = fs.realpathSync(tmp("ccmsg-tool-wait-session-"));
    const ctx = await daemon(
      { agy: { command: [process.execPath, FAKE_AGY] } },
      { FAKE_AGY_MODE: "fail_before_init" },
    );
    ctx.daemon.toolWaitMs = 1;
    const { h, c } = await liveSession(ctx, SENDER, LIVE_PID);
    expect(
      await c.requestOk({
        op: "agy_run",
        run: { prompt: "hello", model: "carbon", cwd: work },
        tmpdir: sessionTmpdir,
      }),
    ).toEqual({ ok: true, outcome: "running" });
    const { body } = parseEnvelope((await h.nextUser()).message.content);
    expect(body).toContain("ccmsg の agy の run が終わり、受け付けなかった: ");
  });
});
