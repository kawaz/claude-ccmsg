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
import {
  foldsCaughtUp,
  liveSessionConn,
  pushRows,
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

/** Append `rows` to `file` and push those with a uuid (a queue-operation has
 * none, and its push names no line), as the module does. */
async function appendAndPush(
  session: TestClient,
  file: string,
  rows: readonly JsonObject[],
): Promise<void> {
  const stamped = rows.map((row) =>
    row.type === "queue-operation" ? row : { ...row, uuid: crypto.randomUUID() },
  );
  fs.appendFileSync(file, stamped.map((row) => `${line(row)}\n`).join(""));
  const uuids = stamped.flatMap((row) => (typeof row.uuid === "string" ? [row.uuid] : []));
  await pushRows(session, uuids);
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

const NOTICE = "<task-notification>\n<status>stopped</status>\n</task-notification>";

/** What a restart writes: the stopping process's queued notices, the new
 * one's SessionStart hook record and the notice kept in the transcript only. */
const RESTART_ROWS: readonly JsonObject[] = [
  queueOperationRow({ content: NOTICE.replace("stopped", "killed"), timestamp: STARTED }),
  queueOperationRow({ operation: "dequeue", timestamp: STARTED }),
  attachmentRow(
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
  userContentRow(NOTICE, {
    promptSource: "system",
    origin: { kind: "task-notification" },
    queueTranscriptOnly: true,
    timestamp: STARTED,
  }),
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

  test("a row of the conversation after the restart moves it to that row's time", async () => {
    const ctx = await inProcess();
    const file = transcriptFile(TURN);
    const a = await liveSessionConn(ctx, A, { transcript_path: file });
    await appendAndPush(a, file, RESTART_ROWS);
    await appendAndPush(a, file, [
      userContentRow("next", {
        promptSource: "typed",
        origin: { kind: "human" },
        timestamp: PROMPTED,
      }),
    ]);
    expect(await activityOf(ctx)).toBe(PROMPTED);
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
