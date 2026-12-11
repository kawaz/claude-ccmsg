// The tool watch's registrations on the Status tab (DR-0077 §21, W15), against
// the real pipe (`ccmsg sidecar pipe`): session S1's module (this process,
// its `sessions/<pid>.json` written as Claude Code does) registers them, and
// the tabs follow S1 and S2, another session of the same cwd that runs none
// (a session hello, no module).
//
// 保証内容:
//   - session_status に、そのセッションが実行している登録と、同じ cwd の owner "cwd" の登録が
//     tool の status と同じ形 (種類と段階を含む) で載る。他のセッションの "session_proc" の登録は
//     載らない。無ければ項目ごと無い
//   - 登録、状態の報告で、そのセッションを購読している接続へ配信し直す。owner "cwd" の登録の
//     変化は、実行していない同じ cwd のセッションの購読にも配信し直す。変わらない報告では配信しない
//   - watch_user_abort は user role だけが使え、その画面の一覧にある登録を tool の abort と同じく
//     止める (実行している run に watch.stop の reason "user_abort"、登録は消え、その後の報告は
//     受けずに stopped で返す)。一覧に無い id は not_found
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  JsonObjectSchema,
  jsonText,
  parseWith,
  PROTOCOL_VERSION,
  type SessionStatusSnapshot,
  type WatchSpec,
} from "@ccmsg/protocol";
import { processStartedAt } from "../src/process-info.ts";
import {
  connect,
  type InProcessDaemon,
  startInProcessDaemon,
  stopInProcessDaemon,
  type TestClient,
  userConn,
} from "./helpers.ts";
import { assistantRow, line } from "../../protocol/test/transcript-rows.ts";

const CLI = fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));
const S1 = "0c000000-0000-4000-8000-0000000000d1";
const S2 = "0c000000-0000-4000-8000-0000000000d2";
const LineSchema = jsonText(JsonObjectSchema);

const OWN: WatchSpec = { description: "own", cmd: "date", restart: { every: "5m" } };
const SHARED: WatchSpec = {
  description: "shared",
  cmd: "date",
  restart: "on_error",
  owner: "cwd",
  lifetime: { handoff_delay: "1h" },
};

type Line = Record<string, unknown>;

function lineOf(value: unknown): Line {
  const read = parseWith(LineSchema, JSON.stringify(value));
  if (!read.ok) throw new Error(read.failure.summary);
  return read.value;
}

/** S1's module's pipe: its ops answered by request id, the daemon's watch
 * requests answered as a module does and kept as `{ op, args }`. */
function openPipe(stateDir: string) {
  const proc = Bun.spawn([process.execPath, CLI, "sidecar", "pipe"], {
    env: { ...process.env, CCMSG_STATE_DIR: stateDir },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const waiting = new Map<string, (line: Line) => void>();
  const requests: Line[] = [];
  const watchers: (() => void)[] = [];
  let sent = 0;
  const ask = (request: object): Promise<Line> => {
    sent += 1;
    const id = `m${String(sent)}`;
    const reply = new Promise<Line>((resolve) => waiting.set(id, resolve));
    void proc.stdin.write(`${JSON.stringify({ ...request, request_id: id })}\n`);
    void proc.stdin.flush();
    return reply;
  };
  void (async () => {
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of proc.stdout) {
      buffered += decoder.decode(chunk, { stream: true });
      for (;;) {
        const at = buffered.indexOf("\n");
        if (at < 0) break;
        const read = parseWith(LineSchema, buffered.slice(0, at));
        buffered = buffered.slice(at + 1);
        if (!read.ok) continue;
        const got: Line = read.value;
        const id = got.request_id;
        if (typeof id === "string" && waiting.has(id)) {
          waiting.get(id)?.(got);
          waiting.delete(id);
          continue;
        }
        if (got.ev !== "module_request") continue;
        const request = lineOf(got.request);
        const op = String(request.op);
        if (!op.startsWith("watch.")) continue;
        const outcome =
          op === "watch.stop" ? "stopped" : op === "watch.start" ? "started" : "appended";
        void ask({ op: "sidecar_reply", reply: { id: request.id, ok: true, result: { outcome } } });
        requests.push({ op, args: lineOf(request.args) });
        for (const done of watchers.splice(0)) done();
      }
    }
  })();
  return {
    ask,
    /** The requests of `op` kept, once there is one. */
    async nextOf(op: string): Promise<Line[]> {
      const of = (): Line[] => requests.filter((r) => r.op === op).map((r) => lineOf(r.args));
      while (of().length === 0) await new Promise<void>((resolve) => watchers.push(resolve));
      return of();
    },
    async close(): Promise<void> {
      await proc.stdin.end();
      await proc.exited;
    },
  };
}

interface Setup {
  ctx: InProcessDaemon;
  pipe: ReturnType<typeof openPipe>;
  /** A tab following S1 and one following S2. */
  tab1: TestClient;
  tab2: TestClient;
  sessions: TestClient[];
  cwd: string;
}

/** S1 named by its module, S1 and S2 said hello as sessions of the same cwd
 * with their transcripts, and a tab subscribed to each. */
async function setUp(): Promise<Setup> {
  const ctx = await startInProcessDaemon();
  const configDir = path.join(ctx.base, "module-config");
  fs.mkdirSync(path.join(configDir, "sessions"), { recursive: true });
  fs.mkdirSync(path.join(ctx.base, "work"), { recursive: true });
  // The location the daemon reads off a hello, realpath'd (DR-0034 §5).
  const cwd = fs.realpathSync(path.join(ctx.base, "work"));
  fs.writeFileSync(
    path.join(configDir, "sessions", `${String(process.pid)}.json`),
    JSON.stringify({
      pid: process.pid,
      sessionId: S1,
      cwd,
      startedAt: processStartedAt(process.pid),
    }),
  );
  const pipe = openPipe(ctx.daemon.paths.stateDir);
  expect(
    await pipe.ask({
      op: "module_hello",
      sid: S1,
      protocol: PROTOCOL_VERSION,
      config_dir: configDir,
      cwd,
      run_id: "a1",
      started_at: Date.now(),
      takes_requests: true,
    }),
  ).toMatchObject({ ok: true });
  const sessions: TestClient[] = [];
  for (const sid of [S1, S2]) {
    const transcript = path.join(ctx.base, `${sid}.jsonl`);
    fs.writeFileSync(transcript, `${line(assistantRow())}\n`);
    const session = await connect(ctx.sock);
    await session.requestOk({
      op: "hello",
      role: "session",
      protocol: PROTOCOL_VERSION,
      sid,
      cwd,
      transcript_path: transcript,
    });
    sessions.push(session);
  }
  const tab1 = await userConn(ctx);
  const tab2 = await userConn(ctx);
  return { ctx, pipe, tab1, tab2, sessions, cwd };
}

async function tearDown(s: Setup): Promise<void> {
  s.tab1.close();
  s.tab2.close();
  for (const session of s.sessions) session.close();
  await s.pipe.close();
  await stopInProcessDaemon(s.ctx);
}

async function register(s: Setup, spec: WatchSpec): Promise<string> {
  const run = await s.pipe.ask({ op: "watch_run", spec, cwd: s.cwd });
  expect(run).toMatchObject({ ok: true });
  return String(run.id);
}

/** The next session_status pushed to `tab` whose watches `until` takes. */
async function pushed(
  tab: TestClient,
  until: (watches: SessionStatusSnapshot["watches"]) => boolean,
): Promise<SessionStatusSnapshot> {
  const { ev } = await tab.readEventUntil("session_status", (status) => until(status.watches));
  return ev;
}

describe("the Status tab's registrations of the tool watch", () => {
  test("each session lists the registrations it runs and its cwd's, as status answers them, pushed as they change", async () => {
    const s = await setUp();
    try {
      const initial = await s.tab1.requestOk({ op: "session_status_subscribe", sid: S1 });
      expect(initial.watches).toBeUndefined();
      await s.tab2.requestOk({ op: "session_status_subscribe", sid: S2 });

      const own = await register(s, OWN);
      const first = await pushed(s.tab1, (w) => w?.length === 1);
      expect(first.watches).toMatchObject([
        {
          id: own,
          description: "own",
          kind: "every",
          every: "5m",
          phase: "waiting",
          session_id: S1,
        },
      ]);

      const shared = await register(s, SHARED);
      const both = await pushed(s.tab1, (w) => w?.length === 2);
      expect(both.watches?.map((w) => w.id)).toEqual([own, shared]);
      // S2 runs none: its cwd's `owner: "cwd"` one, not S1's own.
      const ofS2 = await pushed(s.tab2, (w) => w?.length === 1);
      expect(ofS2.watches).toMatchObject([
        { id: shared, kind: "on_error", phase: "waiting", session_id: S1, cwd: s.cwd },
      ]);

      // S1's module reports a run of the shared one: both tabs follow.
      const record = {
        id: shared,
        spec: SHARED,
        registered_at: Date.now(),
        cwd: s.cwd,
        dir: "/tmp",
        session_id: S1,
        runs: 1,
        failures: 0,
        fail_noticed: 0,
        last_run: { started_at: Date.now() },
      };
      await s.pipe.ask({ op: "watch_report", running: [record], ended: [] });
      const running = (w: SessionStatusSnapshot["watches"]): boolean =>
        w?.some((x) => x.id === shared && x.phase === "running" && x.runs === 1) === true;
      await pushed(s.tab1, running);
      await pushed(s.tab2, running);

      // The same report again moves nothing: no push. The next push S2's tab
      // gets is of the registration's end.
      await s.pipe.ask({ op: "watch_report", running: [record], ended: [] });
      await s.pipe.ask({
        op: "watch_report",
        running: [],
        ended: [{ id: shared, reason: "succeeded" }],
      });
      const after = await s.tab2.readEventUntil("session_status");
      expect(after.ev.watches).toBeUndefined();
      expect(
        (await s.tab1.requestOk({ op: "session_status", sid: S1 })).watches?.map((w) => w.id),
      ).toEqual([own]);
    } finally {
      await tearDown(s);
    }
  });

  test("the stop of the Web UI stops it as the tool's abort does, with user_abort", async () => {
    const s = await setUp();
    try {
      const own = await register(s, OWN);
      const shared = await register(s, SHARED);

      // Only a user's, and only of what the session's Status lists.
      expect(
        await s.sessions[0]?.requestError({ op: "watch_user_abort", session_id: S1, id: own }),
      ).toMatchObject({ error: { code: "bad_request" } });
      expect(
        await s.tab2.requestError({ op: "watch_user_abort", session_id: S2, id: own }),
      ).toMatchObject({ error: { code: "not_found" } });

      // From S2's tab: the one of its cwd that S1 runs.
      const stopped = s.tab2.request({ op: "watch_user_abort", session_id: S2, id: shared });
      const [stop] = await s.pipe.nextOf("watch.stop");
      expect(stop).toEqual({ id: shared, reason: "user_abort" });
      expect(await stopped).toMatchObject({ ok: true, id: shared });
      expect(
        (await s.tab1.requestOk({ op: "session_status", sid: S1 })).watches?.map((w) => w.id),
      ).toEqual([own]);
      expect(await s.pipe.ask({ op: "watch_status" })).toMatchObject({ watches: [{ id: own }] });

      // S1's module, which may not have heard of the stop, reports it: it is
      // not taken back, and the module is told it was stopped.
      const record = {
        id: shared,
        spec: SHARED,
        registered_at: Date.now(),
        cwd: s.cwd,
        dir: "/tmp",
        session_id: S1,
        runs: 1,
        failures: 0,
        fail_noticed: 0,
      };
      expect(await s.pipe.ask({ op: "watch_report", running: [record], ended: [] })).toMatchObject({
        ok: true,
        stopped: [{ id: shared, reason: "user_abort" }],
      });
    } finally {
      await tearDown(s);
    }
  });
});
