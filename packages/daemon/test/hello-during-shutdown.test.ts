// hello during the daemon's shutdown (DR-0002 §4).
//
// 何を保証するか: 終了の処理中の daemon は、利用者とセッションのどちらの hello も
// daemon_shutting_down で拒否し、拒否を daemon.log に記録する。hello 不要の ping には
// 応答する (クライアントが版を読み、`ccmsg status` が pid を表示するため)。終了の処理を
// 開始する前に hello を済ませた接続は、終了の処理中も応答を受け取る。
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

  test("leaves a ping answered and a connection that said hello before served", async () => {
    const { ctx, before } = await daemonHeldInShutdown();
    const after = await connect(ctx.sock);
    cleanups.push(async () => after.close());
    expect((await after.requestOk({ op: "ping" })).pid).toBe(process.pid);
    expect((await before.requestOk({ op: "peers" })).ok).toBe(true);
  });
});
