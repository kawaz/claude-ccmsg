// What the webui reads of the agy conversations (agy-view.ts): user role
// only, a conversation named by its agyid and a request by its seq, read
// only from directories right under `<stateDir>/agy/`.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { ErrorCode } from "@ccmsg/protocol";
import type { Conn } from "../src/server.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";
import { requestError, requestOk, stubDaemon } from "./drive-request.ts";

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
