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
import { sessionConn, startTestDaemon, stopTestDaemon, userConn } from "./helpers.ts";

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
});

describe("agy_transcript_subscribe", () => {
  const brain = (agyid: string) =>
    `../home/.gemini/antigravity-cli/brain/${agyid}/.system_generated/logs/transcript_full.jsonl`;

  test("answers the lines of agy's own transcript of a conversation the daemon keeps", async () => {
    const daemon = daemonWith({
      "agy/c1/conversation.json": record("c1"),
      [brain("c1")]: '{"step_index":0}\n{"step_index":1}\n',
    });
    const reply = await requestOk(daemon, USER, {
      op: "agy_transcript_subscribe",
      request_id: "r1",
      agyid: "c1",
    });
    expect(reply).toEqual({
      ok: true,
      agyid: "c1",
      lines: ['{"step_index":0}', '{"step_index":1}'],
      end: 34,
    });
  });

  test("a conversation agy has not written a transcript of yet is empty", async () => {
    const daemon = daemonWith({ "agy/c1/conversation.json": record("c1") });
    const reply = await requestOk(daemon, USER, {
      op: "agy_transcript_subscribe",
      request_id: "r1",
      agyid: "c1",
    });
    expect(reply).toEqual({ ok: true, agyid: "c1", lines: [], end: 0 });
  });

  test("a conversation the daemon has no record of is not read", async () => {
    const daemon = daemonWith({ [brain("c9")]: '{"step_index":0}\n' });
    const reply = await requestError(daemon, USER, {
      op: "agy_transcript_subscribe",
      request_id: "r1",
      agyid: "c9",
    });
    expect(reply.error.code).toBe(ErrorCode.not_found);
  });

  test("an agyid of .. and a session are refused", async () => {
    const daemon = daemonWith({ "agy/c1/conversation.json": record("c1") });
    const dots = await requestError(daemon, USER, {
      op: "agy_transcript_subscribe",
      request_id: "r1",
      agyid: "..",
    });
    expect(dots.error.code).toBe(ErrorCode.bad_request);
    for (const op of ["agy_transcript_subscribe", "agy_transcript_unsubscribe"] as const) {
      const session = await requestError(daemon, SESSION, { op, request_id: "r2", agyid: "c1" });
      expect(session.error.code).toBe(ErrorCode.bad_request);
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
      agyid: "c1",
      step: 3,
    });
    expect(reply.error.code).toBe(ErrorCode.not_found);
  });

  test("an output that links out of the conversation's steps is not read", async () => {
    const daemon = daemonWith({
      "agy/c1/conversation.json": record("c1"),
      [steps("c1", "2")]: "x",
      "../outside.txt": "steps の外",
    });
    const file = path.join(daemon.paths.stateDir, steps("c1", "4"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.symlinkSync(path.join(daemon.paths.stateDir, "../outside.txt"), file);
    const reply = await requestError(daemon, USER, {
      op: "agy_step_output_read",
      request_id: "r1",
      agyid: "c1",
      step: 4,
    });
    expect(reply.error.code).toBe(ErrorCode.bad_request);
  });

  test("an agyid of .. and a session are refused", async () => {
    const daemon = daemonWith({ "agy/c1/conversation.json": record("c1") });
    const dots = await requestError(daemon, USER, {
      op: "agy_step_output_read",
      request_id: "r1",
      agyid: "..",
      step: 2,
    });
    expect(dots.error.code).toBe(ErrorCode.bad_request);
    const session = await requestError(daemon, SESSION, {
      op: "agy_step_output_read",
      request_id: "r2",
      agyid: "c1",
      step: 2,
    });
    expect(session.error.code).toBe(ErrorCode.bad_request);
  });
});
