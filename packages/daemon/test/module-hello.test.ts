// A hooks module's name of its run on its pipe (module_hello, DR-0071 §3–§4):
// the daemon reads the process at the other end of the connection, takes its
// parent as the Claude Code process, and checks the name against that
// process's `sessions/<pid>.json`. A name it takes makes the connection the
// session's, and the run live until the connection closes; a run its sidecar
// names too is one run (Q9).
//
// The pipe here is the real one (`ccmsg sidecar pipe`), started by this test
// process: the pipe's parent is this process, whose `sessions/<pid>.json` the
// tests write as Claude Code writes one.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  jsonText,
  JsonObjectSchema,
  parseWith,
  ModuleRequestEventSchema,
  PeerListResponseSchema,
  peersText,
  PROTOCOL_VERSION,
  type SidecarReply,
  type SidecarRequest,
} from "@ccmsg/protocol";
import { ownLogin } from "../src/login-identity.ts";
import { processStartedAt } from "../src/process-info.ts";
import { createLoginWatch } from "../src/server.ts";
import { listenOpHttp } from "../src/op-http.ts";
import { fakeSidecar, requestIn } from "./fake-sidecar.ts";
import {
  connect,
  type InProcessDaemon,
  refusedReply,
  sessionConn,
  startInProcessDaemon,
  stopInProcessDaemon,
  userConn,
} from "./helpers.ts";

const CLI = fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));
const SID = "0c000000-0000-4000-8000-000000000001";
const NEXT = "0c000000-0000-4000-8000-000000000002";
const RUN = "mgq1k2x3abcd1234";

const LineSchema = jsonText(JsonObjectSchema);

/** Write `<configDir>/sessions/<pid>.json` naming `sid`, as Claude Code
 * writes one for its process (and rewrites when /clear starts a new id):
 * `startedAt` after the process started, as Claude Code's is. */
function recordSession(
  configDir: string,
  pid: number,
  sid: string,
  startedAt: number = Date.now(),
): void {
  fs.mkdirSync(path.join(configDir, "sessions"), { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "sessions", `${String(pid)}.json`),
    JSON.stringify({ pid, sessionId: sid, cwd: "/tmp", startedAt, kind: "interactive" }),
  );
}

/** A module's name of its run as session `sid`. */
function nameOf(sid: string, configDir: string, extra: object = {}): object {
  return {
    op: "module_hello",
    sid,
    protocol: PROTOCOL_VERSION,
    ccmsg_version: "9.9.9",
    config_dir: configDir,
    run_id: RUN,
    started_at: 1_791_955_713_123,
    hyoui_session_id: "hy-1",
    ...extra,
  };
}

/** `ccmsg sidecar pipe` to `ctx`'s daemon, a child of this process, with the
 * lines it passes back read one at a time: the reply to each request asked,
 * and the pushes (`nextPush`) in the order they came. */
function openPipe(ctx: InProcessDaemon) {
  const proc = Bun.spawn([process.execPath, CLI, "sidecar", "pipe"], {
    env: { ...process.env, CCMSG_STATE_DIR: ctx.daemon.paths.stateDir },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let sent = 0;
  const pushes: Record<string, unknown>[] = [];
  async function line(): Promise<string> {
    for (;;) {
      const at = buffered.indexOf("\n");
      if (at >= 0) {
        const next = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        return next;
      }
      const { done, value } = await reader.read();
      if (done) throw new Error(`the pipe ended: ${await new Response(proc.stderr).text()}`);
      buffered += decoder.decode(value, { stream: true });
    }
  }
  return {
    proc,
    /** Send `request` and read the reply that names it. */
    async ask(request: object): Promise<Record<string, unknown>> {
      sent += 1;
      const id = `m${String(sent)}`;
      void proc.stdin.write(`${JSON.stringify({ ...request, request_id: id })}\n`);
      await proc.stdin.flush();
      for (;;) {
        const read = parseWith(LineSchema, await line());
        if (!read.ok) throw new Error(read.failure.summary);
        if (read.value.request_id === id) return read.value;
        if (read.value.ev !== undefined) pushes.push(read.value);
      }
    },
    /** The next push the daemon wrote on the pipe. */
    async nextPush(): Promise<Record<string, unknown>> {
      for (;;) {
        const pushed = pushes.shift();
        if (pushed !== undefined) return pushed;
        const read = parseWith(LineSchema, await line());
        if (!read.ok) throw new Error(read.failure.summary);
        if (read.value.ev !== undefined) pushes.push(read.value);
      }
    },
    async close(): Promise<void> {
      await proc.stdin.end();
      await proc.exited;
    },
  };
}

async function started(): Promise<{ ctx: InProcessDaemon; configDir: string }> {
  const ctx = await startInProcessDaemon();
  const configDir = path.join(ctx.base, "module-config");
  recordSession(configDir, process.pid, SID);
  return { ctx, configDir };
}

/** Wait until `done` holds, reading the daemon's state after each turn. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(done()).toBe(true);
}

describe("module_hello on a pipe", () => {
  test("taken: the connection is the session's, and the run is live with the checked pid", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      const reply = await pipe.ask(nameOf(SID, configDir, { cwd: ctx.base, branch: "b" }));
      expect(reply).toEqual({ ok: true, request_id: "m1" });
      const runs = ctx.daemon.sidecarRuns.liveOf(SID);
      expect(runs.map((r) => [r.runId, r.pid, r.hyouiSessionId])).toEqual([
        [RUN, process.pid, "hy-1"],
      ]);
      expect(ctx.daemon.sidecarRuns.namersOf(SID, RUN)).toEqual(["pipe"]);
      const user = await userConn(ctx);
      const row = (await user.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID);
      expect([row?.cwd, row?.ccmsg_version]).toEqual([fs.realpathSync(ctx.base), "9.9.9"]);
      user.close();
      // Session-role ops are served on the connection from here on.
      expect((await pipe.ask({ op: "peer_list" })).ok).toBe(true);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // 何を保証するか: run が名乗った hyoui の端末は、人の `peers` の行には
  // hyoui_session_id として載り、エージェントの `peers` tool が読む
  // peer_list の応答とその tool の文には載らない。run が去れば行からも消える。
  test("the terminal a run names is on the person's peers row, not in peer_list", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    const user = await userConn(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      const row = (await user.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID);
      expect(row?.hyoui_session_id).toBe("hy-1");

      const listed = parseWith(PeerListResponseSchema, await pipe.ask({ op: "peer_list" }));
      if (!listed.ok) throw new Error(listed.failure.summary);
      expect(listed.value.peers.map((p) => p.sid)).toContain(SID);
      expect(JSON.stringify(listed.value)).not.toContain("hy-1");
      expect(peersText(listed.value.peers)).not.toContain("hy-1");

      await pipe.close();
      await until(() => ctx.daemon.sidecarRuns.liveOf(SID).length === 0);
      const gone = (await user.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID);
      expect(gone?.hyoui_session_id).toBeUndefined();
    } finally {
      user.close();
      pipe.proc.kill();
      await stopInProcessDaemon(ctx);
    }
  });

  // 何を保証するか: セッションのログイン (DR-0074 §7) は、run を名乗った接続
  // の相手 (ここでは試験のプロセスの子の中継プロセス) の `asid` をカーネルから
  // 読んだ値と daemon 自身の `bootsessionuuid` であり、人の `peers` の行には
  // login として載る。エージェントの `peers` tool が読む peer_list の応答には
  // 載らない (エージェントのコンテキストに入れないため)。run が去れば行から
  // も消える。中継プロセスは試験のプロセスの子のため、値は試験のプロセスの
  // ログインと一致する。macOS 以外では読み取れないため載らない。peer_list に
  // 載らないことは OS によらず確認するため、その前に daemon 自身のログインと
  // run の asid を注入し、行に login が載った状態で確認する。
  test("the login of the process that names a run is on the person's peers row, not in peer_list", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    const user = await userConn(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      const row = (await user.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID);
      expect(row?.login).toEqual(ownLogin());

      const injected = { bootsessionuuid: "F43D1F64-B0CE-4F28-B399-0D881D03E2F0", asid: 4_242_424 };
      ctx.daemon.login = createLoginWatch(
        () => ctx.daemon,
        injected,
        async () => ({
          state: "known",
          asid: injected.asid,
        }),
      );
      for (const run of ctx.daemon.sidecarRuns.liveOf(SID)) run.asid = injected.asid;
      const injectedRow = (await user.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID);
      expect(injectedRow?.login).toEqual(injected);
      const listed = await pipe.ask({ op: "peer_list" });
      expect(listed.ok).toBe(true);
      expect(JSON.stringify(listed)).toContain(SID);
      expect(JSON.stringify(listed)).not.toContain(injected.bootsessionuuid);
      expect(JSON.stringify(listed)).not.toContain("4242424");

      await pipe.close();
      await until(() => ctx.daemon.sidecarRuns.liveOf(SID).length === 0);
      const gone = (await user.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID);
      expect(gone?.login).toBeUndefined();
    } finally {
      user.close();
      pipe.proc.kill();
      await stopInProcessDaemon(ctx);
    }
  });

  test("the run goes when the pipe's connection closes", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      await pipe.close();
      await until(() => ctx.daemon.sidecarRuns.liveOf(SID).length === 0);
    } finally {
      pipe.proc.kill();
      await stopInProcessDaemon(ctx);
    }
  });

  // DR-0071 §4: the process that names a session is the one whose record
  // names it. Another session's id is refused, and nothing is registered.
  test("a name the parent process does not run is refused as unknown_peer", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      const reply = await pipe.ask(nameOf(NEXT, configDir));
      expect(reply.ok).toBe(false);
      const refusal = refusedReply("module_hello", JSON.stringify(reply)).error;
      expect(refusal.code).toBe("unknown_peer");
      expect(refusal.msg).toBe(
        `process ${String(process.pid)} runs session ${SID}, not ${NEXT} (its id may have just changed: /clear, /resume)`,
      );
      expect(ctx.daemon.sidecarRuns.liveOf(NEXT)).toEqual([]);
      expect(ctx.daemon.sessions.has(NEXT)).toBe(false);
      // Nothing of a session is served on a connection whose name was refused.
      expect((await pipe.ask({ op: "peer_list" })).ok).toBe(false);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("a parent that is not a session in a dir the daemon reaches is refused", async () => {
    const { ctx } = await started();
    const pipe = openPipe(ctx);
    try {
      const elsewhere = path.join(ctx.base, "no-such-config");
      const reply = await pipe.ask(nameOf(SID, elsewhere));
      const refusal = refusedReply("module_hello", JSON.stringify(reply)).error;
      expect([refusal.code, refusal.msg]).toEqual([
        "unknown_peer",
        `process ${String(process.pid)} is not a Claude Code session in a config dir this daemon reaches`,
      ]);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // The parent's pid was an ended session's, whose record is still there:
  // the record was written before the parent started, and is not used.
  test("a parent that started after its record was written is refused", async () => {
    const { ctx, configDir } = await started();
    const ownStart = processStartedAt(process.pid);
    if (ownStart === undefined) throw new Error("this process's start cannot be read");
    recordSession(configDir, process.pid, SID, ownStart - 60_000);
    const pipe = openPipe(ctx);
    try {
      const reply = await pipe.ask(nameOf(SID, configDir));
      const refusal = refusedReply("module_hello", JSON.stringify(reply)).error;
      expect([refusal.code, refusal.msg]).toEqual([
        "unknown_peer",
        `process ${String(process.pid)} started after its sessions/${String(process.pid)}.json was written: the record is of an earlier process that had the pid`,
      ]);
      expect(ctx.daemon.sidecarRuns.liveOf(SID)).toEqual([]);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // A connection that is not a module's pipe: this process connects itself,
  // so the parent the daemon reads is the test runner's, which runs no
  // session. Naming this process's session from here is refused.
  test("a process that is not the session's child cannot name it", async () => {
    const { ctx, configDir } = await started();
    const client = await connect(ctx.sock);
    try {
      const refusal = await client.requestError({
        op: "module_hello",
        sid: SID,
        protocol: PROTOCOL_VERSION,
        config_dir: configDir,
        run_id: RUN,
        started_at: 1,
      });
      expect(refusal.error.code).toBe("unknown_peer");
      expect(ctx.daemon.sidecarRuns.liveOf(SID)).toEqual([]);
    } finally {
      client.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // DR-0071 Q3: /clear and /resume name the run again on the same pipe. The
  // daemon reads the same process's record again for each name.
  test("named again under a new id on the same pipe: the record is read again", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      // Before Claude Code has rewritten its record, the new id is refused.
      expect((await pipe.ask(nameOf(NEXT, configDir))).ok).toBe(false);
      recordSession(configDir, process.pid, NEXT);
      expect((await pipe.ask(nameOf(NEXT, configDir))).ok).toBe(true);
      expect(ctx.daemon.sidecarRuns.liveOf(SID)).toEqual([]);
      expect(ctx.daemon.sidecarRuns.liveOf(NEXT).map((r) => r.runId)).toEqual([RUN]);
      // The old id is the process's no more.
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(false);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // DR-0071 Q9: until the daemon's requests move to the pipe, the module
  // names its run on both its sidecar's connection and its pipe. One run.
  test("the run its sidecar names too is one run, live until both connections close", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    const sidecar = await sessionConn(ctx, SID, { config_dir: configDir });
    try {
      await sidecar.requestOk({
        op: "sidecar_hello",
        run_id: RUN,
        started_at: 1_791_955_713_123,
        config_dir: configDir,
        hyoui_session_id: "hy-1",
      });
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      expect(ctx.daemon.sidecarRuns.liveOf(SID).length).toBe(1);
      expect(ctx.daemon.sidecarRuns.namersOf(SID, RUN)).toEqual(["sidecar", "pipe"]);
      await pipe.close();
      await until(() => ctx.daemon.sidecarRuns.namersOf(SID, RUN).join() === "sidecar");
      expect(ctx.daemon.sidecarRuns.liveOf(SID).length).toBe(1);
      // The pid the pipe brought stays the run's.
      expect(ctx.daemon.sidecarRuns.liveOf(SID)[0]?.pid).toBe(process.pid);
      sidecar.close();
      await until(() => ctx.daemon.sidecarRuns.liveOf(SID).length === 0);
    } finally {
      sidecar.close();
      pipe.proc.kill();
      await stopInProcessDaemon(ctx);
    }
  });

  test("POST /op refuses it: it needs a connection that stays open", async () => {
    const { ctx, configDir } = await started();
    ctx.daemon.opHttp = listenOpHttp(ctx.daemon);
    try {
      const res = await fetch("http://ccmsg/op", {
        unix: ctx.daemon.paths.httpSock,
        method: "POST",
        body: JSON.stringify({
          ...nameOf(SID, configDir),
          hello: { sid: SID, protocol: PROTOCOL_VERSION },
        }),
      });
      const refusal = refusedReply("module_hello", await res.text()).error;
      expect(refusal.msg).toContain("op 'module_hello' needs a connection that stays open");
      expect(ctx.daemon.sidecarRuns.liveOf(SID)).toEqual([]);
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });
});

// DR-0071 §6 stage 2: the rows that go into the conversation and the
// replies to the daemon's requests come on the pipe, as the run named there.
describe("requests on a pipe", () => {
  const ROW = { uuid: "u-1", door: "prompt", message: { type: "user" } };

  test("transcript_push is the named session's; before the name it is refused", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      const early = await pipe.ask({ op: "transcript_push", rows: [ROW] });
      const refusal = refusedReply("transcript_push", JSON.stringify(early)).error;
      expect(refusal.code).toBe("hello_required");
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      expect(await pipe.ask({ op: "transcript_push", rows: [ROW] })).toEqual({
        ok: true,
        request_id: "m3",
      });
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // DR-0071 §6 stage 5: the module's permit tool asks permit_request on its
  // pipe, as the session the run is named as (the op takes a session alone,
  // DR-0040 §2); before the name it is refused, and nothing is asked.
  test("permit_request is the named session's; before the name it is refused", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    const permit = { blocked: "x", commands: [{ command: "git push" }], voice: "push の許可を" };
    try {
      const early = await pipe.ask({ op: "permit_request", permit });
      expect(refusedReply("permit_request", JSON.stringify(early)).error.code).toBe(
        "hello_required",
      );
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      expect(await pipe.ask({ op: "permit_request", permit })).toEqual({
        ok: true,
        request_id: "m3",
      });
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("a reply to a request written to the run is taken on its pipe", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      ctx.daemon.sidecarReplies.open("q1", SID);
      const reply: SidecarReply = { id: "q1", ok: true, result: { outcome: "accepted" } };
      expect((await pipe.ask({ op: "sidecar_reply", reply })).ok).toBe(true);
      expect(await ctx.daemon.sidecarReplies.wait("q1", 1_000)).toEqual(reply);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // DR-0071 Q3: a request that reached the run under the id the session had
  // before /clear or /resume is answered on the same run's pipe, which is
  // named under the new id by then.
  test("a reply to a request under the id the session left is taken on the pipe named under the new one", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      ctx.daemon.sidecarReplies.open("q2", SID);
      recordSession(configDir, process.pid, NEXT);
      expect((await pipe.ask(nameOf(NEXT, configDir))).ok).toBe(true);
      const reply: SidecarReply = { id: "q2", ok: true, result: { outcome: "not_delivered" } };
      expect((await pipe.ask({ op: "sidecar_reply", reply })).ok).toBe(true);
      expect(await ctx.daemon.sidecarReplies.wait("q2", 1_000)).toEqual(reply);
      // A request to the new id is answered there too.
      ctx.daemon.sidecarReplies.open("q3", NEXT);
      const next: SidecarReply = { id: "q3", ok: true, result: {} };
      expect((await pipe.ask({ op: "sidecar_reply", reply: next })).ok).toBe(true);
      expect(await ctx.daemon.sidecarReplies.wait("q3", 1_000)).toEqual(next);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // DR-0071 Q5: the module answers on its pipe, so a name of the sidecar
  // that comes before the pipe's (a daemon started again) has its facts
  // asked again once the pipe is named.
  test("the pipe's name asks the run for its facts, as the sidecar's does", async () => {
    const { ctx, configDir } = await started();
    const sidecar = await fakeSidecar(
      { sock: ctx.sock, stateDir: ctx.daemon.paths.stateDir },
      SID,
      RUN,
    );
    const pipe = openPipe(ctx);
    try {
      const first = await sidecar.lines.next();
      expect(first.done !== true && requestIn(first.value).op).toBe("session.facts");
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      const second = await sidecar.lines.next();
      expect(second.done !== true && requestIn(second.value).op).toBe("session.facts");
    } finally {
      sidecar.close();
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // The run a request went to is the one that answers it: a pipe of a run
  // that never served the request's session cannot.
  test("a pipe of another run cannot answer a request to a session its run never served", async () => {
    const { ctx, configDir } = await started();
    recordSession(configDir, process.pid, NEXT);
    const pipe = openPipe(ctx);
    try {
      expect((await pipe.ask(nameOf(NEXT, configDir, { run_id: "mgq1k2x3other999" }))).ok).toBe(
        true,
      );
      ctx.daemon.sidecarReplies.open("q4", SID);
      const reply: SidecarReply = { id: "q4", ok: true, result: {} };
      const refused = await pipe.ask({ op: "sidecar_reply", reply });
      expect(refusedReply("sidecar_reply", JSON.stringify(refused)).error.code).toBe("not_found");
      expect(await ctx.daemon.sidecarReplies.wait("q4", 10)).toBeUndefined();
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });
});

// DR-0071 §6 stage 4: a run whose name says it takes requests on its pipe
// is asked there, each request inside a `module_request` push, and its
// reply is taken from that pipe alone. A run named without it (a module of
// stages 1–3) is still asked at its sidecar's socket.
describe("the daemon's requests on a pipe", () => {
  /** A module's name of its run that says the run takes requests on its
   * pipe. */
  const takingRequests = (sid: string, configDir: string, extra: object = {}): object =>
    nameOf(sid, configDir, { takes_requests: true, ...extra });

  /** The request in a push the daemon wrote on a pipe, read as the
   * `module_request` it must be, to session `sid`. */
  function requestOn(pushed: Record<string, unknown>, sid: string): SidecarRequest {
    const read = parseWith(ModuleRequestEventSchema, pushed);
    if (!read.ok) throw new Error(`not a module_request: ${read.failure.summary}`);
    expect(read.value.sid).toBe(sid);
    return read.value.request;
  }

  /** The next push on `pipe` that asks `op`, past the others (the facts
   * the name asks for). */
  async function nextAsking(
    pipe: ReturnType<typeof openPipe>,
    sid: string,
    op: SidecarRequest["op"],
  ): Promise<SidecarRequest> {
    for (;;) {
      const request = requestOn(await pipe.nextPush(), sid);
      if (request.op === op) return request;
    }
  }

  test("the name asks the run for its facts on the pipe, and the reply there is taken", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      expect((await pipe.ask(takingRequests(SID, configDir))).ok).toBe(true);
      expect(ctx.daemon.sidecarRuns.liveOf(SID).map((r) => r.to.kind)).toEqual(["pipe"]);
      const facts = requestOn(await pipe.nextPush(), SID);
      expect(facts).toEqual({ v: 1, op: "session.facts", id: facts.id, args: {} });
      const result = { model: "claude-opus-5-5", at: 1_791_955_713_123 };
      const taken = await pipe.ask({
        op: "sidecar_reply",
        reply: { id: facts.id, ok: true, result },
      });
      expect(taken.ok).toBe(true);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("a person's input, a subagent's text, a turn's stop and a rename go on the pipe, and each reply is the answer", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    const user = await userConn(ctx);
    try {
      expect((await pipe.ask(takingRequests(SID, configDir))).ok).toBe(true);
      const answer = async (request: SidecarRequest, result: object): Promise<void> => {
        const taken = await pipe.ask({
          op: "sidecar_reply",
          reply: { id: request.id, ok: true, result },
        });
        expect(taken.ok).toBe(true);
      };

      const prompted = user.request({
        op: "user_prompt",
        session_id: SID,
        text: "ls -la",
        mode: "bash",
      });
      const send = await nextAsking(pipe, SID, "prompt.send");
      expect(send.args).toEqual({ text: "ls -la", mode: "bash" });
      await answer(send, { outcome: "accepted" });
      expect(await prompted).toEqual({ ok: true, outcome: "accepted" });

      const appended = user.request({
        op: "user_message",
        session_id: SID,
        agent_id: "a1",
        text: "その方針で",
      });
      const append = await nextAsking(pipe, SID, "agent.append");
      expect(append.args).toEqual({ agentId: "a1", text: "その方針で" });
      await answer(append, { outcome: "appended" });
      expect(await appended).toEqual({ ok: true, outcome: "appended" });

      const aborted = user.request({ op: "turn_abort", session_id: SID });
      await answer(await nextAsking(pipe, SID, "turn.abort"), { outcome: "aborted" });
      expect(await aborted).toEqual({ ok: true });

      const renamed = user.request({ op: "session_rename", session_id: SID, title: "新しい名前" });
      const rename = await nextAsking(pipe, SID, "session.rename");
      expect(rename.args).toEqual({ name: "新しい名前" });
      await answer(rename, { outcome: "renamed" });
      expect(await renamed).toMatchObject({ ok: true, outcome: "renamed" });
    } finally {
      user.close();
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // DR-0071 Q3, Q6: the reply to a request written on a pipe is that pipe's
  // to give, under whatever id the run is named by then; no other
  // connection of the session can give it.
  test("a reply is taken from the pipe the request went on, after /clear too, and from no other", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    const user = await userConn(ctx);
    const other = await sessionConn(ctx, SID, { config_dir: configDir });
    try {
      expect((await pipe.ask(takingRequests(SID, configDir))).ok).toBe(true);
      const prompted = user.request({ op: "user_prompt", session_id: SID, text: "hi" });
      const send = await nextAsking(pipe, SID, "prompt.send");
      const reply: SidecarReply = { id: send.id, ok: true, result: { outcome: "accepted" } };
      // The session's other connection is not the one the request went on.
      const refused = await other.request({ op: "sidecar_reply", reply });
      expect(refusedReply("sidecar_reply", JSON.stringify(refused)).error.code).toBe("not_found");
      recordSession(configDir, process.pid, NEXT);
      expect((await pipe.ask(takingRequests(NEXT, configDir))).ok).toBe(true);
      expect((await pipe.ask({ op: "sidecar_reply", reply })).ok).toBe(true);
      expect(await prompted).toEqual({ ok: true, outcome: "accepted" });
    } finally {
      user.close();
      other.close();
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // no_module and session_changed come from the runs the pipes name: the
  // run goes with its pipe's connection, and a run named under the
  // session's next id tells a session that changed its id.
  test("no pipe: no_module; the run named under the next id: session_changed", async () => {
    const { ctx, configDir } = await started();
    const user = await userConn(ctx);
    const pipe = openPipe(ctx);
    try {
      expect((await pipe.ask(takingRequests(SID, configDir))).ok).toBe(true);
      recordSession(configDir, process.pid, NEXT);
      expect((await pipe.ask(takingRequests(NEXT, configDir))).ok).toBe(true);
      expect(await user.request({ op: "user_prompt", session_id: SID, text: "x" })).toEqual({
        ok: true,
        outcome: "not_delivered",
        reason: "session_changed",
      });
      await pipe.close();
      await until(() => ctx.daemon.sidecarRuns.liveOf(NEXT).length === 0);
      expect(await user.request({ op: "user_prompt", session_id: NEXT, text: "x" })).toEqual({
        ok: true,
        outcome: "not_delivered",
        reason: "no_module",
      });
    } finally {
      user.close();
      pipe.proc.kill();
      await stopInProcessDaemon(ctx);
    }
  });

  // DR-0035 §3: the runs of a session are asked one at a time, oldest
  // first, and a run that cannot take input passes the text to the next.
  test("two runs: the older is asked first, and its no_terminal passes the text to the next", async () => {
    const { ctx, configDir } = await started();
    const older = openPipe(ctx);
    const newer = openPipe(ctx);
    const user = await userConn(ctx);
    try {
      expect(
        (
          await newer.ask(
            takingRequests(SID, configDir, { run_id: "mgq1k2x3newer999", started_at: 2_000 }),
          )
        ).ok,
      ).toBe(true);
      expect(
        (
          await older.ask(
            takingRequests(SID, configDir, { run_id: "mgq1k2x3older999", started_at: 1_000 }),
          )
        ).ok,
      ).toBe(true);
      const prompted = user.request({ op: "user_prompt", session_id: SID, text: "hi" });
      const first = await nextAsking(older, SID, "prompt.send");
      expect(
        (
          await older.ask({
            op: "sidecar_reply",
            reply: {
              id: first.id,
              ok: true,
              result: { outcome: "not_delivered", reason: "no_terminal" },
            },
          })
        ).ok,
      ).toBe(true);
      const second = await nextAsking(newer, SID, "prompt.send");
      expect(second.id).not.toBe(first.id);
      expect(
        (
          await newer.ask({
            op: "sidecar_reply",
            reply: { id: second.id, ok: true, result: { outcome: "accepted" } },
          })
        ).ok,
      ).toBe(true);
      expect(await prompted).toEqual({ ok: true, outcome: "accepted" });
    } finally {
      user.close();
      await older.close();
      await newer.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // DR-0071 §5: where a run is asked follows from how it was named. A run
  // its sidecar names, with a pipe that does not say it takes requests (a
  // module of stages 1–3), is asked at the sidecar's socket.
  test("a run named without takes_requests is asked at its sidecar's socket, not on the pipe", async () => {
    const { ctx, configDir } = await started();
    const sidecar = await fakeSidecar(
      { sock: ctx.sock, stateDir: ctx.daemon.paths.stateDir },
      SID,
      RUN,
      "hy-1",
    );
    const pipe = openPipe(ctx);
    const user = await userConn(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      expect(ctx.daemon.sidecarRuns.liveOf(SID).map((r) => r.to.kind)).toEqual(["sidecar"]);
      const prompted = user.request({ op: "user_prompt", session_id: SID, text: "hi" });
      for (;;) {
        const line = await sidecar.lines.next();
        if (line.done === true) throw new Error("the sidecar ended");
        const request = requestIn(line.value);
        if (request.op !== "prompt.send") continue;
        // Answered on the pipe, as a module of stages 2–3 does.
        const reply: SidecarReply = { id: request.id, ok: true, result: { outcome: "accepted" } };
        expect((await pipe.ask({ op: "sidecar_reply", reply })).ok).toBe(true);
        break;
      }
      expect(await prompted).toEqual({ ok: true, outcome: "accepted" });
    } finally {
      user.close();
      sidecar.close();
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });
});
