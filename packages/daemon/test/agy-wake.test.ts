// conversation_wake (DR-0066 §7, K16, K17, DR-0077 §16): the module asks it
// once the session's main conversation stopped with a text it added (an agy
// response, a watch notice) not read, and the daemon writes the wake of no
// content into that session's peer socket. `agy_wake` is the same request
// under the name a module bundled before conversation_wake asks it by.
//
// 保証内容:
//   - リクエストしたセッション自身の peer socket に、本文 `.` のみの user frame
//     (封筒・`from`・`msg_id` 無し) を書き込む。宛先は接続のセッションで、引数で選択できない
//   - 書き込めたか (`woken`) を返し、daemon.log に記録する
//   - session role の接続のみがリクエストできる
//   - 旧名の agy_wake も同じに扱う (それを送る版の module のセッションが居る間)
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import {
  startInProcessDaemon,
  stopInProcessDaemon,
  type InProcessDaemon,
  type TestClient,
  userConn,
} from "./helpers.ts";
import { fakeHarness, sessionWithConfig, type FakeHarness } from "./peer-harness.ts";
import { perTestLivePid } from "../../testkit/src/live-pid.ts";

const SESSION = "aaaaaaaa-4444-4333-8444-666666666666";
const OTHER = "bbbbbbbb-4444-4333-8444-666666666666";
/** A second process that runs as long as the test, as the other session's. */
const otherLivePid = perTestLivePid();

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

async function daemon(): Promise<InProcessDaemon> {
  const ctx = await startInProcessDaemon({});
  cleanups.push(() => stopInProcessDaemon(ctx));
  return ctx;
}

/** The session `sid`, as a fake harness its peer socket is, and a
 * connection that said hello as it with a run named. */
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

describe("agy_wake", () => {
  test("writes the bare wake into the asking session's own peer socket", async () => {
    const ctx = await daemon();
    const asking = await liveSession(ctx, SESSION, process.pid);
    const other = await liveSession(ctx, OTHER, otherLivePid());
    expect(await asking.c.requestOk({ op: "agy_wake" })).toEqual({ ok: true, woken: true });
    expect(await asking.h.nextBare()).toEqual({
      type: "user",
      session_id: SESSION,
      message: { content: "." },
    });
    expect(other.h.frames).toEqual([]);
    expect(fs.readFileSync(ctx.daemon.paths.log, "utf8")).toContain(`agy_wake: ${SESSION} woken`);
  });

  test("conversation_wake does the same, and is logged under its name", async () => {
    const ctx = await daemon();
    const asking = await liveSession(ctx, SESSION, process.pid);
    expect(await asking.c.requestOk({ op: "conversation_wake" })).toEqual({
      ok: true,
      woken: true,
    });
    expect(await asking.h.nextBare()).toEqual({
      type: "user",
      session_id: SESSION,
      message: { content: "." },
    });
    expect(fs.readFileSync(ctx.daemon.paths.log, "utf8")).toContain(
      `conversation_wake: ${SESSION} woken`,
    );
  });

  test("a session with no peer socket to write is answered not woken", async () => {
    const ctx = await daemon();
    const { h, c } = await liveSession(ctx, SESSION, process.pid);
    h.dispose();
    expect(await c.requestOk({ op: "agy_wake" })).toEqual({ ok: true, woken: false });
    expect(fs.readFileSync(ctx.daemon.paths.log, "utf8")).toContain(
      `agy_wake: ${SESSION} not woken`,
    );
  });

  test("is refused to a user connection", async () => {
    const ctx = await daemon();
    const user = await userConn(ctx);
    cleanups.push(() => user.close());
    expect(await user.requestError({ op: "agy_wake" })).toMatchObject({
      ok: false,
      error: { code: "bad_request" },
    });
  });
});
