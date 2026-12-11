// conversation_wake (DR-0066 §7, K16, K17, DR-0077 §16): the module asks it
// once the session's main conversation stopped with a text it added (an agy
// response, a watch notice) not read, and the daemon writes the wake of no
// content into that session's peer socket. Its earlier name, agy_wake, is
// refused with the name it has now (RETIRED_OPS).
//
// 保証内容:
//   - リクエストしたセッション自身の peer socket に、本文 `.` のみの user frame
//     (封筒・`from`・`msg_id` 無し) を書き込む。宛先は接続のセッションで、引数で選択できない
//   - 書き込めたか (`woken`) を返し、daemon.log に記録する
//   - session role の接続のみがリクエストできる
//   - 旧名の agy_wake は受けず、改名先と再起動を伝えて断る。何も書き込まない
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import {
  startInProcessDaemon,
  stopInProcessDaemon,
  type InProcessDaemon,
  type TestClient,
  userConn,
} from "./helpers.ts";
import { openHarnessedRun } from "./module-run.ts";
import { sessionWithConfig, type FakeHarness } from "./peer-harness.ts";

const SESSION = "aaaaaaaa-4444-4333-8444-666666666666";
const OTHER = "bbbbbbbb-4444-4333-8444-666666666666";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

async function daemon(): Promise<InProcessDaemon> {
  const ctx = await startInProcessDaemon({});
  cleanups.push(() => stopInProcessDaemon(ctx));
  return ctx;
}

/** The session `sid`, as a fake harness its peer socket is, with a run
 * named (its harness the run's process), and a connection that said hello
 * as it. */
async function liveSession(
  ctx: InProcessDaemon,
  sid: string,
): Promise<{ h: FakeHarness; c: TestClient }> {
  const { run, h } = await openHarnessedRun(ctx, sid, {}, { runId: `run${sid.slice(0, 4)}` });
  cleanups.push(
    () => h.dispose(),
    () => run.close(),
  );
  const c = await sessionWithConfig(ctx, sid, h.configDir);
  cleanups.push(() => c.close());
  return { h, c };
}

describe("conversation_wake", () => {
  test("writes the bare wake into the asking session's own peer socket, and is logged", async () => {
    const ctx = await daemon();
    const asking = await liveSession(ctx, SESSION);
    const other = await liveSession(ctx, OTHER);
    expect(await asking.c.requestOk({ op: "conversation_wake" })).toEqual({
      ok: true,
      woken: true,
    });
    expect(await asking.h.nextBare()).toEqual({
      type: "user",
      session_id: SESSION,
      message: { content: "." },
    });
    expect(other.h.frames).toEqual([]);
    expect(fs.readFileSync(ctx.daemon.paths.log, "utf8")).toContain(
      `conversation_wake: ${SESSION} woken`,
    );
  });

  test("a session with no peer socket to write is answered not woken", async () => {
    const ctx = await daemon();
    const { h, c } = await liveSession(ctx, SESSION);
    h.dispose();
    expect(await c.requestOk({ op: "conversation_wake" })).toEqual({ ok: true, woken: false });
    expect(fs.readFileSync(ctx.daemon.paths.log, "utf8")).toContain(
      `conversation_wake: ${SESSION} not woken`,
    );
  });

  test("is refused to a user connection", async () => {
    const ctx = await daemon();
    const user = await userConn(ctx);
    cleanups.push(() => user.close());
    expect(await user.requestError({ op: "conversation_wake" })).toMatchObject({
      ok: false,
      error: { code: "bad_request" },
    });
  });

  // A session that loaded a module bundled before conversation_wake asks by
  // the earlier name: it is told the name the op has now and that a restart
  // loads the current plugin, and nothing is written.
  test("agy_wake is refused with the name it has now, and wakes nothing", async () => {
    const ctx = await daemon();
    const { h, c } = await liveSession(ctx, SESSION);
    const refused = await c.requestRefusal({ op: "agy_wake" });
    expect(refused.error.code).toBe("invalid_args");
    expect(refused.error.msg).toContain("`agy_wake` は `conversation_wake` に改名された");
    expect(refused.error.msg).toContain("セッションを再起動すると最新の plugin が載る");
    expect(await c.requestOk({ op: "ping" })).toMatchObject({ ok: true });
    expect(h.frames).toEqual([]);
  });
});
