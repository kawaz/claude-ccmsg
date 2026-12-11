// The `last_activity_at` of a live session (DR-0053 §3): the rows of its
// transcript the daemon reads as its hooks module pushes them move it to the
// row's own time, by the same rule the webui's mark at the end of the
// Timeline reads rows by (protocol's conversationRowTime). A restart writes
// rows that are not the conversation's, and its module pushes some of them
// (a SessionStart hook's record, the queue's): the Sessions list does not
// count from the restart.
//
// 何を保証するか:
//   - 再起動で書かれる行 (queue の出し入れの記録・SessionStart の hook の記録・transcript だけに記録された行) を push しても last_activity_at は動かない
//   - 再起動の後に会話の行が書かれて push されると、その行の timestamp になる
//   - agent (subagent・teammate) の会話の行の push は、その agent のファイルを読まずに push の時刻で動かす (queue の行は除く)
//   - main thread の push のうち会話の行と分かるもの (応答・tool の結果・人の入力、protocol の pushedConversationRow) は、行が読めなくても push の時刻で動かす: ファイルが無い・読めない・行が RELAY_WAIT_MS より遅れて書かれる・catch-up の途中、のどれでも人の入力が失われない
//   - 行が読めない時、再起動の行 (queue・SessionStart の hook の記録・engine の通知) と、何から作られたかを名乗らない古い module の prompt の push は動かさない
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { JsonObject, PeerInfo } from "@ccmsg/protocol";
import {
  assistantRow,
  attachmentRow,
  line,
  queueOperationRow,
  systemRow,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import type { TurnSlice } from "../src/event-loop.ts";
import { openModuleRun } from "./module-run.ts";
import {
  foldsCaughtUp,
  sessionConn,
  liveSessionConn,
  startInProcessDaemon,
  stopInProcessDaemon,
  type InProcessDaemon,
  type TestClient,
  userConn,
} from "./helpers.ts";

const A = "a0790000-0000-4000-8000-00000000000a";

// Times well before the test runs, so a value stamped "now" is told apart.
const ASKED = "2026-11-01T01:00:00.000Z";
const ENDED = "2026-11-01T01:05:00.000Z";
const STARTED = "2026-11-01T15:40:00.000Z";
const PROMPTED = "2026-11-01T15:45:00.000Z";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

async function inProcess(): Promise<InProcessDaemon> {
  const ctx = await startInProcessDaemon();
  cleanups.push(() => stopInProcessDaemon(ctx));
  return ctx;
}

function transcriptFile(rows: readonly JsonObject[]): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-act-")));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, `${A}.jsonl`);
  fs.writeFileSync(file, rows.map((row) => `${line(row)}\n`).join(""));
  return file;
}

/** A row the module pushes: the line it writes to the file, and the door
 * it went in by and what made it, as the module says them. */
interface Pushed {
  row: JsonObject;
  door: string;
  origin?: { kind: string; event?: string };
}

/** Append the rows' lines to `file` and push them, as the module does. A
 * queue's push names no line (a `queue-operation` row has no uuid). */
async function appendAndPush(
  session: TestClient,
  file: string,
  pushed: readonly Pushed[],
): Promise<void> {
  const stamped = pushed.map(({ row, door, origin }) => {
    const uuid = crypto.randomUUID();
    return {
      line: row.type === "queue-operation" ? row : { ...row, uuid },
      push: { uuid, door, ...(origin ? { origin } : {}), message: {} },
    };
  });
  fs.appendFileSync(file, stamped.map(({ line: row }) => `${line(row)}\n`).join(""));
  await session.requestOk({ op: "transcript_push", rows: stamped.map(({ push }) => push) });
}

async function activityOf(ctx: { sock: string }): Promise<string | undefined> {
  await foldsCaughtUp(ctx);
  const user = await userConn(ctx);
  try {
    const peers: readonly PeerInfo[] = (await user.requestOk({ op: "peers" })).peers;
    return peers.find((p) => p.sid === A)?.last_activity_at;
  } finally {
    await user.end();
  }
}

const HUMAN = { kind: "human" };

const NOTICE = "<task-notification>\n<status>stopped</status>\n</task-notification>";

/** What a restart writes: the stopping process's queued notices, the new
 * one's SessionStart hook record and the notice kept in the transcript only. */
const RESTART_ROWS: readonly Pushed[] = [
  {
    row: queueOperationRow({ content: NOTICE.replace("stopped", "killed"), timestamp: STARTED }),
    door: "queue",
    origin: { kind: "engine" },
  },
  {
    row: attachmentRow(
      {
        type: "hook_success",
        hookName: "SessionStart:resume",
        hookEvent: "SessionStart",
        toolUseID: "t",
        content: "",
        command: "hook.sh",
        exitCode: 0,
        durationMs: 5,
        stdout: "",
        stderr: "",
      },
      { timestamp: STARTED },
    ),
    door: "hook-context",
    origin: { kind: "hook", event: "SessionStart" },
  },
  {
    row: userContentRow(NOTICE, {
      promptSource: "system",
      origin: { kind: "task-notification" },
      queueTranscriptOnly: true,
      timestamp: STARTED,
    }),
    door: "prompt",
    origin: { kind: "task-notification" },
  },
];

const TURN: readonly JsonObject[] = [
  userContentRow("go", { promptSource: "typed", origin: { kind: "human" }, timestamp: ASKED }),
  assistantRow({ timestamp: ENDED }),
  systemRow({ timestamp: ENDED }),
];

describe("last_activity_at of a live session", () => {
  test("the rows a restart writes and its module pushes do not move it", async () => {
    const ctx = await inProcess();
    const file = transcriptFile(TURN);
    const a = await liveSessionConn(ctx, A, { transcript_path: file });
    expect(await activityOf(ctx)).toBe(ENDED);
    await appendAndPush(a, file, RESTART_ROWS);
    expect(await activityOf(ctx)).toBe(ENDED);
  });

  // A message from another session is a push whose maker (a peer) does not
  // tell it apart from the rows a restart writes: its line's time moves it.
  test("a row of the conversation after the restart moves it to that row's time", async () => {
    const ctx = await inProcess();
    const file = transcriptFile(TURN);
    const a = await liveSessionConn(ctx, A, { transcript_path: file });
    await appendAndPush(a, file, RESTART_ROWS);
    await appendAndPush(a, file, [
      {
        row: userContentRow("a message", {
          promptSource: "system",
          origin: { kind: "peer" },
          isMeta: true,
          timestamp: PROMPTED,
        }),
        door: "prompt",
        origin: { kind: "peer" },
      },
    ]);
    expect(await activityOf(ctx)).toBe(PROMPTED);
  });

  // A person's prompt after the restart: the push moves it at once.
  test("a person's prompt after the restart moves it", async () => {
    const ctx = await inProcess();
    const file = transcriptFile(TURN);
    const a = await liveSessionConn(ctx, A, { transcript_path: file });
    await appendAndPush(a, file, RESTART_ROWS);
    const before = Date.now();
    await appendAndPush(a, file, [
      {
        row: userContentRow("next", { promptSource: "typed", origin: HUMAN, timestamp: PROMPTED }),
        door: "prompt",
        origin: HUMAN,
      },
    ]);
    expect(Date.parse((await activityOf(ctx)) ?? "")).toBeGreaterThanOrEqual(before);
  });

  // An agent's rows are in its own file, which the session's reading does not
  // follow: the push of one is the agent working, now.
  test("an agent's row moves it to the time of the push", async () => {
    const ctx = await inProcess();
    const file = transcriptFile(TURN);
    const a = await liveSessionConn(ctx, A, { transcript_path: file });
    const before = Date.now();
    await a.requestOk({
      op: "transcript_push",
      rows: [{ uuid: crypto.randomUUID(), door: "response", agent_id: "a1", message: {} }],
    });
    const at = await activityOf(ctx);
    expect(Date.parse(at ?? "")).toBeGreaterThanOrEqual(before);
  });

  test("an agent's queue row does not move it", async () => {
    const ctx = await inProcess();
    const file = transcriptFile(TURN);
    const a = await liveSessionConn(ctx, A, { transcript_path: file });
    await a.requestOk({
      op: "transcript_push",
      rows: [{ uuid: crypto.randomUUID(), door: "queue", agent_id: "a1", message: {} }],
    });
    expect(await activityOf(ctx)).toBe(ENDED);
  });
});

/** A push of one main-thread row, not written to the file: what the module
 * says of it (`door`, `origin`). */
async function pushUnwritten(
  session: TestClient,
  door: string,
  origin?: { kind: string; event?: string },
): Promise<void> {
  await session.requestOk({
    op: "transcript_push",
    rows: [{ uuid: crypto.randomUUID(), door, ...(origin ? { origin } : {}), message: {} }],
  });
}

/** The session's value as the daemon holds it now, not waiting for the
 * reading of its file (a user's `peers` waits for the catch-ups). */
function heldActivity(ctx: InProcessDaemon): string | undefined {
  return ctx.daemon.sessions.get(A)?.lastActivityAt;
}

describe("last_activity_at when the pushed row is not read", () => {
  test("a person's prompt moves it while the session's file is not there", async () => {
    const ctx = await inProcess();
    const missing = path.join(
      fs.realpathSync(os.tmpdir()),
      `ccmsg-act-none-${crypto.randomUUID()}.jsonl`,
    );
    const a = await liveSessionConn(ctx, A, { transcript_path: missing });
    const before = Date.now();
    await pushUnwritten(a, "prompt", HUMAN);
    expect(Date.parse(heldActivity(ctx) ?? "")).toBeGreaterThanOrEqual(before);
  });

  test("a person's prompt moves it while the session's file cannot be read", async () => {
    const ctx = await inProcess();
    const file = transcriptFile(TURN);
    const a = await liveSessionConn(ctx, A, { transcript_path: file });
    fs.chmodSync(file, 0o000);
    cleanups.push(() => fs.chmodSync(file, 0o600));
    const before = Date.now();
    await pushUnwritten(a, "prompt", HUMAN);
    expect(Date.parse(heldActivity(ctx) ?? "")).toBeGreaterThanOrEqual(before);
  });

  // The line is written later than the relay waits for it (RELAY_WAIT_MS):
  // the push moves the value at once, without waiting for the line.
  test("a person's prompt moves it before its line is written", async () => {
    const ctx = await inProcess();
    const file = transcriptFile(TURN);
    const a = await liveSessionConn(ctx, A, { transcript_path: file });
    const before = Date.now();
    await pushUnwritten(a, "prompt", HUMAN);
    expect(Date.parse(heldActivity(ctx) ?? "")).toBeGreaterThanOrEqual(before);
  });

  test("a person's prompt moves it while the catch-up of the file is under way", async () => {
    const ctx = await inProcess();
    const file = transcriptFile(TURN);
    // The catch-up passes the loop after its first line and stays there.
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    ctx.daemon.transcriptRelay.slice = (): TurnSlice => {
      let asked = 0;
      return {
        spent: () => asked++ > 0,
        pass: async () => {
          held.resolve();
          await release.promise;
        },
      };
    };
    cleanups.push(() => release.resolve());
    const a = await sessionConn(ctx, A, { transcript_path: file });
    await ctx.daemon.transcriptFactsReads(async () => {});
    const run = await openModuleRun(ctx, A, { cwd: "/tmp" });
    cleanups.push(() => run.close());
    await held.promise;
    const before = Date.now();
    await pushUnwritten(a, "prompt", HUMAN);
    expect(Date.parse(heldActivity(ctx) ?? "")).toBeGreaterThanOrEqual(before);
  });

  test("the model's output and a tool's result move it, also from a module that does not say what made them", async () => {
    for (const door of ["response", "tool-result"]) {
      const ctx = await inProcess();
      const file = transcriptFile(TURN);
      const a = await liveSessionConn(ctx, A, { transcript_path: file });
      const before = Date.now();
      await pushUnwritten(a, door);
      expect(Date.parse(heldActivity(ctx) ?? "")).toBeGreaterThanOrEqual(before);
    }
  });

  // The pushes a restart makes, and a prompt whose maker is not said (a
  // module before protocol 2.47): whether they are the conversation's is the
  // line's to say, and the line is not read.
  test("a restart's pushes and a prompt of unknown maker do not move it", async () => {
    const ctx = await inProcess();
    const file = transcriptFile(TURN);
    const a = await liveSessionConn(ctx, A, { transcript_path: file });
    expect(await activityOf(ctx)).toBe(ENDED);
    fs.chmodSync(file, 0o000);
    cleanups.push(() => fs.chmodSync(file, 0o600));
    await pushUnwritten(a, "queue", { kind: "engine" });
    await pushUnwritten(a, "hook-context", { kind: "hook", event: "SessionStart" });
    await pushUnwritten(a, "prompt", { kind: "task-notification" });
    await pushUnwritten(a, "prompt");
    expect(heldActivity(ctx)).toBe(ENDED);
  });
});
