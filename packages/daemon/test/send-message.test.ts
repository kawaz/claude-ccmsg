// send_message / peer_list (DR-0039 §3) over stand-in runs and deliveries: which
// session a send's id reaches, what its runs get, and what a send says of it,
// and which sessions a list takes.
// Then send_message through a daemon, with fake harnesses (peer-harness.ts) as
// the recipients; their state files name live pids (this test process and
// its parent) because only running processes are sent to.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionInputReadiness } from "@ccmsg/protocol";
import type { BareResult, InjectFrame, InjectResult } from "../src/peer-inject.ts";
import {
  lateResult,
  listPeers,
  type SendMessageDeps,
  sendToPeers,
  type WakeDeps,
  wakeSession,
} from "../src/send-message.ts";
import { createSerial } from "../src/serial.ts";
import type { SessionRun } from "../src/session-runs.ts";
import {
  connect,
  daemonLogOf,
  reportLeftOutReads,
  sessionHello,
  stageClock,
  type DaemonCtx,
  startTestDaemon,
  stopTestDaemon,
  type TestClient,
  userConn,
} from "./helpers.ts";
import {
  fakeHarness as spawnHarness,
  parseEnvelope,
  sessionWithConfig,
  type FakeHarness,
} from "./peer-harness.ts";
import { perTestLivePid } from "../../testkit/src/live-pid.ts";

const ME = "aaaaaaaa-0000-4000-8000-000000000001";
const A = "bbbbbbbb-0000-4000-8000-000000000002";
const B = "cccccccc-0000-4000-8000-000000000003";

function run(sid: string, pid: number, fields: { cwd?: string; name?: string } = {}): SessionRun {
  return { configDir: "/cfg", sid, pid, ...fields };
}

/** Deps over `runs`, where `/link` is a symlink to `/work` (a realpath drops
 * a trailing `/`, as the file system's does), `modules` have a
 * hooks module, and each run's delivery answers what `answers` says for its
 * pid (delivered when it says nothing). */
function deps(
  runs: SessionRun[],
  options: {
    modules?: string[];
    answers?: Record<number, InjectResult>;
    readiness?: SessionInputReadiness;
  } = {},
): SendMessageDeps & { frames: { pid: number; frame: InjectFrame }[] } {
  const frames: { pid: number; frame: InjectFrame }[] = [];
  let mid = 0;
  return {
    frames,
    runs: async () => runs,
    realpath: async (dir) => {
      const bare = dir.length > 1 ? dir.replace(/\/+$/, "") : dir;
      return bare === "/link" ? "/work" : bare === "/gone" ? undefined : bare;
    },
    hasModule: (sid) => (options.modules ?? [A, B, ME]).includes(sid),
    readiness: () => options.readiness ?? { kind: "ended" },
    issueMid: () => `i/${String(++mid)}`,
    // No send here names an agent id (send-message-agent.test.ts does).
    sendToAgent: async () => {
      throw new Error("a send without an agent id went to an agent");
    },
    deliver: async (r, frame) => {
      frames.push({ pid: r.pid, frame });
      return options.answers?.[r.pid] ?? { outcome: "delivered" };
    },
    inOrder: createSerial(),
    log: () => {},
  };
}

// A delivery not ended within the tool's wait is answered unconfirmed for the
// session the send named. Its row is spelled as the rows of a delivery that
// ended are, so the tool's reader sees the same name and directory on the late
// row as on the others; what no run gives is left out, as there.
describe("lateResult", () => {
  test("is spelled with the name and the directory (as a realpath) the live runs give", async () => {
    const d = deps([run(A, 2, { name: "x", cwd: "/link" }), run(B, 3)]);
    expect(await lateResult(A, d)).toEqual({
      sid: A,
      name: "x",
      cwd: "/work",
      outcome: "unconfirmed",
    });
  });

  test("leaves out what no run gives", async () => {
    const d = deps([run(A, 2, { name: "x" }), run(B, 3, { cwd: "/work" }), run(ME, 1)]);
    expect(await lateResult(A, d)).toEqual({ sid: A, name: "x", outcome: "unconfirmed" });
    expect(await lateResult(B, d)).toEqual({ sid: B, cwd: "/work", outcome: "unconfirmed" });
    expect(await lateResult(ME, d)).toEqual({ sid: ME, outcome: "unconfirmed" });
  });

  test("is the sid alone when no live run serves the session", async () => {
    expect(await lateResult(A, deps([run(B, 3, { name: "y" })]))).toEqual({
      sid: A,
      outcome: "unconfirmed",
    });
  });
});

describe("sendToPeers", () => {
  test("a session id reaches the session alone, spelled with its directory as a realpath", async () => {
    const d = deps([
      run(ME, 1, { cwd: "/work" }),
      run(A, 2, { cwd: "/link" }),
      run(B, 3, { cwd: "/link" }),
    ]);
    expect(await sendToPeers({ from: ME, to: { session_id: A }, text: "t" }, d)).toEqual([
      { sid: A, cwd: "/work", outcome: "delivered" },
    ]);
    expect(d.frames.map((f) => f.pid)).toEqual([2]);
    expect(d.frames[0]?.frame.content).toContain(`from="ccmsg:${ME}"`);
  });

  test("a session id reaches every run of the session, and its name is spelled", async () => {
    const runs = [run(A, 2, { name: "x" }), run(A, 4, { name: "x" }), run(B, 3, { name: "x" })];
    const d = deps(runs);
    expect(await sendToPeers({ from: ME, to: { session_id: A }, text: "t" }, d)).toEqual([
      { sid: A, name: "x", outcome: "delivered" },
    ]);
    expect(d.frames.map((f) => f.pid)).toEqual([2, 4]);
  });

  // One run that took it is the session's delivery; one cut off part-way
  // leaves it unconfirmed; failures report the first of refused, unreachable,
  // no_status_socket, no_peer_socket.
  test("a session's runs come to one result", async () => {
    const runs = [run(A, 2), run(A, 4), run(B, 3), run(B, 5)];
    const answers: Record<number, InjectResult> = {
      2: { outcome: "unconfirmed" },
      4: { outcome: "unavailable", cause: "no_peer_socket", lookup: "no_state_file" },
      3: { outcome: "unavailable", cause: "no_peer_socket", lookup: "no_state_file" },
      5: { outcome: "refused" },
    };
    expect(
      await sendToPeers({ from: ME, to: { session_id: A }, text: "t" }, deps(runs, { answers })),
    ).toEqual([{ sid: A, outcome: "unconfirmed" }]);
    expect(
      await sendToPeers({ from: ME, to: { session_id: B }, text: "t" }, deps(runs, { answers })),
    ).toEqual([{ sid: B, outcome: "not_delivered", reason: "refused" }]);
  });

  test("a session without a hooks module is not sent to", async () => {
    const d = deps([run(A, 2)], { modules: [] });
    expect(await sendToPeers({ from: ME, to: { session_id: A }, text: "t" }, d)).toEqual([
      { sid: A, outcome: "not_delivered", reason: "no_module" },
    ]);
    expect(d.frames).toEqual([]);
  });

  test("a session named by id that no run serves says why", async () => {
    const changed = deps([], { readiness: { kind: "session_changed" } });
    expect(await sendToPeers({ from: ME, to: { session_id: A }, text: "t" }, changed)).toEqual([
      { sid: A, outcome: "not_delivered", reason: "session_changed" },
    ]);
    expect(await sendToPeers({ from: ME, to: { session_id: A }, text: "t" }, deps([]))).toEqual([
      { sid: A, outcome: "not_delivered", reason: "ended" },
    ]);
  });

  test("the sender's own id says self, and sends nothing", async () => {
    const d = deps([run(ME, 1, { name: "me" })]);
    expect(await sendToPeers({ from: ME, to: { session_id: ME }, text: "t" }, d)).toEqual([
      { sid: ME, name: "me", outcome: "not_delivered", reason: "self" },
    ]);
    expect(await sendToPeers({ from: ME, to: { session_id: ME }, text: "t" }, deps([]))).toEqual(
      [],
    );
    expect(d.frames).toEqual([]);
  });

  // The order a session is sent to is the order the sends were asked for
  // (peer-inject.ts keeps it from there on), however long each takes to
  // read the runs: the first send's read here ends a task later than the
  // second's, which has nothing to wait for.
  test("deliveries to a session are asked for in the order the sends were", async () => {
    const d = deps([]);
    const reads = [
      new Promise<SessionRun[]>((resolve) => setTimeout(() => resolve([run(A, 2)]), 0)),
      Promise.resolve([run(A, 2)]),
    ];
    const sends = { ...d, runs: () => reads.shift() ?? Promise.resolve([]) };
    const results = await Promise.all([
      sendToPeers({ from: ME, to: { session_id: A }, text: "first" }, sends),
      sendToPeers({ from: ME, to: { session_id: A }, text: "second" }, sends),
    ]);
    expect(results).toEqual([
      [{ sid: A, outcome: "delivered" }],
      [{ sid: A, outcome: "delivered" }],
    ]);
    expect(d.frames.map((f) => parseEnvelope(f.frame.content).body)).toEqual(["first", "second"]);
  });
});

// The wake after an agy response (DR-0066 §7): the text written bare to each
// run of the session, no envelope and no mid; woken when a run took it whole.
describe("wakeSession", () => {
  function wakeDeps(
    runs: SessionRun[],
    answers: Record<number, BareResult> = {},
  ): WakeDeps & { written: { pid: number; text: string }[] } {
    const written: { pid: number; text: string }[] = [];
    return {
      written,
      runs: async () => runs,
      realpath: async (dir) => dir,
      hasModule: () => true,
      deliverBare: async (r, text) => {
        written.push({ pid: r.pid, text });
        return answers[r.pid] ?? { outcome: "written" };
      },
      inOrder: createSerial(),
      log: () => {},
    };
  }

  test("writes the text as it is to every run of the session alone", async () => {
    const d = wakeDeps([run(A, 2), run(A, 4), run(B, 3)]);
    expect(await wakeSession({ sid: A, text: "." }, d)).toBe(true);
    expect(d.written).toEqual([
      { pid: 2, text: "." },
      { pid: 4, text: "." },
    ]);
  });

  test("woken when one run took it whole, not when none did", async () => {
    const runs = [run(A, 2), run(A, 4)];
    const failed: Record<number, BareResult> = {
      2: { outcome: "unavailable", cause: "unreachable" },
      4: { outcome: "uncertain" },
    };
    expect(await wakeSession({ sid: A, text: "." }, wakeDeps(runs, failed))).toBe(false);
    expect(
      await wakeSession(
        { sid: A, text: "." },
        wakeDeps(runs, { 2: { outcome: "unavailable", cause: "unreachable" } }),
      ),
    ).toBe(true);
  });

  test("a session no run serves is not woken, and nothing is written", async () => {
    const d = wakeDeps([run(B, 3)]);
    expect(await wakeSession({ sid: A, text: "." }, d)).toBe(false);
    expect(d.written).toEqual([]);
  });
});

describe("listPeers", () => {
  test("lists the sessions a send could reach, the sender marked, by sid", async () => {
    const runs = [run(B, 5, { cwd: "/link" }), run(B, 3, { cwd: "/link" }), run(ME, 1), run(A, 2)];
    expect(await listPeers(ME, {}, deps(runs, { modules: [B] }))).toEqual([
      { sid: ME, module: false, self: true },
      { sid: A, module: false, self: false },
      { sid: B, cwd: "/work", module: true, self: false },
    ]);
    expect((await listPeers(ME, { cwd_prefix: "/work" }, deps(runs))).map((p) => p.sid)).toEqual([
      B,
    ]);
  });

  // cwd_prefix picks every session under a directory at once (a repository's
  // worktrees, a whole tree), both sides as realpaths; the directory itself
  // is under its own prefix.
  describe("cwd_prefix", () => {
    const runs = [
      run(A, 2, { cwd: "/work" }),
      run(B, 3, { cwd: "/work/wt", name: "n" }),
      run(ME, 1, { cwd: "/workshop" }),
    ];
    const listed = async (filter: { cwd_prefix?: string }): Promise<string[]> =>
      (await listPeers(ME, filter, deps(runs))).map((p) => p.sid);

    test("a directory's prefix takes it and everything under it", async () => {
      expect(await listed({ cwd_prefix: "/work/wt" })).toEqual([B]);
      expect(await listed({ cwd_prefix: "/work/" })).toEqual([A, B]);
    });

    // Without the trailing `/` a prefix is a text prefix, so a sibling whose
    // name starts the same is taken too.
    test("without a trailing / a sibling of the same start is taken too", async () => {
      expect(await listed({ cwd_prefix: "/work" })).toEqual([ME, A, B]);
    });

    test("the prefix is read as a realpath, keeping its trailing /", async () => {
      expect(await listed({ cwd_prefix: "/link/" })).toEqual([A, B]);
    });

    test("a prefix nothing is under lists nothing", async () => {
      expect(await listed({ cwd_prefix: "/elsewhere/" })).toEqual([]);
    });
  });
});

describe("send_message through the daemon", () => {
  const T = 15000;
  const SENDER = "aaaaaaaa-2222-4333-8444-555555555555";
  const PEER = "bbbbbbbb-2222-4333-8444-555555555555";
  /** This test process, and a second process each test that needs one starts:
   * both run for as long as the test does. */
  const LIVE_PID = process.pid;
  const otherLivePid = perTestLivePid();

  const cleanups: (() => void | Promise<void>)[] = [];
  afterEach(async () => {
    for (const f of cleanups.splice(0).reverse()) await f();
  });

  function tempDir(prefix: string): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  function harness(sid: string, opts: Parameters<typeof spawnHarness>[1] = {}): FakeHarness {
    const h = spawnHarness(sid, opts);
    cleanups.push(() => h.dispose());
    return h;
  }

  async function daemon(): Promise<DaemonCtx> {
    const ctx = await startTestDaemon();
    cleanups.push(() => stopTestDaemon(ctx));
    return ctx;
  }

  /** Name a run of `sid` to the daemon, as its sidecar does, announcing the
   * session's config dir: the session then has a hooks module, the daemon
   * reaches it in that dir, and it is sent to. */
  async function withModule(ctx: DaemonCtx, sid: string, configDir: string): Promise<void> {
    const c = await sessionWithConfig(ctx, sid, configDir);
    await c.requestOk({ op: "sidecar_hello", run_id: "run1", started_at: Date.now() });
    cleanups.push(() => c.close());
  }

  async function send(from: TestClient, to: { session_id: string }, text: string) {
    return (await from.requestOk({ op: "send_message", to, text })).results;
  }

  test(
    "a session id reaches every run of the session",
    async () => {
      const ctx = await daemon();
      const b1 = harness(PEER, { pid: LIVE_PID });
      const b2 = harness(PEER, { pid: otherLivePid(), configDir: b1.configDir });
      await withModule(ctx, PEER, b1.configDir);
      const a = await sessionWithConfig(ctx, SENDER, b1.configDir);

      expect(await send(a, { session_id: PEER }, "to both")).toEqual([
        { sid: PEER, outcome: "delivered" },
      ]);
      const [first, second] = await Promise.all([b1.nextUser(), b2.nextUser()]);
      expect(parseEnvelope(first.message.content)).toEqual({
        attrs: {
          from: `ccmsg:${SENDER}`,
          "from-name": `ccmsg:${SENDER}`,
          "from-mode": "prompting",
          "ccmsg-mid": first.msg_id,
          "ccmsg-from": SENDER,
        },
        body: "to both",
      });
      expect(first.session_id).toBe(PEER);
      expect(second.msg_id).not.toBe(first.msg_id);
      expect(parseEnvelope(second.message.content).body).toBe("to both");
    },
    T,
  );

  test(
    "a result spells the session's directory as a realpath; the sender's own id is not sent to",
    async () => {
      const ctx = await daemon();
      const work = tempDir("ps-work-");
      const link = path.join(tempDir("ps-link-"), "ws");
      fs.symlinkSync(work, link);
      const ha = harness(SENDER, { pid: LIVE_PID, cwd: work });
      const hb = harness(PEER, { pid: otherLivePid(), cwd: link });
      await withModule(ctx, PEER, hb.configDir);
      const a = await sessionWithConfig(ctx, SENDER, ha.configDir);

      expect(await send(a, { session_id: PEER }, "hello")).toEqual([
        { sid: PEER, cwd: work, outcome: "delivered" },
      ]);
      expect(parseEnvelope(await hb.nextContent()).body).toBe("hello");

      expect(await send(a, { session_id: SENDER }, "me?")).toEqual([
        { sid: SENDER, cwd: work, outcome: "not_delivered", reason: "self" },
      ]);
      expect(ha.frames).toEqual([]);
    },
    T,
  );

  // A test daemon serves no config dir of its own, so the recipient's config
  // dir is known only from its own first hello: a later hello for the same
  // sid without config_dir (an older CLI, a subprocess that lost the
  // environment) must not forget it.
  test(
    "a re-hello without config_dir keeps the config dir the first hello announced",
    async () => {
      const ctx = await daemon();
      const hb = harness(PEER, { pid: LIVE_PID });
      await withModule(ctx, PEER, hb.configDir);
      await sessionWithConfig(ctx, PEER);
      const a = await sessionWithConfig(ctx, SENDER);
      expect(await send(a, { session_id: PEER }, "still here")).toEqual([
        { sid: PEER, outcome: "delivered" },
      ]);
      expect(parseEnvelope(await hb.nextContent()).body).toBe("still here");
    },
    T,
  );

  // DR-0034 §2: a daemon at another state dir than the default serves no
  // config dir of its own. A session announcing its config dir is reached
  // there alone; the sessions beside it, which never said they are this
  // daemon's, are not, even with a hooks module named.
  //
  // Both daemons here look for a run within a deadline (a send's read of the
  // state files, RUNS_SCAN_MS / INJECT_SCAN_MS), and a read that waits past
  // it comes to ended / no_peer_socket like a run that is not there. Their
  // async file reads run on bun's pool of threads (as many as the cores, 3 on
  // the macOS runner in CI), and whatever fills the pool for a second right
  // after a daemon starts makes them wait so, its event loop turning all the
  // while (docs/findings/2026-11-12-served-dir-send-test-pool-wait.md). On
  // macOS in CI this test takes under 1 s.
  //
  // So that a run that is slow again tells where the time went: one that
  // takes longer than SLOW_MS (its afterEach included, which bun counts in a
  // test's time) prints how long each stage took, from the start to the last
  // cleanup, and the two daemons' logs; and each daemon runs its fs probe
  // (fs-probe.ts) for its first seconds, whose lines in those logs tell a
  // wait for the pool from one for the file system.
  test(
    "a session in a dir another session announced is not reached; one in a dir CCMSG_CLAUDE_CONFIG_DIRS names is",
    async () => {
      const SLOW_MS = 1500;
      const PROBE = { CCMSG_TEST_FS_PROBE: "5000:100" };
      const stages = stageClock();
      const logs = { isolated: "", serving: "" };
      // Pushed first, so it runs once every other cleanup of the test has.
      cleanups.push(() => {
        stages.mark("harness disposed");
        if (stages.elapsedMs() <= SLOW_MS) return;
        console.error(`served dir test stages (ms): ${stages.text()}`);
        console.error(`isolated daemon.log:\n${logs.isolated}`);
        console.error(`serving daemon.log:\n${logs.serving}`);
      });
      const hb = harness(PEER, { pid: LIVE_PID });
      stages.mark("harness made");
      const isolated = await startTestDaemon(PROBE);
      cleanups.push(async () => {
        logs.isolated = daemonLogOf(isolated);
        await stopTestDaemon(isolated);
        stages.mark("isolated stopped");
      });
      stages.mark("isolated started");
      const peerRun = await connect(isolated.sock);
      stages.mark("isolated run connected");
      await sessionHello(peerRun, PEER);
      stages.mark("isolated run hello");
      await peerRun.requestOk({ op: "sidecar_hello", run_id: "run1", started_at: Date.now() });
      cleanups.push(() => {
        peerRun.close();
        stages.mark("isolated run closed");
      });
      stages.mark("isolated run named");
      const a = await sessionWithConfig(isolated, SENDER, hb.configDir);
      stages.mark("isolated sender hello");
      expect(await send(a, { session_id: PEER }, "not for you")).toEqual([
        { sid: PEER, outcome: "not_delivered", reason: "ended" },
      ]);
      stages.mark("isolated send");
      // The isolated daemon reads hb.configDir (SENDER announced it) and finds
      // PEER's run there, which is not reached because PEER never announced
      // the dir to it. A read that ran out of time or left the record out
      // would come to the same ended without that, so the read is to have
      // left nothing out.
      expect(reportLeftOutReads(isolated, "isolated")).toEqual([]);
      expect(hb.frames).toEqual([]);

      const serving = await startTestDaemon({ ...PROBE, CCMSG_CLAUDE_CONFIG_DIRS: hb.configDir });
      cleanups.push(async () => {
        logs.serving = daemonLogOf(serving);
        await stopTestDaemon(serving);
        stages.mark("serving stopped");
      });
      stages.mark("serving started");
      const servedRun = await connect(serving.sock);
      stages.mark("serving run connected");
      await sessionHello(servedRun, PEER);
      stages.mark("serving run hello");
      await servedRun.requestOk({ op: "sidecar_hello", run_id: "run1", started_at: Date.now() });
      cleanups.push(() => {
        servedRun.close();
        stages.mark("serving run closed");
      });
      stages.mark("serving run named");
      const b = await sessionWithConfig(serving, SENDER);
      stages.mark("serving sender hello");
      const served = await send(b, { session_id: PEER }, "served");
      stages.mark("serving send");
      if (served[0]?.outcome !== "delivered") {
        // Which lookup failed is in the daemon's log line for the delivery;
        // the isolated daemon's tells how its send came to ended.
        console.error(`serving daemon.log:\n${daemonLogOf(serving)}`);
        console.error(`isolated daemon.log:\n${daemonLogOf(isolated)}`);
      }
      expect(served).toEqual([{ sid: PEER, outcome: "delivered" }]);
      expect(parseEnvelope(await hb.nextContent()).body).toBe("served");
      stages.mark("frame read");
    },
    T,
  );

  test(
    "a run refusing while another takes it is delivered; every run refusing is refused",
    async () => {
      const ctx = await daemon();
      const b1 = harness(PEER, { pid: LIVE_PID });
      const b2 = harness(PEER, { pid: otherLivePid(), configDir: b1.configDir });
      await withModule(ctx, PEER, b1.configDir);
      b1.refuseWith = "denied";
      const a = await sessionWithConfig(ctx, SENDER, b1.configDir);
      expect(await send(a, { session_id: PEER }, "hi")).toEqual([
        { sid: PEER, outcome: "delivered" },
      ]);
      b2.refuseWith = "held";
      expect(await send(a, { session_id: PEER }, "hi")).toEqual([
        { sid: PEER, outcome: "not_delivered", reason: "refused" },
      ]);
    },
    T,
  );

  // The recipient stopped reading: the write runs out of time part-way, so
  // the message may yet arrive whole and is not called not delivered.
  test(
    "a write that does not finish in time is unconfirmed",
    async () => {
      const ctx = await daemon();
      const hb = harness(PEER, { pid: LIVE_PID, stall: true });
      await hb.listening;
      await withModule(ctx, PEER, hb.configDir);
      const a = await sessionWithConfig(ctx, SENDER, hb.configDir);
      expect(await send(a, { session_id: PEER }, "x".repeat(4 * 1024 * 1024))).toEqual([
        { sid: PEER, outcome: "unconfirmed" },
      ]);
    },
    T,
  );

  test(
    "a session whose process has ended is not sent to, and is said to have ended",
    async () => {
      const ctx = await daemon();
      const hb = harness(PEER);
      const a = await sessionWithConfig(ctx, SENDER, hb.configDir);
      expect(await send(a, { session_id: PEER }, "hi")).toEqual([
        { sid: PEER, outcome: "not_delivered", reason: "ended" },
      ]);
      expect(hb.frames).toEqual([]);
    },
    T,
  );

  // A session started with an earlier plugin may still send the ops that
  // carried a message before send_message (DR-0039 §3), or send_message under
  // its earlier name. They are not read, and the refusal says what became of
  // the op and that a restart loads the current plugin; the send that follows
  // on the same connection is the first thing to arrive.
  test(
    "an earlier client's message_send, address_send and peer_send are refused with what became of them, and nothing arrives",
    async () => {
      const ctx = await daemon();
      const hb = harness(PEER, { pid: LIVE_PID });
      await withModule(ctx, PEER, hb.configDir);
      const a = await sessionWithConfig(ctx, SENDER, hb.configDir);
      const restart =
        "送ったのは古い版の ccmsg (起動時の plugin の hooks module、または開いたままの webui)。セッションを再起動すると最新の plugin が載る (webui はページを読み込み直す)";
      for (const [old, became] of [
        [
          { op: "message_send", to: PEER, text: "old" },
          "は削除された (セッションへの送信は send tool)",
        ],
        [
          { op: "address_send", to: `ccmsg:${PEER}`, text: "old" },
          "は削除された (セッションへの送信は send tool)",
        ],
        [
          { op: "peer_send", to: { session_id: PEER }, text: "old" },
          "は `send_message` に改名された",
        ],
      ] as const) {
        const refusal = await a.requestRefusal(old);
        expect({ code: refusal.error.code, msg: refusal.error.msg }).toEqual({
          code: "invalid_args",
          msg: `op: \`${old.op}\` ${became}。${restart}`,
        });
      }
      expect(await send(a, { session_id: PEER }, "new")).toEqual([
        { sid: PEER, outcome: "delivered" },
      ]);
      expect(parseEnvelope(await hb.nextContent()).body).toBe("new");
      expect(hb.frames.filter((f) => f.type === "user")).toHaveLength(1);
    },
    T,
  );

  test(
    "invalid_args for a person, a blank text or no session id; hello first, for peer_list too",
    async () => {
      const ctx = await daemon();
      const a = await sessionWithConfig(ctx, SENDER);
      const u = await userConn(ctx);
      const to = { session_id: PEER };
      expect((await u.requestError({ op: "send_message", to, text: "hi" })).error.code).toBe(
        "invalid_args",
      );
      expect((await a.requestRefusal({ op: "send_message", to, text: " \n" })).error.code).toBe(
        "invalid_args",
      );
      // A send names its recipient by session id alone, and a field beside it
      // is refused rather than dropped.
      for (const named of [
        { cwd: "/w" },
        { name: "n" },
        { pid: LIVE_PID },
        { session_id: PEER, cwd: "/w" },
        { session_id: PEER, pid: LIVE_PID },
      ]) {
        expect(
          (await a.requestRefusal({ op: "send_message", to: named, text: "hi" })).error.code,
        ).toBe("invalid_args");
      }
      const raw = await connect(ctx.sock);
      expect((await raw.requestError({ op: "send_message", to, text: "hi" })).error.code).toBe(
        "hello_required",
      );
      expect((await raw.requestError({ op: "peer_list" })).error.code).toBe("hello_required");
    },
    T,
  );
});
