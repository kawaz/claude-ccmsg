// What the webui reads of the agy conversations (agy-view.ts): user role
// only, a conversation named by its agyid and a request by its seq, read
// only from directories right under `<stateDir>/agy/`.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { ErrorCode, type JsonObject } from "@ccmsg/protocol";
import { listAgyConversations } from "../src/agy-view.ts";
import type { Conn } from "../src/server.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";
import { requestError, requestOk, stubDaemon } from "./drive-request.ts";
import {
  sessionConn,
  startInProcessDaemon,
  startTestDaemon,
  stopInProcessDaemon,
  stopTestDaemon,
  userConn,
} from "./helpers.ts";

const tmpDir = perTestTmpDir();

const USER: Conn["identity"] = { role: "user" };
const SESSION: Conn["identity"] = { role: "session", sid: "s1", cwd: "" };

/** A stub daemon at a base of its own, with `files` (paths relative to its
 * state dir) written in. */
function daemonWith(files: Record<string, string>) {
  const base = tmpDir("ccmsg-agy-view-");
  const daemon = stubDaemon({}, base);
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(daemon.paths.stateDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return daemon;
}

describe("agy_response_read", () => {
  test("answers the kept response of the conversation's request", async () => {
    const daemon = daemonWith({ "agy/c1/response-2.txt": "長い応答の全文\n" });
    const reply = await requestOk(daemon, USER, {
      op: "agy_response_read",
      request_id: "r1",
      agyid: "c1",
      seq: 2,
    });
    expect(reply).toEqual({ ok: true, text: "長い応答の全文\n" });
  });

  test("a request with no kept response is not_found", async () => {
    const daemon = daemonWith({ "agy/c1/response-1.txt": "x" });
    const reply = await requestError(daemon, USER, {
      op: "agy_response_read",
      request_id: "r1",
      agyid: "c1",
      seq: 3,
    });
    expect(reply.error.code).toBe(ErrorCode.not_found);
  });

  test("an agyid of .. reads nothing above the agy directory", async () => {
    const daemon = daemonWith({ "response-1.txt": "agy の外" });
    const reply = await requestError(daemon, USER, {
      op: "agy_response_read",
      request_id: "r1",
      agyid: "..",
      seq: 1,
    });
    expect(reply.error.code).toBe(ErrorCode.bad_request);
  });

  test("a session is refused", async () => {
    const daemon = daemonWith({ "agy/c1/response-1.txt": "x" });
    const reply = await requestError(daemon, SESSION, {
      op: "agy_response_read",
      request_id: "r1",
      agyid: "c1",
      seq: 1,
    });
    expect(reply.error.code).toBe(ErrorCode.bad_request);
  });
});

/** A conversation's record as agy.ts writes it (only what a test sets). */
function record(agyid: string, fields: JsonObject = {}): string {
  return JSON.stringify({
    agyid,
    created_at: "2026-11-29T00:00:00.000Z",
    created_by: "s1",
    model: "gemini-4-neon-high",
    cwd: "/w",
    dirs: [],
    last_at: "2026-11-29T00:01:00.000Z",
    ...fields,
  });
}

describe("listAgyConversations", () => {
  test("the session's conversations, newest first, with their process and pending requests", async () => {
    const dir = tmpDir("ccmsg-agy-list-");
    const files: Record<string, string> = {
      "c1/conversation.json": record("c1", { effort: "low" }),
      "c1/request-1.json": JSON.stringify({ seq: 1, written: "yes", result: { at: "t" } }),
      "c2/conversation.json": record("c2", {
        created_at: "2026-11-29T02:00:00.000Z",
        process: { pid: 1, argv: [], run: "run-1", offset: 0 },
      }),
      "c2/request-1.json": JSON.stringify({ seq: 1, written: "yes", result: { at: "t" } }),
      "c2/request-2.json": JSON.stringify({ seq: 2, written: "yes" }),
      "c3/conversation.json": record("c3", { created_by: "another" }),
      ".writing/x": "",
    };
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    expect(await listAgyConversations(dir, "s1")).toEqual([
      {
        agyid: "c2",
        created_at: "2026-11-29T02:00:00.000Z",
        last_at: "2026-11-29T00:01:00.000Z",
        model: "gemini-4-neon-high",
        process: "running",
        pending: 1,
      },
      {
        agyid: "c1",
        created_at: "2026-11-29T00:00:00.000Z",
        last_at: "2026-11-29T00:01:00.000Z",
        model: "gemini-4-neon-high",
        effort: "low",
        process: "none",
        pending: 0,
      },
    ]);
  });

  // DR-0072 §7・§16: 会話の名前 (description) と、会話を開始した agent (最初の依頼の届け先)。
  test("the conversation's name, and the agent its first request goes to", async () => {
    const dir = tmpDir("ccmsg-agy-list-");
    const files: Record<string, string> = {
      "c1/conversation.json": record("c1", { description: "設計の確認" }),
      "c1/request-1.json": JSON.stringify({
        seq: 1,
        to: { sid: "s1", agent_id: "a1" },
        written: "yes",
        result: { at: "t" },
      }),
      "c1/request-2.json": JSON.stringify({ seq: 2, to: { sid: "s1" }, written: "yes" }),
      "c2/conversation.json": record("c2"),
      "c2/request-1.json": JSON.stringify({ seq: 1, to: { sid: "s1" }, written: "yes" }),
    };
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    const listed = await listAgyConversations(dir, "s1");
    expect(listed.map((c) => [c.agyid, c.description ?? null, c.agent_id ?? null])).toEqual([
      ["c1", "設計の確認", "a1"],
      ["c2", null, null],
    ]);
  });

  test("no agy directory is no conversations", async () => {
    expect(await listAgyConversations(path.join(tmpDir("ccmsg-agy-none-"), "agy"), "s1")).toEqual(
      [],
    );
  });
});

describe("agy_conversations on session_status", () => {
  test("the snapshot lists the conversations the session started", async () => {
    const ctx = await startTestDaemon();
    const sid = "11111111-2222-4333-8444-555555555555";
    const transcript = path.join(ctx.base, `${sid}.jsonl`);
    fs.writeFileSync(transcript, "");
    const convDir = path.join(ctx.stateDir, "agy", "c1");
    fs.mkdirSync(convDir, { recursive: true });
    fs.writeFileSync(path.join(convDir, "conversation.json"), record("c1", { created_by: sid }));
    try {
      const session = await sessionConn(ctx, sid, { transcript_path: transcript });
      const user = await userConn(ctx);
      const status = await user.requestOk({ op: "session_status", sid });
      expect(status.agy_conversations?.map((c) => c.agyid)).toEqual(["c1"]);
      user.close();
      session.close();
    } finally {
      await stopTestDaemon(ctx);
    }
  });

  // DR-0072 §8: daemon が保持している子孫の木を、会話ごとに session status に含める。
  test("each conversation carries its descendants", async () => {
    const ctx = await startInProcessDaemon();
    const sid = "11111111-2222-4333-8444-555555555555";
    const transcript = path.join(ctx.base, `${sid}.jsonl`);
    fs.writeFileSync(transcript, "");
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    write(
      path.join(ctx.daemon.paths.stateDir, "agy", "c1", "conversation.json"),
      record("c1", { created_by: sid }),
    );
    const brain = path.join(ctx.daemon.home, ".gemini", "antigravity-cli", "brain");
    write(
      path.join(brain, "c1", ".system_generated", "subagents", "k1.json"),
      JSON.stringify({
        conversationId: "k1",
        subagentDescriptor: { typeName: "self", role: "調査" },
        state: "SUBAGENT_STATE_ALIVE",
      }),
    );
    write(
      path.join(brain, "k1", ".system_generated", "logs", "transcript_full.jsonl"),
      `${JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-08T00:00:00Z", model: "gemini-4-neon-high" })}\n`,
    );
    try {
      const session = await sessionConn(ctx, sid, { transcript_path: transcript });
      const user = await userConn(ctx);
      const status = await user.requestOk({ op: "session_status", sid });
      expect(status.agy_conversations?.[0]?.descendants).toEqual([
        {
          agyid: "k1",
          role: "調査",
          type_name: "self",
          state: "SUBAGENT_STATE_ALIVE",
          model: "gemini-4-neon-high",
          last_at: "2026-12-08T00:00:00Z",
          in_turn: false,
          children: [],
        },
      ]);
      user.close();
      session.close();
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });
});

// DR-0073 §11: an agy conversation's Timeline reads agy's own transcript of
// it by transcript_read's byte-offset paging (the tail, then older pages by
// `before`, what was added by `after`), as a Claude Code agent's Timeline
// does, and follows it by transcript_subscribe from the size in the reply.
describe("transcript_read and transcript_subscribe of an agy conversation", () => {
  const brain = (agyid: string) =>
    `../home/.gemini/antigravity-cli/brain/${agyid}/.system_generated/logs/transcript_full.jsonl`;
  const TWO = '{"step_index":0}\n{"step_index":1}\n';

  test("answers the tail of agy's own transcript of a conversation the daemon keeps", async () => {
    const daemon = daemonWith({ "agy/c1/conversation.json": record("c1"), [brain("c1")]: TWO });
    const reply = await requestOk(daemon, USER, {
      op: "transcript_read",
      request_id: "r1",
      sid: "s1",
      agyid: "c1",
    });
    expect(reply).toEqual({
      ok: true,
      sid: "s1",
      lines: ['{"step_index":0}', '{"step_index":1}'],
      start: 0,
      end: 34,
      size: 34,
    });
  });

  test("pages older lines by before and reads what was added by after, by byte offset", async () => {
    const daemon = daemonWith({ "agy/c1/conversation.json": record("c1"), [brain("c1")]: TWO });
    const older = await requestOk(daemon, USER, {
      op: "transcript_read",
      request_id: "r1",
      sid: "s1",
      agyid: "c1",
      before: 17,
    });
    expect(older).toEqual({
      ok: true,
      sid: "s1",
      lines: ['{"step_index":0}'],
      start: 0,
      end: 17,
      size: 34,
    });
    const added = await requestOk(daemon, USER, {
      op: "transcript_read",
      request_id: "r2",
      sid: "s1",
      agyid: "c1",
      after: 17,
    });
    expect(added).toEqual({
      ok: true,
      sid: "s1",
      lines: ['{"step_index":1}'],
      start: 17,
      end: 34,
      size: 34,
    });
  });

  // The tail read is capped as a session's is (TRANSCRIPT_READ_MAX_BYTES): a
  // `max_bytes` below the transcript reads the last lines only, and the reply's
  // `start` is where the older page ends.
  test("a capped tail read answers the last lines and where they start", async () => {
    const daemon = daemonWith({ "agy/c1/conversation.json": record("c1"), [brain("c1")]: TWO });
    const reply = await requestOk(daemon, USER, {
      op: "transcript_read",
      request_id: "r1",
      sid: "s1",
      agyid: "c1",
      max_bytes: 20,
    });
    expect(reply).toEqual({
      ok: true,
      sid: "s1",
      lines: ['{"step_index":1}'],
      start: 17,
      end: 34,
      size: 34,
    });
  });

  // DR-0073 §11: tool の結果 (GENERIC) で始まる範囲は、呼び出しの行まで前方に拡張する。
  // 結果は呼び出しのカードに描画されるため、範囲の先頭の結果が独立した項目にならない。
  test("a tail or an older page that starts with tool results is extended back to their call", async () => {
    const steps = [
      { type: "USER_INPUT", step_index: 0 },
      { type: "PLANNER_RESPONSE", step_index: 1, tool_calls: [{}, {}] },
      { type: "GENERIC", step_index: 2 },
      { type: "GENERIC", step_index: 3 },
      { type: "PLANNER_RESPONSE", step_index: 4 },
    ].map((step) => JSON.stringify(step));
    const text = steps.map((line) => `${line}\n`).join("");
    const offsets = steps.map((_, i) =>
      steps.slice(0, i).reduce((n, line) => n + Buffer.byteLength(line) + 1, 0),
    );
    const daemon = daemonWith({ "agy/c1/conversation.json": record("c1"), [brain("c1")]: text });
    const size = Buffer.byteLength(text);
    // 末尾の 2 行 (GENERIC, PLANNER_RESPONSE) の範囲は、呼び出しの PLANNER_RESPONSE まで拡張する。
    const tail = await requestOk(daemon, USER, {
      op: "transcript_read",
      request_id: "r1",
      sid: "s1",
      agyid: "c1",
      // 範囲の先頭の 1 byte は前の行の改行: transcript_read は完成した行から始める。
      max_bytes: size - (offsets[3] ?? 0) + 1,
    });
    expect(tail).toEqual({
      ok: true,
      sid: "s1",
      lines: steps.slice(1),
      start: offsets[1] ?? -1,
      end: size,
      size,
    });
    // 過去分 (before) も同じ。
    const older = await requestOk(daemon, USER, {
      op: "transcript_read",
      request_id: "r2",
      sid: "s1",
      agyid: "c1",
      before: offsets[4] ?? 0,
      max_bytes: (offsets[4] ?? 0) - (offsets[2] ?? 0) + 1,
    });
    expect(older).toMatchObject({
      lines: steps.slice(1, 4),
      start: offsets[1] ?? -1,
      end: offsets[4] ?? -1,
    });
  });

  test("a conversation agy has not written a transcript of yet is empty", async () => {
    const daemon = daemonWith({ "agy/c1/conversation.json": record("c1") });
    const reply = await requestOk(daemon, USER, {
      op: "transcript_read",
      request_id: "r1",
      sid: "s1",
      agyid: "c1",
    });
    expect(reply).toEqual({ ok: true, sid: "s1", lines: [], start: 0, end: 0, size: 0 });
  });

  test("a conversation the daemon has no record of is not read", async () => {
    const daemon = daemonWith({ [brain("c9")]: '{"step_index":0}\n' });
    const reply = await requestError(daemon, USER, {
      op: "transcript_read",
      request_id: "r1",
      sid: "s1",
      agyid: "c9",
    });
    expect(reply.error.code).toBe(ErrorCode.not_found);
  });

  test("an agyid of .., an agyid with an agent's fields, and a session are refused", async () => {
    const daemon = daemonWith({ "agy/c1/conversation.json": record("c1") });
    const dots = await requestError(daemon, USER, {
      op: "transcript_read",
      request_id: "r1",
      sid: "s1",
      agyid: "..",
    });
    expect(dots.error.code).toBe(ErrorCode.bad_request);
    const both = await requestError(daemon, USER, {
      op: "transcript_read",
      request_id: "r2",
      sid: "s1",
      agyid: "c1",
      agent_id: "a0123456789",
    });
    expect(both.error.code).toBe(ErrorCode.invalid_args);
    for (const op of [
      "transcript_read",
      "transcript_subscribe",
      "transcript_unsubscribe",
    ] as const) {
      const refused = await requestError(daemon, SESSION, {
        op,
        request_id: "r3",
        sid: "s1",
        agyid: "c1",
      });
      expect(refused.error.code).toBe(ErrorCode.bad_request);
    }
  });

  test("transcript_subscribe answers the transcript's size, where its events start", async () => {
    const daemon = daemonWith({ "agy/c1/conversation.json": record("c1"), [brain("c1")]: TWO });
    const reply = await requestOk(daemon, USER, {
      op: "transcript_subscribe",
      request_id: "r1",
      sid: "s1",
      agyid: "c1",
    });
    expect(reply).toEqual({ ok: true, sid: "s1", size: 34 });
  });
});

// DR-0073 §1・§10: the Timeline of session `sid` reads a conversation `sid`
// started (the daemon's record) or one of its descendants, followed through
// agy's records of the subagents each conversation started
// (`brain/<parent>/.system_generated/subagents/<child>.json`, DR-0072 §8). No
// other conversation is read, the daemon's own included.
describe("the conversations a session's Timeline reads", () => {
  const BRAIN = "../home/.gemini/antigravity-cli/brain";
  const transcriptOf = (agyid: string) =>
    `${BRAIN}/${agyid}/.system_generated/logs/transcript_full.jsonl`;
  const subagent = (parent: string, child: string, conversationId = child) => ({
    [`${BRAIN}/${parent}/.system_generated/subagents/${child}.json`]: JSON.stringify({
      conversationId,
      subagentDescriptor: { typeName: "general", role: "worker" },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 3,
    }),
  });
  const LINE = '{"step_index":0}\n';
  /** c1 started by s1, its child k1 and grandchild g1; c2 started by s2 with
   * its child k2. Every conversation has a transcript. */
  const tree = {
    "agy/c1/conversation.json": record("c1"),
    "agy/c2/conversation.json": record("c2", { created_by: "s2" }),
    ...subagent("c1", "k1"),
    ...subagent("k1", "g1"),
    ...subagent("c2", "k2"),
    [transcriptOf("c1")]: LINE,
    [transcriptOf("k1")]: LINE,
    [transcriptOf("g1")]: LINE,
    [transcriptOf("c2")]: LINE,
    [transcriptOf("k2")]: LINE,
  };
  /** The tail of conversation `agyid`'s transcript, for session `sid`'s
   * Timeline (DR-0073 §11). */
  const readOf = (sid: string, agyid: string) => ({
    op: "transcript_read" as const,
    request_id: "r1",
    sid,
    agyid,
  });

  test("a child and a grandchild of a conversation the session started are read", async () => {
    const daemon = daemonWith(tree);
    for (const agyid of ["c1", "k1", "g1"]) {
      const reply = await requestOk(daemon, USER, readOf("s1", agyid));
      expect(reply).toEqual({
        ok: true,
        sid: "s1",
        lines: [LINE.trimEnd()],
        start: 0,
        end: 17,
        size: 17,
      });
    }
  });

  test("another session's conversation and its descendants are not read", async () => {
    const daemon = daemonWith(tree);
    for (const agyid of ["c2", "k2"]) {
      const reply = await requestError(daemon, USER, readOf("s1", agyid));
      expect(reply.error.code).toBe(ErrorCode.not_found);
    }
    const own = await requestOk(daemon, USER, readOf("s2", "k2"));
    expect(own).toMatchObject({ ok: true, lines: [LINE.trimEnd()] });
    const crossed = await requestError(daemon, USER, readOf("s2", "k1"));
    expect(crossed.error.code).toBe(ErrorCode.not_found);
  });

  // 子の id が別のセッションの開始した会話の daemon の記録を持つ場合は、子として辿らない。
  test("a child that is another session's conversation by the daemon's record is not followed", async () => {
    const daemon = daemonWith({ ...tree, ...subagent("c1", "c2") });
    const reply = await requestError(daemon, USER, readOf("s1", "c2"));
    expect(reply.error.code).toBe(ErrorCode.not_found);
    // 開始したセッションからは、その会話として読める。
    expect(await requestOk(daemon, USER, readOf("s2", "c2"))).toMatchObject({
      ok: true,
      lines: [LINE.trimEnd()],
    });
  });

  test("a subagent record that names another conversation than its file is not followed", async () => {
    const daemon = daemonWith({
      "agy/c1/conversation.json": record("c1"),
      ...subagent("c1", "k1", "x9"),
      [transcriptOf("k1")]: LINE,
      [transcriptOf("x9")]: LINE,
    });
    for (const agyid of ["k1", "x9"]) {
      const reply = await requestError(daemon, USER, readOf("s1", agyid));
      expect(reply.error.code).toBe(ErrorCode.not_found);
    }
  });

  // DR-0073 §1 (kawaz 2026-12-08): 読み取りは symlink を辿る (DR-0008)。子の記録が
  // symlink でも読み、その子を辿る。
  test("a subagent record that is a link is followed", async () => {
    const daemon = daemonWith({
      "agy/c1/conversation.json": record("c1"),
      "../elsewhere/k1.json": JSON.stringify({ conversationId: "k1" }),
      [transcriptOf("k1")]: LINE,
    });
    const link = path.join(
      daemon.paths.stateDir,
      `${BRAIN}/c1/.system_generated/subagents/k1.json`,
    );
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.join(daemon.paths.stateDir, "../elsewhere/k1.json"), link);
    expect(await requestOk(daemon, USER, readOf("s1", "k1"))).toMatchObject({ ok: true });
  });

  // 子の記録が symlink でも、別のセッションが開始した会話は子として辿らない。
  test("a subagent record that is a link to another session's conversation is not followed", async () => {
    const daemon = daemonWith({
      ...tree,
      "../c2-record.json": JSON.stringify({ conversationId: "c2" }),
    });
    fs.symlinkSync(
      path.join(daemon.paths.stateDir, "../c2-record.json"),
      path.join(daemon.paths.stateDir, `${BRAIN}/c1/.system_generated/subagents/c2.json`),
    );
    for (const agyid of ["c2", "k2"]) {
      const reply = await requestError(daemon, USER, readOf("s1", agyid));
      expect(reply.error.code).toBe(ErrorCode.not_found);
    }
  });

  // 会話のディレクトリが symlink でも、要求のパスの字面で判定して読む。
  test("a conversation whose directory is a link is read", async () => {
    const daemon = daemonWith({
      "agy/c1/conversation.json": record("c1"),
      ...subagent("c1", "k1"),
      "../elsewhere/k1/.system_generated/logs/transcript_full.jsonl": LINE,
      "../elsewhere/k1/.system_generated/steps/2/output.txt": "リンク先の出力",
    });
    fs.symlinkSync(
      path.join(daemon.paths.stateDir, "../elsewhere/k1"),
      path.join(daemon.paths.stateDir, `${BRAIN}/k1`),
    );
    const read = {
      op: "agy_step_output_read" as const,
      request_id: "r1",
      sid: "s1",
      agyid: "k1",
      step: 2,
    };
    expect(await requestOk(daemon, USER, read)).toEqual({ ok: true, text: "リンク先の出力" });
  });

  test("a step's output of a descendant is read, and of another session's is not", async () => {
    const steps = (agyid: string) => `${BRAIN}/${agyid}/.system_generated/steps/2/output.txt`;
    const daemon = daemonWith({ ...tree, [steps("g1")]: "孫の出力", [steps("k2")]: "よその出力" });
    const read = (agyid: string) => ({
      op: "agy_step_output_read" as const,
      request_id: "r1",
      sid: "s1",
      agyid,
      step: 2,
    });
    expect(await requestOk(daemon, USER, read("g1"))).toEqual({ ok: true, text: "孫の出力" });
    const refused = await requestError(daemon, USER, read("k2"));
    expect(refused.error.code).toBe(ErrorCode.not_found);
  });
});

// DR-0073 §10: a descendant runs in its root's agy process and writes no
// output the daemon reads, so the daemon watches its transcript while a tab
// follows it. What the watch notifies is watchTranscript's (its own tests);
// here a notification is given by hand (the runtime's fs.watch can miss a
// change made right after the watch is created,
// docs/findings/2026-12-08-agy-child-transcript-watch.md).
describe("following a descendant's transcript", () => {
  async function daemonWithChild() {
    const ctx = await startInProcessDaemon();
    const brain = path.join(ctx.daemon.home, ".gemini", "antigravity-cli", "brain");
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    write(path.join(ctx.daemon.paths.stateDir, "agy", "c1", "conversation.json"), record("c1"));
    const subagentRecord = path.join(brain, "c1", ".system_generated", "subagents", "k1.json");
    write(subagentRecord, JSON.stringify({ conversationId: "k1" }));
    const transcript = path.join(brain, "k1", ".system_generated", "logs", "transcript_full.jsonl");
    write(transcript, '{"step_index":0}\n');
    const output = path.join(brain, "k1", ".system_generated", "steps", "2", "output.txt");
    write(output, "子の出力");
    return { ctx, subagentRecord, transcript };
  }

  test("a child's transcript is watched while followed, and the lines it grows by come as ev:transcript with its agyid", async () => {
    const { ctx, transcript } = await daemonWithChild();
    try {
      const user = await userConn(ctx);
      const reply = await user.requestOk({ op: "transcript_subscribe", sid: "s1", agyid: "k1" });
      expect(reply).toEqual({ ok: true, sid: "s1", size: 17 });
      expect(ctx.daemon.agyTranscripts.watching("k1")).toBe(true);
      fs.appendFileSync(transcript, '{"step_index":1}\n');
      ctx.daemon.agyTranscripts.wrote("k1");
      expect(await user.readEvent("transcript")).toEqual({
        ev: "transcript",
        sid: "s1",
        agyid: "k1",
        lines: ['{"step_index":1}'],
        start: 17,
        end: 34,
        size: 34,
      });
      await user.requestOk({ op: "transcript_unsubscribe", sid: "s1", agyid: "k1" });
      expect(ctx.daemon.agyTranscripts.watching("k1")).toBe(false);
      user.close();
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });

  // DR-0072 の追加の決定 2: 範囲の確認は daemon が保持している木を参照し、
  // リクエストのたびに記録を走査し直さない。木は会話のプロセスの出力などの
  // イベントで読み直す。
  test("the scope is the tree the daemon keeps, read again on an event rather than at each request", async () => {
    const { ctx, subagentRecord } = await daemonWithChild();
    try {
      const user = await userConn(ctx);
      const read = { op: "agy_step_output_read" as const, sid: "s1", agyid: "k1", step: 2 };
      expect(await user.requestOk(read)).toEqual({ ok: true, text: "子の出力" });
      fs.rmSync(subagentRecord);
      expect(await user.requestOk(read)).toEqual({ ok: true, text: "子の出力" });
      await ctx.daemon.agyTrees.wrote("c1");
      const refused = await user.request(read);
      expect(refused.ok).toBe(false);
      user.close();
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });
});

describe("agy_step_output_read", () => {
  const steps = (agyid: string, step: string) =>
    `../home/.gemini/antigravity-cli/brain/${agyid}/.system_generated/steps/${step}/output.txt`;

  test("answers the whole output agy kept for a step of a conversation the daemon keeps", async () => {
    const daemon = daemonWith({
      "agy/c1/conversation.json": record("c1"),
      [steps("c1", "2")]: "Created At: x\nCommand output:\n全部\n",
    });
    const reply = await requestOk(daemon, USER, {
      op: "agy_step_output_read",
      request_id: "r1",
      sid: "s1",
      agyid: "c1",
      step: 2,
    });
    expect(reply).toEqual({ ok: true, text: "Created At: x\nCommand output:\n全部\n" });
  });

  test("a conversation the daemon has no record of is not read", async () => {
    const daemon = daemonWith({ [steps("c9", "2")]: "x" });
    const reply = await requestError(daemon, USER, {
      op: "agy_step_output_read",
      request_id: "r1",
      sid: "s1",
      agyid: "c9",
      step: 2,
    });
    expect(reply.error.code).toBe(ErrorCode.not_found);
  });

  test("a step agy kept no output for is not_found", async () => {
    const daemon = daemonWith({
      "agy/c1/conversation.json": record("c1"),
      [steps("c1", "2")]: "x",
    });
    const reply = await requestError(daemon, USER, {
      op: "agy_step_output_read",
      request_id: "r1",
      sid: "s1",
      agyid: "c1",
      step: 3,
    });
    expect(reply.error.code).toBe(ErrorCode.not_found);
  });

  // DR-0073 §1 (kawaz 2026-12-08): 読み取りは symlink を辿る (DR-0008)。要求の
  // パスの字面 (`steps/<step>/output.txt`) が範囲内なら、実体が steps/ の外でも読む。
  test("an output that is a link out of the conversation's steps is read", async () => {
    const daemon = daemonWith({
      "agy/c1/conversation.json": record("c1"),
      [steps("c1", "2")]: "x",
      "../outside.txt": "steps の外",
    });
    const file = path.join(daemon.paths.stateDir, steps("c1", "4"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.symlinkSync(path.join(daemon.paths.stateDir, "../outside.txt"), file);
    const reply = await requestOk(daemon, USER, {
      op: "agy_step_output_read",
      request_id: "r1",
      sid: "s1",
      agyid: "c1",
      step: 4,
    });
    expect(reply).toEqual({ ok: true, text: "steps の外" });
  });

  // `steps/` 自体が symlink でも読む。
  test("an output under a steps directory that is a link is read", async () => {
    const daemon = daemonWith({
      "agy/c1/conversation.json": record("c1"),
      "../kept-steps/3/output.txt": "リンク先の steps",
    });
    const stepsDir = path.join(
      daemon.paths.stateDir,
      "../home/.gemini/antigravity-cli/brain/c1/.system_generated/steps",
    );
    fs.mkdirSync(path.dirname(stepsDir), { recursive: true });
    fs.symlinkSync(path.join(daemon.paths.stateDir, "../kept-steps"), stepsDir);
    const reply = await requestOk(daemon, USER, {
      op: "agy_step_output_read",
      request_id: "r1",
      sid: "s1",
      agyid: "c1",
      step: 3,
    });
    expect(reply).toEqual({ ok: true, text: "リンク先の steps" });
  });

  test("an agyid of .. and a session are refused", async () => {
    const daemon = daemonWith({ "agy/c1/conversation.json": record("c1") });
    const dots = await requestError(daemon, USER, {
      op: "agy_step_output_read",
      request_id: "r1",
      sid: "s1",
      agyid: "..",
      step: 2,
    });
    expect(dots.error.code).toBe(ErrorCode.bad_request);
    const session = await requestError(daemon, SESSION, {
      op: "agy_step_output_read",
      request_id: "r2",
      sid: "s1",
      agyid: "c1",
      step: 2,
    });
    expect(session.error.code).toBe(ErrorCode.bad_request);
  });
});
