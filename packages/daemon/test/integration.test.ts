// Integration: a real daemon spawned in a temp dir, exercised over UDS.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  connect,
  spawnDaemonProc,
  startTestDaemon,
  stopTestDaemon,
  type DaemonCtx,
  type TestClient,
  sessionConn,
  userConn,
} from "./helpers.ts";

// Session ids must be UUID-shaped (the daemon rejects anything else at hello).
const A = "aaaaaaaa-0000-4000-8000-000000000000";

/** A session whose repo / ws / cwd are named after its sid. */
function session(ctx: DaemonCtx, sid: string): Promise<TestClient> {
  return sessionConn(ctx, sid, { cwd: `/tmp/${sid}` });
}
describe("wire protocol integration", () => {
  test("ping reports provenance: exe is this bun executable, script is this daemon's entry file", async () => {
    const ctx = await startTestDaemon();
    try {
      const c = await connect(ctx.sock);
      const pong = await c.requestOk({ op: "ping" });
      // exe: the running daemon subprocess's own bun executable — same
      // interpreter this test harness spawned it with (process.execPath),
      // not a hardcoded guess at a bun install location.
      expect(pong.exe).toBe(process.execPath);
      // script: the daemon's entry file — real fs path, ends in the entry
      // module's own filename (index.ts, per spawnDaemonProc's argv).
      expect(pong.script).toBeTruthy();
      expect(pong.script?.endsWith("index.ts")).toBe(true);
      expect(fs.existsSync(pong.script ?? "")).toBe(true);
      // home: the daemon user's home, which `~/` link targets expand against —
      // the HOME the daemon was started with (testHomeEnv), not this
      // harness's.
      expect(pong.home).toBe(path.join(ctx.dataDir, "home"));
      expect(pong.home).not.toBe(os.homedir());
    } finally {
      await stopTestDaemon(ctx);
    }
  });

  test("flock guarantees a single instance: the second daemon process fails to start", async () => {
    const ctx = await startTestDaemon();
    try {
      const firstPid = ctx.proc.pid;
      // a second daemon over the same state dir must lose the lock and exit(0) without binding
      const second = spawnDaemonProc(ctx.stateDir, ctx.dataDir);
      const code = await second.exited;
      expect(code).toBe(0);

      // the original is still the one serving: ping reports the first process's pid
      const c = await connect(ctx.sock);
      const pong = await c.requestOk({ op: "ping" });
      expect(pong.pid).toBe(firstPid);
      c.close();
    } finally {
      await stopTestDaemon(ctx);
    }
  });

  test("graceful shutdown notifies connected clients and removes the socket", async () => {
    const ctx = await startTestDaemon();
    try {
      const aSub = await session(ctx, A);
      await aSub.request({ op: "subscribe" });

      const ctl = await connect(ctx.sock);
      const ack = await ctl.request({
        op: "shutdown",
        reason: "test",
      });
      expect(ack.ok).toBe(true);

      // connected clients get a restarting signal so modules know to name their runs again (DR-0002 §4)
      const restart = await aSub.readEventUntil("restarting");
      expect(restart.ev.reason).toBe("test");

      // the daemon exits cleanly and unlinks its socket
      const code = await ctx.proc.exited;
      expect(code).toBe(0);
      expect(fs.existsSync(ctx.sock)).toBe(false);
    } finally {
      await stopTestDaemon(ctx);
    }
  });
});

describe("error handling & boundaries", () => {
  test("bad input errors cleanly; a request before hello is hello_required", async () => {
    const ctx = await startTestDaemon();
    try {
      // malformed request line -> bad_request (not a crash)
      const c = await connect(ctx.sock);
      c.writeRaw("this is not json\n");
      expect(await c.readEvent()).toMatchObject({ ok: false, error: { code: "bad_request" } });
      // a JSON object without an op is also bad_request
      c.writeRaw(`${JSON.stringify({ foo: 1 })}\n`);
      expect(await c.readEvent()).toMatchObject({ ok: false, error: { code: "bad_request" } });
      c.close();

      // identity-bearing op before hello -> hello_required
      const d = await connect(ctx.sock);
      const early = await d.requestError({ op: "subscribe" });
      expect(early.error.code).toBe("hello_required");
      d.close();
    } finally {
      await stopTestDaemon(ctx);
    }
  });

  // The room ops are gone (DR-0076): an op that reads or writes a room is not
  // an op the daemon reads, for either role.
  test("a room op is refused as unknown, and nothing is written", async () => {
    const ctx = await startTestDaemon();
    try {
      const u = await userConn(ctx);
      const s = await session(ctx, A);
      const writes = [
        { op: "post", room: "r1", msg: "x" },
        { op: "reply", room: "r1", mid: 1, msg: "x" },
        { op: "create_room", members: [A] },
        { op: "next_room", room: "r1" },
        { op: "set_title", room: "r1", title: "t" },
        { op: "archive_room", room: "r1", archived: true },
        { op: "kick", room: "r1", id: "a1" },
        { op: "leave", room: "r1" },
        { op: "invite", room: "r1", sid: A },
        { op: "rooms" },
        { op: "room_history", room: "r1" },
        { op: "read", room: "r1", mids: "1" },
      ];
      for (const c of [u, s]) {
        for (const write of writes) {
          const refusal = await c.requestRefusal(write);
          // the refusal names the op that is not served
          expect({ code: refusal.error.code, msg: refusal.error.msg }).toEqual({
            code: "invalid_args",
            msg: `op: unknown op: ${write.op}`,
          });
        }
      }
      expect(fs.existsSync(path.join(ctx.dataDir, "rooms"))).toBe(false);
    } finally {
      await stopTestDaemon(ctx);
    }
  });

  // `<dataDir>/rooms/` is not the daemon's (DR-0076): a log left there stays
  // as it is through the daemon's work and its stop.
  test("a room log left in the data dir is left as it is", async () => {
    const ctx = await startTestDaemon();
    const file = path.join(ctx.dataDir, "rooms", "r1.jsonl");
    const log = `${JSON.stringify({ type: "msg", mid: 1, from: "u1", ts: "2026-08-01T00:00:00.000Z", msg: "left" })}\n`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, log);
      const u = await userConn(ctx);
      await u.requestOk({ op: "peers" });
      const shutdown = await connect(ctx.sock);
      await shutdown.request({ op: "shutdown", reason: "test" });
      expect(await ctx.proc.exited).toBe(0);
      expect(fs.readFileSync(file, "utf8")).toBe(log);
    } finally {
      await stopTestDaemon(ctx);
    }
  });

  // A webui left open across an upgrade sends a person's input under the op
  // names of its build; the refusal names the op it is now.
  test("a person's input under an earlier op name is refused with the op it is now", async () => {
    const ctx = await startTestDaemon();
    try {
      const u = await userConn(ctx);
      for (const [old, now] of [
        [{ op: "session_input", sid: A, text: "x" }, "user_prompt"],
        [{ op: "agent_input", sid: A, agent_id: "a1", text: "x" }, "user_message"],
      ] as const) {
        const refusal = await u.requestRefusal(old);
        expect({ code: refusal.error.code, msg: refusal.error.msg }).toEqual({
          code: "invalid_args",
          msg: `op: \`${old.op}\` は \`${now}\` に改名された。送ったのは古い版の ccmsg (起動時の plugin の hooks module、または開いたままの webui)。セッションを再起動すると最新の plugin が載る (webui はページを読み込み直す)`,
        });
      }
    } finally {
      await stopTestDaemon(ctx);
    }
  });
});
