// hello during the daemon's shutdown (DR-0002 §4).
//
// 何を保証するか: 終了の処理中の daemon は、利用者とセッションのどちらの hello も、
// protocol の major が違う hello も daemon_shutting_down で拒否し (major の違いより先に
// 判定する。major を上げる入れ替えでもクライアントが旧 daemon の終了を待つため)、拒否を
// daemon.log に記録する。hello 不要の ping には応答する (クライアントが版を読み、
// `ccmsg status` が pid を表示するため)。終了の処理を開始する前に hello を済ませた接続
// は、終了の処理中も応答を受け取る。POST /op の hello は対象外 (op-http.test.ts)。
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { ErrorCode, PROTOCOL_VERSION } from "@ccmsg/protocol";
import { shutdownDaemon } from "../src/server.ts";
import {
  connect,
  startInProcessDaemon,
  stopInProcessDaemon,
  userConn,
  type InProcessDaemon,
  type TestClient,
} from "./helpers.ts";

const SID = "cccccccc-0000-4000-8000-000000000003";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

/** An in-process daemon whose shutdown has begun and waits until the test
 * ends: a launch it took before the shutdown (the shutdown waits for the
 * launches). `before` said hello as the user before the shutdown began. */
async function daemonHeldInShutdown(): Promise<{
  ctx: InProcessDaemon;
  before: TestClient;
}> {
  const ctx = await startInProcessDaemon();
  let release = (): void => {};
  ctx.daemon.launches.add(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const before = await userConn(ctx);
  const stopping = shutdownDaemon(ctx.daemon, "test");
  cleanups.push(async () => {
    before.close();
    release();
    await stopping;
    await stopInProcessDaemon(ctx);
  });
  return { ctx, before };
}

describe("hello while the daemon is shutting down", () => {
  test("is refused as daemon_shutting_down for the user and a session, and logged", async () => {
    const { ctx } = await daemonHeldInShutdown();
    const user = await connect(ctx.sock);
    cleanups.push(async () => user.close());
    const asUser = await user.requestError({
      op: "hello",
      role: "user",
      protocol: PROTOCOL_VERSION,
    });
    expect(asUser.error.code).toBe(ErrorCode.daemon_shutting_down);
    expect(asUser.error.msg).toBe(
      "the daemon is shutting down; run the command again once it has exited",
    );
    const session = await connect(ctx.sock);
    cleanups.push(async () => session.close());
    const asSession = await session.requestError({
      op: "hello",
      role: "session",
      protocol: PROTOCOL_VERSION,
      sid: SID,
      cwd: "/tmp",
    });
    expect(asSession.error.code).toBe(ErrorCode.daemon_shutting_down);
    const log = fs.readFileSync(ctx.daemon.paths.log, "utf8");
    expect(log).toContain("hello from user refused: the daemon is shutting down");
    expect(log).toContain(`hello from ${SID} refused: the daemon is shutting down`);
    // Refused, the session is not registered.
    expect(ctx.daemon.sessions.has(SID)).toBe(false);
  });

  test("of another major is refused as daemon_shutting_down, not for its major", async () => {
    const { ctx } = await daemonHeldInShutdown();
    const c = await connect(ctx.sock);
    cleanups.push(async () => c.close());
    const refused = await c.requestRefusal({
      op: "hello",
      role: "session",
      sid: SID,
      protocol: { major: PROTOCOL_VERSION.major + 1, minor: 0 },
    });
    expect(refused.error.code).toBe(ErrorCode.daemon_shutting_down);
    expect(fs.readFileSync(ctx.daemon.paths.log, "utf8")).toContain(
      `hello from ${SID} refused: the daemon is shutting down`,
    );
  });

  test("of a session that names no sid is logged as such", async () => {
    const { ctx } = await daemonHeldInShutdown();
    const c = await connect(ctx.sock);
    cleanups.push(async () => c.close());
    const refused = await c.requestError({
      op: "hello",
      role: "session",
      protocol: PROTOCOL_VERSION,
    });
    expect(refused.error.code).toBe(ErrorCode.daemon_shutting_down);
    const log = fs.readFileSync(ctx.daemon.paths.log, "utf8");
    expect(log).toContain(
      "hello from a session that named no sid refused: the daemon is shutting down",
    );
    expect(log).not.toContain("hello from undefined");
  });

  test("leaves a ping answered and a connection that said hello before served", async () => {
    const { ctx, before } = await daemonHeldInShutdown();
    const after = await connect(ctx.sock);
    cleanups.push(async () => after.close());
    expect((await after.requestOk({ op: "ping" })).pid).toBe(process.pid);
    expect((await before.requestOk({ op: "peers" })).ok).toBe(true);
  });
});
