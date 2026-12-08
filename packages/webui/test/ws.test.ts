// Guards against the pending-resolver leak found in codex review (2026-07-10,
// Minor 3, see docs/findings/2026-07-10-codex-review-evaluation.md): send()
// registers a resolver in `pending` before the response arrives; if the socket
// closes before a reply comes back, that resolver used to sit forever
// (Composer's awaited Promise hangs), and a *later* reconnected socket's reply
// could be mis-delivered to the stale resolver through a reused request_id.
// These tests exercise createWsClient against a
// minimal in-memory WebSocket mock (bun's runtime has no DOM globals, so
// WebSocket/location/localStorage are stubbed for the duration of the file).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createWsClient,
  KEEPALIVE_CHECK_MS,
  KEEPALIVE_IDLE_MS,
  KEEPALIVE_TIMEOUT_MS,
  RECONNECT_DELAYS_MS,
  SANDBOX_GRANT_REPLY_TIMEOUT_MS,
  USER_PROMPT_REPLY_TIMEOUT_MS,
} from "../src/client/ws.ts";
import type { Action } from "../src/client/store.ts";
import {
  parseWith,
  PROTOCOL_VERSION,
  VERSION,
  type JsonObject,
  type JsonValue,
  type Request,
  type RequestOp,
} from "@ccmsg/protocol";
import {
  defined,
  FakeClock,
  instanceOf,
  JsonObjectTextSchema,
  jsonObjectOf,
  requestOf,
  stubGlobal,
} from "./helpers.ts";
import { fullSessionStatusSnapshot } from "./session-status-fixture.ts";
import { _resetPlamoStateForTest } from "../src/client/plamo-translate.ts";

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = MockWebSocket.CONNECTING;
  url: string;
  sent: string[] = [];
  private listeners: Record<string, Array<(ev: unknown) => void>> = {};

  constructor(url: string) {
    this.url = url;
    instances.push(this);
  }

  addEventListener(type: string, cb: (ev: unknown) => void): void {
    (this.listeners[type] ??= []).push(cb);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.triggerClose();
  }

  // --- test-only helpers to drive the mock from outside ---
  /** Deliver one frame to the client. A reply frame (`ok`, no `ev`) that does
   * not name a request is addressed to the oldest request this mock has not
   * answered yet — the ordinary case, where a test just wants "the answer to
   * what I asked". Tests about correlation itself (out-of-order replies) put
   * an explicit `request_id` in the frame and this leaves it alone. */
  triggerMessage(data: string): void {
    let frame = data;
    const read = parseWith(JsonObjectTextSchema, data);
    const obj = read.ok ? read.value : undefined;
    const isReply = obj !== undefined && Object.hasOwn(obj, "ok") && !Object.hasOwn(obj, "ev");
    if (isReply && Object.hasOwn(obj, "request_id")) {
      const rid = obj.request_id;
      if (typeof rid === "string") this.answered.add(rid);
    } else if (isReply) {
      const rid = this.sentRequestIds().find((id) => !this.answered.has(id));
      if (rid !== undefined) {
        this.answered.add(rid);
        frame = JSON.stringify({ ...obj, request_id: rid });
      }
    }
    for (const cb of this.listeners.message ?? []) cb({ data: frame });
  }
  private sentRequestIds(): string[] {
    return this.sent.flatMap((line) => {
      const id = jsonObjectOf(line).request_id;
      return typeof id === "string" ? [id] : [];
    });
  }
  /** request_ids already answered, so the next unaddressed reply moves on to
   * the next outstanding request instead of re-answering this one. */
  private answered = new Set<string>();

  /** Answer the request of `op` this mock has not answered yet, naming it by
   * its request_id — so a test drives the client by what it asked, whatever
   * else it asked before or alongside. */
  replyTo(op: RequestOp, reply: JsonObject): void {
    const request = this.sent
      .map(requestOf)
      .find((sent) => sent.op === op && !this.answered.has(sent.request_id));
    if (request === undefined) throw new Error(`no unanswered ${op} request`);
    this.triggerMessage(JSON.stringify({ ...reply, request_id: request.request_id }));
  }

  triggerClose(): void {
    this.readyState = MockWebSocket.CLOSED;
    for (const cb of this.listeners.close ?? []) cb(undefined);
  }

  // U1: fires the "open" listener connect() registers, so a test can drive
  // createWsClient's actual onOpen handshake (hello -> subscribe ->
  // peers -> agents -> ping) instead of only exercising the standalone
  // send()-wrapper methods (agents()/ping()/peers()/...) directly.
  triggerOpen(): void {
    for (const cb of this.listeners.open ?? []) cb(undefined);
  }
}

/** The ops of the frames this socket sent, oldest first. */
function opsSent(ws: MockWebSocket): JsonValue[] {
  return ws.sent.map((line) => defined(jsonObjectOf(line).op, "the op of a sent frame"));
}

/** The one frame this socket sent for `op`, every field as written; none, or
 * more than one, fails the test. Frames are found by what they ask for, not
 * by where they fall among the others. */
function sentFrame(ws: MockWebSocket, op: RequestOp): JsonObject {
  const frames = ws.sent.map(jsonObjectOf).filter((frame) => frame.op === op);
  if (frames.length !== 1) throw new Error(`expected one ${op} frame, got ${frames.length}`);
  return defined(frames[0], `the ${op} frame`);
}

/** `sentFrame` without its correlation envelope — so a test can assert the
 * exact wire body (excess fields included) without restating the request_id
 * the client stamps on every request. */
function sentBody(ws: MockWebSocket, op: RequestOp): JsonObject {
  const { request_id: _rid, ...body } = sentFrame(ws, op);
  return body;
}

/** The requests this socket sent for `op`, oldest first, read as the daemon
 * would read them. */
function sentRequests<Op extends RequestOp>(
  ws: MockWebSocket,
  op: Op,
): Extract<Request, { op: Op }>[] {
  return ws.sent
    .map(requestOf)
    .filter((request): request is Extract<Request, { op: Op }> => request.op === op);
}

/** The one request this socket sent for `op`; none, or more than one, fails
 * the test. */
function sentRequest<Op extends RequestOp>(
  ws: MockWebSocket,
  op: Op,
): Extract<Request, { op: Op }> {
  const requests = sentRequests(ws, op);
  if (requests.length !== 1) throw new Error(`expected one ${op} request, got ${requests.length}`);
  return defined(requests[0], `the ${op} request`);
}

/** Whether `promise` has settled once every promise job already queued has
 * run — for asserting that a wait has not run out yet. */
async function settledNow(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  const mark = () => {
    settled = true;
  };
  void promise.then(mark, mark);
  await new Promise<void>((resolve) => setImmediate(resolve));
  return settled;
}

/** Run every promise job already queued, so a request whose turn has come
 * is written before the test looks at the wire. */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

let instances: MockWebSocket[] = [];
let storage: Record<string, string> = {};

// bun test runs every test file in one shared process: these globals must be
// *restored* to whatever Bun had (WebSocket is a real builtin there), not
// deleted — `delete globalThis.WebSocket` permanently removes the builtin and
// breaks any later test file that talks to a real daemon over WS. (This
// exact leak made packages/daemon/test/http-transport.test.ts fail with
// "WebSocket is not defined" on CI runners where this file happens to run
// first; locally the file order differed and hid it.)
let restoreGlobals: (() => void)[] = [];

// location.reload() は実行せずここを数えるだけにして、テストプロセスが実
// ページ遷移を試みないようにする (version-guard がページを捨てないことの確認)。
let reloads = 0;
let sessionStore: Record<string, string> = {};

// Every handle created in a test is closed in afterEach even if the test
// fails mid-way: close() also cancels the client's scheduled auto-reconnect
// timer, which would otherwise fire *after* the mocks are torn down and blow
// up an unrelated later test file with "location is not defined".
let openHandles: Array<{ close(): void }> = [];

beforeEach(() => {
  instances = [];
  storage = {};
  openHandles = [];
  restoreGlobals = [stubGlobal("WebSocket", MockWebSocket)];
  reloads = 0;
  sessionStore = {};
  restoreGlobals.push(
    stubGlobal("location", {
      protocol: "http:",
      host: "localhost:8642",
      reload: () => {
        reloads++;
      },
    }),
  );
  restoreGlobals.push(
    stubGlobal("sessionStorage", {
      getItem: (k: string) => sessionStore[k] ?? null,
      setItem: (k: string, v: string) => {
        sessionStore[k] = v;
      },
    }),
  );
  restoreGlobals.push(
    stubGlobal("localStorage", {
      getItem: (k: string) => storage[k] ?? null,
      setItem: (k: string, v: string) => {
        storage[k] = v;
      },
    }),
  );
});

afterEach(() => {
  for (const handle of openHandles) handle.close();
  for (const restore of restoreGlobals.reverse()) restore();
});

describe("createWsClient keepalive", () => {
  test("an open socket that receives nothing is pinged and replaced when the ping also gets no reply", () => {
    const clock = new FakeClock();
    const handle = createWsClient(() => {}, { clock });
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    ws1.triggerOpen();
    const ops = () => ws1.sent.map((raw) => jsonObjectOf(raw).op);

    // The hello handshake itself is deliberately left unanswered: a silently
    // dead TCP/WebSocket can remain OPEN locally while delivering no daemon
    // frames. Keepalive must not depend on the handshake Promise settling.
    clock.advance(KEEPALIVE_IDLE_MS - 1);
    expect(ops()).not.toContain("ping");

    // Idle for the full span: pinged by the next check, and the socket stays
    // while the ping still has time to be answered.
    clock.advance(KEEPALIVE_CHECK_MS);
    expect(ops()).toContain("ping");
    expect(ws1.readyState).toBe(MockWebSocket.OPEN);
    expect(instances).toHaveLength(1);

    // The ping's own wait runs out: the socket is closed and a new one opened.
    clock.advance(KEEPALIVE_TIMEOUT_MS);
    expect(ws1.readyState).toBe(MockWebSocket.CLOSED);
    expect(instances).toHaveLength(2);
  });
});

describe("createWsClient pending queue on close/reconnect", () => {
  test("onClose settles in-flight requests instead of hanging their Promise forever", async () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    // Skip the onOpen hello/subscribe/peers handshake chain (not the
    // concern of this test); just mark the socket open enough for send() to
    // accept a request.
    ws1.readyState = MockWebSocket.OPEN;

    const pendingReq = handle.peers();
    expect(opsSent(ws1)).toEqual(["peers"]); // the request really went out

    // Socket drops before any reply arrives.
    ws1.triggerClose();

    // Must not hang: onClose flushes `pending` synchronously.
    const result = await pendingReq;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("connection_closed");
    }
  });

  test("connect() clears stale pending entries so a fresh reply after reconnect isn't mis-delivered to them", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    // A request is in flight on the old socket, but connect() is invoked
    // again (simulating a reconnect path) before onClose ever ran.
    const stale = handle.peers();
    expect(opsSent(ws1)).toEqual(["peers"]);

    handle.connect();
    const ws2 = defined(instances[1], "the second socket");

    // The stale promise must resolve on its own (flushed by connect()), not
    // stay pending waiting for a reply that will never come on ws1.
    const staleResult = await stale;
    expect(staleResult.ok).toBe(false);

    // A fresh request on the new socket gets its own, correctly-matched reply.
    ws2.readyState = MockWebSocket.OPEN;
    const fresh = handle.peers();
    ws2.triggerMessage(JSON.stringify({ ok: true, peers: [] }));
    const freshResult = await fresh;
    expect(freshResult.ok).toBe(true);
  });

  // DR-0008: fs_list/fs_read wire shape. `path` is only sent when the caller
  // actually passed one (fsList's root call omits it — daemon treats absent
  // as root — rather than send an empty string, keeping the request minimal).
  test("fsList sends {op:'fs_list', sid} without path when path is omitted (root)", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.fsList("sess-1");
    expect(sentBody(ws1, "fs_list")).toEqual({ op: "fs_list", sid: "sess-1" });

    ws1.triggerMessage(JSON.stringify({ ok: true, sid: "sess-1", path: "", entries: [] }));
    const res = await req;
    expect(res.ok).toBe(true);
  });

  test("fsList sends {op:'fs_list', sid, path} when a subdirectory path is given", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    void handle.fsList("sess-1", "src");
    expect(sentBody(ws1, "fs_list")).toEqual({
      op: "fs_list",
      sid: "sess-1",
      path: "src",
    });
  });

  test("fsRead sends {op:'fs_read', sid, path} and resolves the file response", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.fsRead("sess-1", "README.md");
    expect(sentBody(ws1, "fs_read")).toEqual({
      op: "fs_read",
      sid: "sess-1",
      path: "README.md",
    });

    ws1.triggerMessage(
      JSON.stringify({
        ok: true,
        sid: "sess-1",
        path: "README.md",
        size: 5,
        truncated: false,
        binary: false,
        content: "hello",
        mtime: "2026-01-01T00:00:00.000Z",
      }),
    );
    const res = await req;
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.content).toBe("hello");
  });

  test("fsReadExternal sends the exact DR-0024 absolute allowlist path", async () => {
    // No path rewriting or root joining occurs client-side; the daemon owns all
    // exact-match/realpath authorization for the absolute path.
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const externalPath = "/external/shared.md";
    const req = handle.fsReadExternal("sess-1", externalPath);
    expect(sentBody(ws1, "fs_read_external")).toEqual({
      op: "fs_read_external",
      sid: "sess-1",
      path: externalPath,
    });
    ws1.triggerMessage(
      JSON.stringify({
        ok: true,
        sid: "sess-1",
        path: externalPath,
        size: 5,
        truncated: false,
        binary: false,
        content: "hello",
        mtime: "2026-01-01T00:00:00.000Z",
      }),
    );
    const res = await req;
    expect(res.ok).toBe(true);
  });

  // DR-0009: transcript_read wire shape. `before`/`max_bytes` are only sent
  // when the caller actually passed them, mirroring fsList's "omit path when
  // absent" minimal-request convention above.
  test("transcriptRead sends {op:'transcript_read', sid} without before/max_bytes when opts is omitted", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.transcriptRead("sess-1");
    expect(sentBody(ws1, "transcript_read")).toEqual({ op: "transcript_read", sid: "sess-1" });

    ws1.triggerMessage(
      JSON.stringify({
        ok: true,
        sid: "sess-1",
        lines: ["a"],
        start: 0,
        end: 2,
        size: 2,
      }),
    );
    const res = await req;
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.lines).toEqual(["a"]);
  });

  test("transcriptRead sends {op:'transcript_read', sid, before} when paging older", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    void handle.transcriptRead("sess-1", { before: 100 });
    expect(sentBody(ws1, "transcript_read")).toEqual({
      op: "transcript_read",
      sid: "sess-1",
      before: 100,
    });
  });

  test("transcriptRead sends max_bytes only when explicitly passed", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    void handle.transcriptRead("sess-1", { before: 100, max_bytes: 4096 });
    expect(sentBody(ws1, "transcript_read")).toEqual({
      op: "transcript_read",
      sid: "sess-1",
      before: 100,
      max_bytes: 4096,
    });
  });

  // U2 live-tail addendum (DR-0009): transcript_subscribe/unsubscribe wire
  // shape, mirroring the transcriptRead coverage above.
  test("transcriptSubscribe sends {op:'transcript_subscribe', sid} and resolves size", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.transcriptSubscribe("sess-1");
    expect(sentBody(ws1, "transcript_subscribe")).toEqual({
      op: "transcript_subscribe",
      sid: "sess-1",
    });

    ws1.triggerMessage(JSON.stringify({ ok: true, sid: "sess-1", size: 200 }));
    const res = await req;
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.size).toBe(200);
  });

  // DR-0073 §10・§11: the reads of an agy conversation say which session's
  // Timeline reads it, so the daemon reads only its conversations and their
  // descendants. The transcript is read and followed as an agent's is, named
  // by the agyid.
  test("an agy conversation's transcript and step outputs are asked with the session they read for", () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    void handle.transcriptRead("sess-1", { agyid: "c1", before: 30 });
    expect(sentBody(ws1, "transcript_read")).toEqual({
      op: "transcript_read",
      sid: "sess-1",
      agyid: "c1",
      before: 30,
    });
    void handle.transcriptSubscribe("sess-1", { agyid: "c1" });
    expect(sentBody(ws1, "transcript_subscribe")).toEqual({
      op: "transcript_subscribe",
      sid: "sess-1",
      agyid: "c1",
    });
    void handle.agyStepOutputRead("sess-1", "c1", 4);
    expect(sentBody(ws1, "agy_step_output_read")).toEqual({
      op: "agy_step_output_read",
      sid: "sess-1",
      agyid: "c1",
      step: 4,
    });
  });

  test("transcriptUnsubscribe sends {op:'transcript_unsubscribe', sid}", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.transcriptUnsubscribe("sess-1");
    // An unsubscribe waits out the promise jobs already queued, so a
    // subscribe of the same sid in the same commit can take its place.
    await flush();
    expect(sentBody(ws1, "transcript_unsubscribe")).toEqual({
      op: "transcript_unsubscribe",
      sid: "sess-1",
    });

    ws1.triggerMessage(JSON.stringify({ ok: true, sid: "sess-1" }));
    const res = await req;
    expect(res.ok).toBe(true);
  });

  // Guards against the stale-socket mis-delivery found in the adversarial
  // review of the fix above: connect() used to swap `ws` without detaching
  // the old socket's listeners or closing it, so a late reply/close on the
  // discarded socket could still fire onMessage/onClose against the *new*
  // connection's `pending` queue and dispatch. Each listener in connect() is
  // now guarded with `socket !== ws`, and connect() closes the outgoing
  // socket up front — these tests drive the old socket directly (bypassing
  // that close) to prove the guard, not just the close, is what stops it.
  test("stale socket's delayed message does not settle the new socket's pending request", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    handle.connect(); // reconnect path; ws1 is now stale (and already closed)
    const ws2 = defined(instances[1], "the second socket");
    ws2.readyState = MockWebSocket.OPEN;

    const fresh = handle.peers();
    expect(opsSent(ws2)).toEqual(["peers"]);

    // A reply arrives late on the discarded socket. Without the `socket !==
    // ws` guard this would incorrectly settle `fresh` from the stale socket.
    ws1.triggerMessage(JSON.stringify({ ok: true, peers: [] }));

    let settled = false;
    void fresh.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    // The real reply, on the current socket, resolves it correctly.
    ws2.triggerMessage(JSON.stringify({ ok: true, peers: [] }));
    const freshResult = await fresh;
    expect(freshResult.ok).toBe(true);
  });

  // close() must mean "stop", including a reconnect that onClose already
  // queued: an unexpected close schedules a reconnect after the first
  // RECONNECT_DELAYS_MS slot, and a close() arriving in that window cancels
  // it — otherwise the client would silently resurrect itself.
  test("close() cancels an already-scheduled auto-reconnect", () => {
    const clock = new FakeClock();
    const handle = createWsClient(() => {}, { clock });
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    ws1.triggerClose(); // unexpected drop -> reconnect scheduled
    handle.close(); // user says stop before the reconnect runs

    clock.advance(Math.max(...RECONNECT_DELAYS_MS));
    expect(instances).toHaveLength(1); // no resurrected socket
  });

  // The counterpart that keeps the test above from passing on a client that
  // never reconnects at all.
  test("an unexpected close reconnects after the first reconnect delay", () => {
    const clock = new FakeClock();
    const handle = createWsClient(() => {}, { clock });
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    ws1.triggerClose();
    const firstDelay = defined(RECONNECT_DELAYS_MS[0], "the first reconnect delay");
    clock.advance(firstDelay - 1);
    expect(instances).toHaveLength(1);
    clock.advance(1);
    expect(instances).toHaveLength(2);
  });

  // A daemon shutting down refuses the hello (DR-0002 §4) and serves nothing
  // more: the tab shows it as restarting, sends nothing else (no subscribe, no
  // version probe), and its exit's close reconnects as any close does.
  test("a hello refused as the daemon shuts down shows restarting, sends nothing more and reconnects on close", async () => {
    const clock = new FakeClock();
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a), { clock });
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    ws1.triggerOpen();
    ws1.replyTo("hello", {
      ok: false,
      error: {
        code: "daemon_shutting_down",
        msg: "the daemon is shutting down; run the command again once it has exited",
      },
    });
    await flush();
    await flush();
    expect(opsSent(ws1)).toEqual(["hello"]);
    const statuses = actions.flatMap((a) => (a.type === "conn/status" ? [a.status] : []));
    expect(statuses).toEqual(["connected", "restarting"]);
    expect(actions.some((a) => a.type === "version-mismatch/detected")).toBe(false);

    ws1.triggerClose();
    expect(actions.at(-1)).toEqual({ type: "conn/status", status: "disconnected" });
    clock.advance(defined(RECONNECT_DELAYS_MS[0], "the first reconnect delay"));
    expect(instances).toHaveLength(2);
  });

  // On the refused socket nothing more goes out (DR-0002 §4): a request made
  // while it waits for the daemon's exit is rejected unsent, as on a socket
  // that is not open, and the idle keepalive sends no ping. A request written
  // before the refusal (one queued while connecting) is settled by the close,
  // as any request still waiting is.
  test("after a hello refused as the daemon shuts down, no request and no keepalive ping is sent", async () => {
    const clock = new FakeClock();
    const handle = createWsClient(() => {}, { clock });
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    const before = handle.agents();
    ws1.readyState = MockWebSocket.OPEN;
    ws1.triggerOpen();
    ws1.replyTo("hello", {
      ok: false,
      error: {
        code: "daemon_shutting_down",
        msg: "the daemon is shutting down; run the command again once it has exited",
      },
    });
    await flush();
    await flush();
    expect(opsSent(ws1)).toEqual(["hello", "agents"]);

    let rejected: unknown = null;
    try {
      await handle.ping();
    } catch (err) {
      rejected = err;
    }
    expect(instanceOf(rejected, Error, "the rejection").message).toBe("ws not open");
    clock.advance(KEEPALIVE_IDLE_MS + 2 * KEEPALIVE_CHECK_MS + KEEPALIVE_TIMEOUT_MS);
    expect(opsSent(ws1)).toEqual(["hello", "agents"]);
    expect(ws1.readyState).toBe(MockWebSocket.OPEN);
    expect(instances).toHaveLength(1);

    ws1.triggerClose();
    expect(await before).toEqual({
      ok: false,
      error: { code: "connection_closed", msg: "ws connection closed" },
    });
  });

  test("a request made while connecting is sent after hello when the socket opens", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    expect(ws1.readyState).toBe(MockWebSocket.CONNECTING);

    const queued = handle.fsList("sess-1");
    expect(opsSent(ws1)).toEqual([]);

    ws1.readyState = MockWebSocket.OPEN;
    ws1.triggerOpen();
    expect(sentBody(ws1, "hello")).toEqual({
      op: "hello",
      role: "user",
      ccmsg_version: VERSION,
      protocol: PROTOCOL_VERSION,
      // no nav_type: the test runner has no navigation entry, and the UA it
      // does have is not a browser this summary knows.
      ua: "other/other",
    });
    expect(sentBody(ws1, "fs_list")).toEqual({ op: "fs_list", sid: "sess-1" });
    const ops = opsSent(ws1);
    expect(ops.indexOf("fs_list")).toBeGreaterThan(ops.indexOf("hello"));

    const queuedRid = sentRequest(ws1, "fs_list").request_id;
    ws1.triggerMessage(
      JSON.stringify({ ok: true, sid: "sess-1", path: "", entries: [], request_id: queuedRid }),
    );
    const result = await queued;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.entries).toEqual([]);
  });

  test("a request made while connecting rejects if that socket closes", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");

    const queued = handle.fsRead("sess-1", "README.md");
    ws1.triggerClose();

    let caught: unknown;
    try {
      await queued;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(instanceOf(caught, Error, "the rejection").message).toBe("ws connection closed");
  });

  test("stale socket's delayed close does not re-trigger disconnect/reconnect for the new connection", async () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    handle.connect();
    const ws2 = defined(instances[1], "the second socket");
    ws2.readyState = MockWebSocket.OPEN;
    actions.length = 0; // only care about actions dispatched after this point

    // Simulate a duplicate/delayed close event arriving from the discarded
    // socket (e.g. underlying transport fires close asynchronously after
    // connect() already called previous.close()). Without the guard this
    // would dispatch conn/status "disconnected" and schedule a reconnect for
    // the still-live ws2 connection.
    ws1.triggerClose();

    expect(actions).toEqual([]);
    expect(instances.length).toBe(2); // no extra reconnect socket was created
  });
});

// U1: agents()/ping() wire shape, and the onOpen handshake's initial
// op:"agents"/op:"ping" fetch (mirrors the peers() coverage above).
describe("createWsClient agents/ping (U1)", () => {
  test("agents sends {op:'agents'} and resolves the agents list", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.agents();
    expect(sentBody(ws1, "agents")).toEqual({ op: "agents" });

    ws1.triggerMessage(
      JSON.stringify({
        ok: true,
        agents: [
          {
            pid: 1,
            cwd: "/repo",
            kind: "interactive",
            startedAt: 1,
            sessionId: "s1",
            config_dir: "/home/.claude",
          },
        ],
        polled_at: "2026-07-11T00:00:00.000Z",
      }),
    );
    const res = await req;
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.agents).toHaveLength(1);
  });

  test("ping sends {op:'ping'} and resolves exe/script/version", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.ping();
    expect(sentBody(ws1, "ping")).toEqual({ op: "ping" });

    ws1.triggerMessage(
      JSON.stringify({
        ok: true,
        pong: true,
        version: "0.19.0",
        uptime: 10,
        pid: 999,
        clients: 1,
        exe: "/usr/local/bin/bun",
        script: "/repos/claude-ccmsg/main/packages/daemon/src/index.ts",
        http: [],
        httpAllow: [],
        network: "online",
      }),
    );
    const res = await req;
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.script).toBe("/repos/claude-ccmsg/main/packages/daemon/src/index.ts");
    }
  });

  // The wire request carries a client-generated request_id and the Promise
  // settles from the correlated reply — order/per-item failures preserved.
  test("translate sends the texts batch with a request_id and resolves from the reply", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.translate(["English.日本語。", "Second."]);
    const sent = sentFrame(ws1, "translate");
    expect(sent).toEqual({
      op: "translate",
      request_id: defined(sent.request_id, "the request id of the translate frame"),
      texts: ["English.日本語。", "Second."],
    });
    expect(sent.request_id).not.toBe("");
    ws1.triggerMessage(
      JSON.stringify({
        request_id: sent.request_id,
        ok: true,
        results: [
          { ok: true, text: "英語。日本語。" },
          { ok: false, error: "TranslationError.notInstalled" },
        ],
      }),
    );

    const response = await req;
    expect(response).toEqual({
      ok: true,
      results: [
        { ok: true, text: "英語。日本語。" },
        { ok: false, error: "TranslationError.notInstalled" },
      ],
    });
  });

  // The restart form's text goes as the resumed session's first prompt
  // (DR-0028 「restart」).
  test("sessionRestart sends the prompt, the model and the effort with the session id", async () => {
    const sid = "11111111-2222-4333-8444-555555555555";
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.sessionRestart(sid, {
      prompt: "再起動した。続きを",
      model: "opus",
      effort: "high",
    });
    const sent = sentFrame(ws1, "session_restart");
    expect(sent).toEqual({
      op: "session_restart",
      request_id: defined(sent.request_id, "the request id of the session_restart frame"),
      session_id: sid,
      prompt: "再起動した。続きを",
      model: "opus",
      effort: "high",
    });

    ws1.triggerMessage(
      JSON.stringify({
        request_id: sent.request_id,
        ok: true,
        restarted: true,
        session_id: sid,
        exit_code: 0,
        stdout: "",
        stderr: "",
      }),
    );
    expect((await req).ok).toBe(true);
  });

  // session_rename is a slow op (DR-0047): its reply pairs by request_id.
  test("sessionRename sends the title with a request_id and resolves from the reply", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.sessionRename("sid-1", "新しいタイトル");
    const sent = sentFrame(ws1, "session_rename");
    expect(sent).toEqual({
      op: "session_rename",
      request_id: defined(sent.request_id, "the request id of the session_rename frame"),
      session_id: "sid-1",
      title: "新しいタイトル",
    });

    ws1.triggerMessage(
      JSON.stringify({
        request_id: sent.request_id,
        ok: true,
        title: "新しいタイトル",
        outcome: "queued",
      }),
    );

    expect(await req).toEqual({ ok: true, title: "新しいタイトル", outcome: "queued" });
  });

  // DR-0035 §1: the input panel sends the text verbatim as user_prompt and
  // the daemon's answer pairs by request_id.
  test("userPrompt sends user_prompt with the text and resolves from the reply", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.userPrompt("sid-1", "1 行目\n2 行目");
    expect(opsSent(ws1)).toEqual(["user_prompt"]);
    const sent = sentFrame(ws1, "user_prompt");
    expect(sent).toEqual({
      op: "user_prompt",
      request_id: defined(sent.request_id, "the request id of the user_prompt frame"),
      session_id: "sid-1",
      text: "1 行目\n2 行目",
    });

    ws1.triggerMessage(
      JSON.stringify({
        request_id: sent.request_id,
        ok: true,
        outcome: "not_delivered",
        reason: "dialog",
      }),
    );
    expect(await req).toEqual({ ok: true, outcome: "not_delivered", reason: "dialog" });
  });

  // DR-0040 §7: 「! で実行」 sends the command as user_prompt with mode bash,
  // and no override.
  test("userPrompt with mode bash sends it with the text", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    void handle.userPrompt("sid-1", "ls -la", undefined, "bash");
    const sent = sentFrame(ws1, "user_prompt");
    expect(sent).toEqual({
      op: "user_prompt",
      request_id: defined(sent.request_id, "the request id of the user_prompt frame"),
      session_id: "sid-1",
      text: "ls -la",
      mode: "bash",
    });
  });

  // A user_prompt written before the socket closed settles with
  // connection_closed — the panel reads that as "maybe delivered", not as a
  // failure, so this must not hang or reject.
  test("userPrompt written before a close settles with connection_closed", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.userPrompt("sid-1", "hello");
    expect(opsSent(ws1)).toEqual(["user_prompt"]);
    ws1.triggerClose();

    expect(await req).toEqual({
      ok: false,
      error: { code: "connection_closed", msg: "ws connection closed" },
    });
  });

  // A written user_prompt whose answer never comes on a socket that stays
  // open settles with request_timeout once its own deadline passes, so the
  // input panel's lock is released; the late answer is then dropped.
  test("userPrompt settles with request_timeout when no reply comes", async () => {
    const clock = new FakeClock();
    const handle = createWsClient(() => {}, { clock });
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.userPrompt("sid-1", "hello");
    const sent = sentRequest(ws1, "user_prompt");
    clock.advance(USER_PROMPT_REPLY_TIMEOUT_MS - 1);
    expect(await settledNow(req)).toBe(false);
    clock.advance(1);
    expect(await req).toEqual({
      ok: false,
      error: {
        code: "request_timeout",
        msg: `no reply within ${USER_PROMPT_REPLY_TIMEOUT_MS} ms`,
      },
    });
    // The late answer has nothing left to settle and must not throw.
    ws1.triggerMessage(
      JSON.stringify({ request_id: sent.request_id, ok: true, outcome: "accepted" }),
    );
  });

  // A reply inside the deadline wins; the deadline firing afterwards changes
  // nothing.
  test("userPrompt resolves from a reply that beats its deadline", async () => {
    const clock = new FakeClock();
    const handle = createWsClient(() => {}, { clock });
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.userPrompt("sid-1", "hello");
    const sent = sentRequest(ws1, "user_prompt");
    clock.advance(USER_PROMPT_REPLY_TIMEOUT_MS - 1);
    ws1.triggerMessage(
      JSON.stringify({ request_id: sent.request_id, ok: true, outcome: "accepted" }),
    );
    expect(await req).toEqual({ ok: true, outcome: "accepted" });
    // The deadline passing afterwards has nothing left to settle.
    clock.advance(USER_PROMPT_REPLY_TIMEOUT_MS);
  });

  // Still queued behind a connecting socket at the deadline means it was never
  // sent: it rejects (the panel reads that as "could not send") and is not
  // written when the socket opens later.
  test("userPrompt still queued at its deadline rejects and is never written", async () => {
    const clock = new FakeClock();
    const handle = createWsClient(() => {}, { clock });
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    expect(ws1.readyState).toBe(MockWebSocket.CONNECTING);

    const req = handle.userPrompt("sid-1", "hello");
    clock.advance(USER_PROMPT_REPLY_TIMEOUT_MS - 1);
    expect(await settledNow(req)).toBe(false);
    clock.advance(1);
    let rejected: unknown = null;
    try {
      await req;
    } catch (err) {
      rejected = err;
    }
    expect(rejected).toBeInstanceOf(Error);
    expect(instanceOf(rejected, Error, "the rejection").message).toBe("ws not open");
    ws1.readyState = MockWebSocket.OPEN;
    ws1.triggerOpen();
    expect(opsSent(ws1)).not.toContain("user_prompt");
  });

  // The failure path the row's editor renders inline.
  test("sessionRename surfaces a no_module reply as an error", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.sessionRename("sid-1", "t");
    const sent = sentRequest(ws1, "session_rename");
    ws1.triggerMessage(
      JSON.stringify({
        request_id: sent.request_id,
        ok: false,
        error: { code: "no_module", msg: "no hooks module" },
      }),
    );

    const res = await req;
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("no_module");
  });

  // THE regression correlated replies fix: while a slow
  // translate is in flight, a later op's reply must pair with that later op,
  // so nothing is held back and nothing is mis-paired.
  test("a later op's reply resolves while a translate is still outstanding", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const slow = handle.translate(["slow text"]);
    const quick = handle.ping();
    const sentTranslate = sentRequest(ws1, "translate");
    const sentPing = sentRequest(ws1, "ping");
    // ping's reply comes back first — the daemon is no longer gating the
    // connection on the running translation. Named explicitly so it cannot be
    // mis-paired with the translate that is still running.
    ws1.triggerMessage(
      JSON.stringify({
        request_id: sentPing.request_id,
        ok: true,
        pong: true,
        version: "0",
        uptime: 0,
        pid: 1,
        clients: 1,
        exe: "",
        script: "",
        http: [],
        httpAllow: [],
        network: "online",
      }),
    );

    const pingRes = await quick;
    expect(pingRes).toMatchObject({ ok: true, pong: true });

    // translate's Promise is still unsettled; its late reply resolves it.
    ws1.triggerMessage(
      JSON.stringify({
        request_id: sentTranslate.request_id,
        ok: true,
        results: [{ ok: true, text: "遅い" }],
      }),
    );
    const slowRes = await slow;
    expect(slowRes).toEqual({
      ok: true,
      results: [{ ok: true, text: "遅い" }],
    });
  });

  // Two concurrent translates: replies may arrive in ANY order (the daemon
  // answers each as its helper batch finishes) and must pair strictly by
  // request_id, not arrival order.
  test("concurrent translates pair replies by request_id, not arrival order", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const first = handle.translate(["first"]);
    const second = handle.translate(["second"]);
    const ridOf = (text: string) =>
      defined(
        sentRequests(ws1, "translate").find((request) => request.texts[0] === text),
        `the translate of ${text}`,
      ).request_id;
    const rid1 = ridOf("first");
    const rid2 = ridOf("second");
    expect(rid1).not.toBe(rid2);
    // second finishes first — cross order on purpose.
    ws1.triggerMessage(
      JSON.stringify({
        request_id: rid2,
        ok: true,
        results: [{ ok: true, text: "二番" }],
      }),
    );
    ws1.triggerMessage(
      JSON.stringify({
        request_id: rid1,
        ok: true,
        results: [{ ok: true, text: "一番" }],
      }),
    );

    expect(await first).toEqual({
      ok: true,
      results: [{ ok: true, text: "一番" }],
    });
    expect(await second).toEqual({
      ok: true,
      results: [{ ok: true, text: "二番" }],
    });
  });

  // Disconnect while a slow op is still running: flushPending must settle it
  // with connection_closed instead of leaving the Promise (and a Map entry)
  // behind forever.
  test("close settles an unanswered translate with connection_closed", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.translate(["never finishes"]);
    ws1.triggerClose();

    const res = await req;
    expect(res).toEqual({
      ok: false,
      error: { code: "connection_closed", msg: "ws connection closed" },
    });
  });

  // Synchronous validation failure (e.g. invalid_args): the reply IS the
  // error, and the Promise settles from it like any other reply.
  test("a validation-error reply settles a slow op directly", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.translate(["bad"]);
    ws1.triggerMessage(
      JSON.stringify({
        ok: false,
        error: { code: "invalid_args", msg: "nope" },
      }),
    );
    expect(await req).toEqual({
      ok: false,
      error: { code: "invalid_args", msg: "nope" },
    });

    // The lane is clean afterwards: a following ordinary op pairs correctly.
    const ping = handle.ping();
    ws1.triggerMessage(
      JSON.stringify({
        ok: true,
        pong: true,
        version: "0",
        uptime: 0,
        pid: 1,
        clients: 1,
        exe: "",
        script: "",
        http: [],
        httpAllow: [],
        network: "online",
      }),
    );
    expect(await ping).toMatchObject({ ok: true, pong: true });
  });

  // DR-0021 Phase 2: sessionSearch's wire shape — params (excluding op and
  // the 2-phase request_id, both added by the wrapper) pass through
  // untouched (same convention as fsList/transcriptRead's option-object
  // callers), and the Promise resolves from the correlated result event.
  test("sessionSearch sends {op:'session_search', ...params} and resolves hits from the reply", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.sessionSearch({
      query: "foo\nbar",
      case_sensitive: true,
      regex: true,
      mtime_within: "2h",
    });
    const sent = sentFrame(ws1, "session_search");
    expect(sent).toEqual({
      op: "session_search",
      request_id: defined(sent.request_id, "the request id of the session_search frame"),
      query: "foo\nbar",
      case_sensitive: true,
      regex: true,
      mtime_within: "2h",
    });

    ws1.triggerMessage(
      JSON.stringify({
        request_id: sent.request_id,
        ok: true,
        hits: [
          {
            sid: "11111111-2222-3333-4444-555555555555",
            config_dir: "/home/.claude",
            file: "/home/.claude/projects/x/11111111-2222-3333-4444-555555555555.jsonl",
            cwd: "/repos/claude-ccmsg/main",
            repo: "kawaz/claude-ccmsg",
            ws: "main",
            title: "",
            latest_match_at: "2026-07-10T00:00:00.000Z",
            updated_at: "2026-07-15T00:00:00.000Z",
            size: 2048,
            matches: [{ role: "user", text: "foo bar baz" }],
          },
        ],
        files_total: 4,
        files_searched: 2,
        oldest_searched_mtime: "2026-07-14T00:00:00.000Z",
        ended_by: "timeout",
      }),
    );
    const res = await req;
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.hits).toHaveLength(1);
      expect(res.ended_by).toBe("timeout");
      expect(res.files_searched).toBe(2);
    }
  });

  // The onOpen handshake (hello, subscribe, peers, agents,
  // session_errors, ping, translate capability) dispatches the initial
  // daemon-backed state once the socket answers each request — this drives the
  // whole handshake through a live-ish mock instead of calling the ops
  // directly, to guard the wiring in onOpen itself (a regression there wouldn't
  // show up in the unit tests above, which call agents()/ping() standalone).
  test("onOpen handshake dispatches daemon state and host translation availability", async () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    // Drive onOpen by firing its own "open" listener (readyState is already
    // OPEN above so send() inside onOpen will succeed).
    ws1.triggerOpen();

    // Each `await send(...)` in onOpen only resumes (and issues the *next*
    // send()) on a microtask tick after its reply settles — triggerMessage()
    // resolves synchronously but the continuation runs later, so a
    // triggerMessage() fired before that continuation has run lands on an
    // empty `pending` queue and is silently dropped (settle?.() no-ops).
    // `tick()` flushes enough microtasks between each reply for onOpen to
    // reach its next `await send(...)` before the next message arrives.
    const tick = () => Promise.resolve().then(() => Promise.resolve());

    ws1.replyTo("hello", { ok: true, version: "0.19.0", protocol: PROTOCOL_VERSION });
    await tick();
    ws1.replyTo("subscribe", { ok: true, subscribed: true });
    await tick();
    ws1.replyTo("peers", { ok: true, peers: [] });
    await tick();
    ws1.replyTo("agents", {
      ok: true,
      agents: [
        {
          pid: 1,
          cwd: "/repo",
          kind: "interactive",
          startedAt: 1,
          sessionId: "s1",
          config_dir: "/home/.claude",
        },
      ],
      polled_at: null,
    });
    await tick();
    // One connected session stopped on a harness API error.
    ws1.replyTo("session_errors", {
      ok: true,
      errors: [
        {
          sid: "s1",
          text: "API Error: 500",
          timestamp: "2026-07-27T09:00:00Z",
        },
      ],
    });
    await tick();
    ws1.replyTo("ping", {
      ok: true,
      pong: true,
      version: "0.19.0",
      uptime: 1,
      pid: 1,
      clients: 1,
      exe: "/usr/local/bin/bun",
      script: "entry.ts",
      http: [],
      httpAllow: [],
      webui_url: "https://ccmsg.a.example.com",
      webui_urls: ["https://ccmsg.a.example.com", "https://ccmsg.v6.example.com"],
      claude_version: { version: "2.1.312", observed_at: 7 },
      network: "online",
    });
    await tick();
    // empty-batch host translation capability probe: one reply carries the
    // outcome.
    const probe = sentFrame(ws1, "translate");
    expect(probe).toEqual({
      op: "translate",
      request_id: defined(probe.request_id, "the request id of the translate frame"),
      texts: [],
    });
    ws1.replyTo("translate", { ok: true, results: [] });
    await tick();

    const agentsAction = actions.find((a) => a.type === "agents/loaded");
    const errorsAction = actions.find((a) => a.type === "session-errors/loaded");
    const daemonAction = actions.find((a) => a.type === "daemon-info/loaded");
    const translatorAction = actions.find(
      (a) => a.type === "translator/availability" && a.host === true,
    );
    expect(agentsAction).toBeDefined();
    expect(errorsAction).toBeDefined();
    expect(daemonAction).toBeDefined();
    expect(translatorAction).toBeDefined();
    if (agentsAction?.type === "agents/loaded") expect(agentsAction.agents).toHaveLength(1);
    if (errorsAction?.type === "session-errors/loaded")
      expect(errorsAction.errors.map((e) => e.sid)).toEqual(["s1"]);
    if (daemonAction?.type === "daemon-info/loaded") {
      expect(daemonAction.exe).toBe("/usr/local/bin/bun");
      // DR-0043 §8: the endpoints GLOBALS offers and the daemon's reading of
      // the host's Claude Code version come with the same ping.
      expect(daemonAction.webuiUrls).toEqual([
        "https://ccmsg.a.example.com",
        "https://ccmsg.v6.example.com",
      ]);
      expect(daemonAction.claudeVersion).toEqual({ version: "2.1.312", at: 7 });
    }
  });

  // The handshake goes straight from hello to a bare subscribe.
  test("onOpen subscribes with no cursor", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    ws1.triggerOpen();

    const tick = () => Promise.resolve().then(() => Promise.resolve());
    ws1.replyTo("hello", { ok: true, version: "0.19.0", protocol: PROTOCOL_VERSION });
    await tick();

    expect(sentBody(ws1, "subscribe")).toEqual({ op: "subscribe" });
  });

  test("ev:'agents' push dispatches agents/loaded (live update, no request needed)", () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    actions.length = 0;

    ws1.triggerMessage(
      JSON.stringify({
        ev: "agents",
        agents: [
          {
            pid: 2,
            cwd: "/repo2",
            kind: "background",
            startedAt: 2,
            sessionId: "s2",
            config_dir: "/home/.claude",
          },
        ],
        polled_at: "2026-07-11T00:00:00.000Z",
      }),
    );

    expect(actions).toEqual([
      {
        type: "agents/loaded",
        agents: [
          {
            pid: 2,
            cwd: "/repo2",
            kind: "background",
            startedAt: 2,
            sessionId: "s2",
            config_dir: "/home/.claude",
          },
        ],
      },
    ]);
  });

  // U1: ev:"peers" push (issue 2026-07-12-peers-live-update-protocol) —
  // mirrors the ev:"agents" coverage above, dispatches into the same
  // peers/loaded action the one-shot op:"peers" reply in onOpen uses.
  test("ev:'peers' push dispatches peers/loaded (live update, no request needed)", () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    actions.length = 0;

    ws1.triggerMessage(
      JSON.stringify({
        ev: "peers",
        peers: [
          {
            sid: "s2",
            cwd: "/repo2",
            vcs: { type: "jj", workspace: "main", remotes: [] },
          },
        ],
      }),
    );

    expect(actions).toEqual([
      {
        type: "peers/loaded",
        peers: [
          {
            sid: "s2",
            cwd: "/repo2",
            vcs: { type: "jj", workspace: "main", remotes: [] },
          },
        ],
      },
    ]);
  });

  // Mirrors the ev:"agents" coverage above: the push carries the full list
  // (never a delta) and folds into the same action the one-shot
  // op:"session_errors" reply in onOpen uses.
  test("ev:'session_errors' push dispatches session-errors/loaded", () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    actions.length = 0;

    ws1.triggerMessage(
      JSON.stringify({
        ev: "session_errors",
        errors: [
          {
            sid: "s2",
            text: "Prompt is too long",
            timestamp: "2026-07-27T09:00:00Z",
          },
        ],
      }),
    );

    expect(actions).toEqual([
      {
        type: "session-errors/loaded",
        errors: [
          {
            sid: "s2",
            text: "Prompt is too long",
            timestamp: "2026-07-27T09:00:00Z",
          },
        ],
      },
    ]);
  });

  // An empty list is the "every session recovered" push — it must still reach
  // the reducer, otherwise a cleared error would leave the sidebar red forever.
  test("ev:'session_errors' with an empty list still dispatches (clears the set)", () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    actions.length = 0;

    ws1.triggerMessage(JSON.stringify({ ev: "session_errors", errors: [] }));

    expect(actions).toEqual([{ type: "session-errors/loaded", errors: [] }]);
  });

  // The unread says (DR-0045 §7) come as the full set, and an empty set is
  // what the daemon sends once the last one is read: it must still reach the
  // reducer, or the read say's 🔔 would stay on the sidebar.
  test("ev:'say_unread' push dispatches say-unread/loaded, an empty set included", () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    actions.length = 0;

    const say = { session_id: "s2", tool_use_id: "toolu_1", ts: "2026-10-13T00:00:00Z" };
    ws1.triggerMessage(JSON.stringify({ ev: "say_unread", says: [say] }));
    ws1.triggerMessage(JSON.stringify({ ev: "say_unread", says: [] }));

    expect(actions).toEqual([
      { type: "say-unread/loaded", says: [say] },
      { type: "say-unread/loaded", says: [] },
    ]);
  });
});

// DR-0044 §2: turn_abort names the session, and the daemon's answer (or its
// error) is the reply.
describe("createWsClient turn_abort (DR-0044)", () => {
  test("turnAbort sends {op:'turn_abort', session_id} and resolves the reply", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const sid = "11111111-2222-4333-8444-555555555555";
    const req = handle.turnAbort(sid);
    expect(sentBody(ws1, "turn_abort")).toEqual({ op: "turn_abort", session_id: sid });
    ws1.replyTo("turn_abort", { ok: true });
    expect(await req).toEqual({ ok: true });
  });
});

// DR-0030 §7.2: a sandbox grant is waited for while an empty tab stands open
// for it, so its wait is bounded: on a socket that stays open with no answer,
// it settles with request_timeout (the opener then closes the tab).
describe("createWsClient sandbox grants (DR-0030 §7.2, DR-0067)", () => {
  for (const [op, call] of [
    [
      "sandbox_grant",
      (handle: ReturnType<typeof createWsClient>) =>
        handle.sandboxGrant("sid-1", "a.html", "contained"),
    ],
    [
      "sandbox_grant_svg",
      (handle: ReturnType<typeof createWsClient>) => handle.sandboxGrantSvg("<svg/>"),
    ],
  ] as const) {
    test(`${op} settles with request_timeout when no reply comes`, async () => {
      const clock = new FakeClock();
      const handle = createWsClient(() => {}, { clock });
      openHandles.push(handle);
      handle.connect();
      const ws1 = defined(instances[0], "the first socket");
      ws1.readyState = MockWebSocket.OPEN;

      const req = call(handle);
      sentRequest(ws1, op);
      clock.advance(SANDBOX_GRANT_REPLY_TIMEOUT_MS - 1);
      expect(await settledNow(req)).toBe(false);
      clock.advance(1);
      expect(await req).toEqual({
        ok: false,
        error: {
          code: "request_timeout",
          msg: `no reply within ${SANDBOX_GRANT_REPLY_TIMEOUT_MS} ms`,
        },
      });
    });
  }
});

// DR-0043 §6/§8: claude_update is a plain request (no client-side timeout,
// the daemon bounds it), and the version the daemon re-reads reaches every
// tab as ev:"claude_version".
describe("createWsClient claude_update / ev:'claude_version' (DR-0043)", () => {
  test("claudeUpdate sends {op:'claude_update'} and resolves the reply", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const req = handle.claudeUpdate();
    expect(sentBody(ws1, "claude_update")).toEqual({ op: "claude_update" });
    ws1.replyTo("claude_update", { ok: true, version: "2.1.312", exit_code: 0 });
    expect(await req).toEqual({ ok: true, version: "2.1.312", exit_code: 0 });
  });

  test("ev:'claude_version' push dispatches claude-version/observed", () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    actions.length = 0;

    ws1.triggerMessage(
      JSON.stringify({ ev: "claude_version", version: "2.1.312", observed_at: 1_793_000_000_000 }),
    );

    expect(actions).toEqual([
      {
        type: "claude-version/observed",
        observed: { version: "2.1.312", at: 1_793_000_000_000 },
      },
    ]);
  });
});

// DR-0074 §12: the daemon's own login and the current login come with the
// hello and ping replies of each connect and, as the current login changes,
// as ev:"current_login". A field a reply leaves out is not known to that
// daemon, so it replaces what an earlier connection said.
describe("createWsClient logins (DR-0074)", () => {
  const LOGIN = { bootsessionuuid: "B-1", asid: 100_001 };
  const CURRENT = { bootsessionuuid: "B-1", asid: 100_005 };
  const tick = () => Promise.resolve().then(() => Promise.resolve());

  function loginActions(actions: readonly Action[]): Action[] {
    return actions.filter(
      (a) => a.type === "daemon-logins/loaded" || a.type === "current-login/observed",
    );
  }

  /** A connected client whose socket has opened, and the actions it sends. */
  function opened(): { ws1: MockWebSocket; actions: Action[] } {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances.at(-1), "the socket");
    ws1.readyState = MockWebSocket.OPEN;
    ws1.triggerOpen();
    return { ws1, actions };
  }

  test("the hello reply's logins are dispatched as they are", async () => {
    const { ws1, actions } = opened();
    ws1.replyTo("hello", {
      ok: true,
      version: "0.19.0",
      protocol: PROTOCOL_VERSION,
      login: LOGIN,
      current_login: CURRENT,
    });
    await tick();
    expect(loginActions(actions)).toEqual([
      { type: "daemon-logins/loaded", logins: { login: LOGIN, current_login: CURRENT } },
    ]);
  });

  test("a hello reply with no GUI login says null", async () => {
    const { ws1, actions } = opened();
    ws1.replyTo("hello", {
      ok: true,
      version: "0.19.0",
      protocol: PROTOCOL_VERSION,
      login: LOGIN,
      current_login: null,
    });
    await tick();
    expect(loginActions(actions)).toEqual([
      { type: "daemon-logins/loaded", logins: { login: LOGIN, current_login: null } },
    ]);
  });

  test("a hello reply that leaves both out replaces them with nothing", async () => {
    const { ws1, actions } = opened();
    ws1.replyTo("hello", { ok: true, version: "0.19.0", protocol: PROTOCOL_VERSION });
    await tick();
    expect(loginActions(actions)).toEqual([{ type: "daemon-logins/loaded", logins: {} }]);
  });

  test("ev:'current_login' push dispatches current-login/observed, null and left out included", () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances.at(-1), "the socket");
    ws1.readyState = MockWebSocket.OPEN;
    actions.length = 0;

    ws1.triggerMessage(JSON.stringify({ ev: "current_login", current_login: CURRENT }));
    ws1.triggerMessage(JSON.stringify({ ev: "current_login", current_login: null }));
    ws1.triggerMessage(JSON.stringify({ ev: "current_login" }));

    expect(actions).toEqual([
      { type: "current-login/observed", current_login: CURRENT },
      { type: "current-login/observed", current_login: null },
      { type: "current-login/observed", current_login: undefined },
    ]);
  });
});

// DR-0057: the userscript's four ops are plain requests, and every connect
// reads its state for GLOBALS (and for the page start's run) once hello is
// answered.
describe("createWsClient userscript (DR-0057)", () => {
  test("the four methods send their op and resolve the reply", async () => {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;

    const read = handle.userscriptRead();
    expect(sentBody(ws1, "userscript_read")).toEqual({ op: "userscript_read" });
    ws1.replyTo("userscript_read", { ok: true });
    expect(await read).toEqual({ ok: true });

    const write = handle.userscriptWrite("export async function userscript(util) {}\n");
    expect(sentBody(ws1, "userscript_write")).toEqual({
      op: "userscript_write",
      source: "export async function userscript(util) {}\n",
    });
    ws1.replyTo("userscript_write", { ok: true });
    expect(await write).toEqual({ ok: true });

    const load = handle.userscriptLoad();
    expect(sentBody(ws1, "userscript_load")).toEqual({ op: "userscript_load" });
    ws1.replyTo("userscript_load", { ok: true, js: "export const x = 1;" });
    expect(await load).toEqual({ ok: true, js: "export const x = 1;" });

    const deleted = handle.userscriptDelete();
    expect(sentBody(ws1, "userscript_delete")).toEqual({ op: "userscript_delete" });
    ws1.replyTo("userscript_delete", { ok: true });
    expect(await deleted).toEqual({ ok: true });
  });

  test("onOpen reads whether one is saved after hello and dispatches it", async () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    ws1.triggerOpen();
    const tick = () => Promise.resolve().then(() => Promise.resolve());
    ws1.replyTo("hello", { ok: true, version: VERSION, protocol: PROTOCOL_VERSION });
    await tick();
    expect(sentBody(ws1, "userscript_read")).toEqual({ op: "userscript_read" });
    ws1.replyTo("userscript_read", { ok: true, source: "x" });
    await tick();
    expect(actions).toContainEqual({ type: "userscript/saved", saved: true });
  });
});

// DR-0063 §7: a project's autoMode — the three ops are plain requests; the
// read and the push both put the project's sections into the store under its
// key.
describe("createWsClient project autoMode (DR-0063)", () => {
  const PROJECT = {
    environment: [],
    allow: ["run the tests"],
    soft_deny: [],
    hard_deny: [],
  };

  test("the three methods send their op; the read's project goes into the store", async () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    actions.length = 0;

    const read = handle.projectAutoModeRead("sid-1");
    expect(sentBody(ws1, "project_auto_mode_read")).toEqual({
      op: "project_auto_mode_read",
      session_id: "sid-1",
    });
    const reply = {
      ok: true as const,
      key: "repo:github.com/o/r",
      label: "github.com/o/r",
      project: PROJECT,
      user: { unavailable: "config dir が分からない" },
    };
    ws1.replyTo("project_auto_mode_read", reply);
    expect(await read).toEqual(reply);
    expect(actions).toEqual([
      { type: "project-auto-mode/loaded", key: "repo:github.com/o/r", project: PROJECT },
    ]);

    const write = handle.projectAutoModeWrite("sid-1", "allow", {
      index: 0,
      before: "run the tests",
      text: "",
    });
    expect(sentBody(ws1, "project_auto_mode_write")).toEqual({
      op: "project_auto_mode_write",
      session_id: "sid-1",
      section: "allow",
      index: 0,
      before: "run the tests",
      text: "",
    });
    ws1.replyTo("project_auto_mode_write", { ok: true, project: PROJECT });
    expect(await write).toEqual({ ok: true, project: PROJECT });

    const defaults = handle.autoModeDefaultsRead("v1");
    expect(sentBody(ws1, "auto_mode_defaults_read")).toEqual({
      op: "auto_mode_defaults_read",
      version: "v1",
    });
    const builtin = {
      ok: true as const,
      version: "v1",
      label: "2.1.330 (Claude Code)",
      defaults: { environment: [], allow: [], soft_deny: ["s"], hard_deny: [] },
    };
    ws1.replyTo("auto_mode_defaults_read", builtin);
    expect(await defaults).toEqual(builtin);
  });

  test("ev:'project_auto_mode' dispatches project-auto-mode/loaded", () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    actions.length = 0;
    ws1.triggerMessage(
      JSON.stringify({ ev: "project_auto_mode", key: "cwd:/w", project: PROJECT }),
    );
    expect(actions).toEqual([
      { type: "project-auto-mode/loaded", key: "cwd:/w", project: PROJECT },
    ]);
  });
});

// U2 live-tail addendum (DR-0009): ev:"transcript" pushes relayed as
// timeline/tail actions, mirroring the ev:"agents" coverage above.
describe("createWsClient transcript live-tail push (U2)", () => {
  test("ev:'transcript' push dispatches timeline/tail with the wire fields verbatim", () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    actions.length = 0;

    ws1.triggerMessage(
      JSON.stringify({
        ev: "transcript",
        sid: "sess-1",
        lines: ['{"type":"user"}'],
        start: 100,
        end: 130,
        size: 130,
      }),
    );

    expect(actions).toEqual([
      {
        type: "timeline/tail",
        sid: "sess-1",
        lines: ['{"type":"user"}'],
        start: 100,
        end: 130,
        size: 130,
      },
    ]);
  });

  // Multiple lines in one push (the daemon batches contiguous appends) must
  // all reach the dispatched action, not just the first.
  test("ev:'transcript' push with multiple lines carries all of them", () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    actions.length = 0;

    ws1.triggerMessage(
      JSON.stringify({
        ev: "transcript",
        sid: "sess-1",
        lines: ["line-a", "line-b", "line-c"],
        start: 0,
        end: 50,
        size: 50,
      }),
    );

    const action = actions[0];
    expect(action?.type).toBe("timeline/tail");
    if (action?.type === "timeline/tail")
      expect(action.lines).toEqual(["line-a", "line-b", "line-c"]);
  });
});

// DR-0073 §11: the lines a followed agy conversation's transcript grew by come
// as ev:"transcript" with its agyid, relayed as timeline/tail of that agent.
describe("createWsClient agy transcript push", () => {
  test("ev:'transcript' push with an agyid dispatches timeline/tail of the agy conversation", () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    actions.length = 0;

    ws1.triggerMessage(
      JSON.stringify({
        ev: "transcript",
        sid: "sess-1",
        agyid: "c1",
        lines: ['{"step_index":3}'],
        start: 40,
        end: 57,
        size: 57,
      }),
    );

    expect(actions).toEqual([
      {
        type: "timeline/tail",
        sid: "sess-1",
        agent: { agyid: "c1" },
        lines: ['{"step_index":3}'],
        start: 40,
        end: 57,
        size: 57,
      },
    ]);
  });
});

// DR-0020 Phase 2: ev:"session_status" pushes relayed as session-status/loaded
// actions, mirroring the ev:"transcript" coverage above. The push carries the
// snapshot fields inline (ev/sid + status snapshot); the relay hands every
// snapshot field to the reducer, the same path the subscribe response's own
// initial dispatch takes (SessionView).
describe("createWsClient session_status push (DR-0020)", () => {
  test("ev:'session_status' push dispatches session-status/loaded with every snapshot field", () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    actions.length = 0;

    const snapshot = fullSessionStatusSnapshot();
    ws1.triggerMessage(JSON.stringify({ ev: "session_status", sid: "sess-1", ...snapshot }));

    expect(actions).toEqual([{ type: "session-status/loaded", sid: "sess-1", snapshot }]);
  });
});

// The daemon follows a sid once per connection (a second subscribe changes
// nothing, an unsubscribe drops it) and acts on a connection's requests
// concurrently, so the client keeps the order of one sid's subscribe /
// unsubscribe (subscription-order.ts). Without it, SessionView's effect
// re-running for the same sid wrote subscribe, subscribe, unsubscribe and the
// page stopped receiving ev:"session_status" (issue
// 2026-10-26-session-status-subscribe-dropped-on-load).
describe("createWsClient session_status subscription order", () => {
  const SID = "sess-1";

  function openClient(): { handle: ReturnType<typeof createWsClient>; ws: MockWebSocket } {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws = defined(instances.at(-1), "the socket");
    ws.readyState = MockWebSocket.OPEN;
    return { handle, ws };
  }

  function answerSubscribe(ws: MockWebSocket, sid = SID): void {
    ws.replyTo("session_status_subscribe", { ok: true, sid, ...fullSessionStatusSnapshot() });
  }

  test("an unsubscribe is written only after the subscribe it undoes is answered", async () => {
    const { handle, ws } = openClient();
    const subscribed = handle.sessionStatusSubscribe(SID);
    const unsubscribed = handle.sessionStatusUnsubscribe(SID);
    await flush();
    expect(opsSent(ws)).toEqual(["session_status_subscribe"]);

    answerSubscribe(ws);
    expect((await subscribed).ok).toBe(true);
    await flush();
    expect(opsSent(ws)).toEqual(["session_status_subscribe", "session_status_unsubscribe"]);

    ws.replyTo("session_status_unsubscribe", { ok: true, sid: SID });
    expect(await unsubscribed).toEqual({ ok: true, sid: SID });
  });

  test("unsubscribe then subscribe of the same sid, called together, writes only the subscribe", async () => {
    // The effect's cleanup and its re-run happen in one commit: the cleanup's
    // unsubscribe must not reach the daemon after the re-run's subscribe.
    const { handle, ws } = openClient();
    void handle.sessionStatusSubscribe(SID);
    await flush();
    answerSubscribe(ws);
    await flush();

    const unsubscribed = handle.sessionStatusUnsubscribe(SID);
    const resubscribed = handle.sessionStatusSubscribe(SID);
    await flush();
    expect(opsSent(ws)).toEqual(["session_status_subscribe", "session_status_subscribe"]);
    expect(await unsubscribed).toEqual({ ok: true, sid: SID });

    answerSubscribe(ws);
    expect((await resubscribed).ok).toBe(true);
    await flush();
    expect(opsSent(ws)).toEqual(["session_status_subscribe", "session_status_subscribe"]);
  });

  test("a re-subscribe while the first subscribe is unanswered waits for it and drops the unsubscribe", async () => {
    // The order the issue observed: the re-run came before the first reply.
    const { handle, ws } = openClient();
    void handle.sessionStatusSubscribe(SID);
    void handle.sessionStatusUnsubscribe(SID);
    void handle.sessionStatusSubscribe(SID);
    await flush();
    expect(opsSent(ws)).toEqual(["session_status_subscribe"]);

    answerSubscribe(ws);
    await flush();
    expect(opsSent(ws)).toEqual(["session_status_subscribe", "session_status_subscribe"]);
    answerSubscribe(ws);
    await flush();
    expect(opsSent(ws)).toEqual(["session_status_subscribe", "session_status_subscribe"]);
  });

  test("a subscribe after an unsubscribe already written waits for its reply", async () => {
    const { handle, ws } = openClient();
    void handle.sessionStatusSubscribe(SID);
    await flush();
    answerSubscribe(ws);
    void handle.sessionStatusUnsubscribe(SID);
    await flush();
    expect(opsSent(ws)).toEqual(["session_status_subscribe", "session_status_unsubscribe"]);

    const resubscribed = handle.sessionStatusSubscribe(SID);
    await flush();
    expect(opsSent(ws)).toEqual(["session_status_subscribe", "session_status_unsubscribe"]);

    ws.replyTo("session_status_unsubscribe", { ok: true, sid: SID });
    await flush();
    expect(opsSent(ws)).toEqual([
      "session_status_subscribe",
      "session_status_unsubscribe",
      "session_status_subscribe",
    ]);
    answerSubscribe(ws);
    expect((await resubscribed).ok).toBe(true);
  });

  test("requests for different sids are not held behind each other", async () => {
    const { handle, ws } = openClient();
    void handle.sessionStatusSubscribe("sess-a");
    void handle.sessionStatusSubscribe("sess-b");
    await flush();
    expect(sentRequests(ws, "session_status_subscribe").map((r) => r.sid)).toEqual([
      "sess-a",
      "sess-b",
    ]);
  });

  test("a subscribe the closed socket never answered does not hold the next one back", async () => {
    const { handle, ws: ws1 } = openClient();
    const lost = handle.sessionStatusSubscribe(SID);
    await flush();
    ws1.triggerClose();
    expect((await lost).ok).toBe(false);

    handle.connect();
    const ws2 = defined(instances[1], "the reconnected socket");
    ws2.readyState = MockWebSocket.OPEN;
    const again = handle.sessionStatusSubscribe(SID);
    await flush();
    expect(opsSent(ws2)).toEqual(["session_status_subscribe"]);
    answerSubscribe(ws2);
    expect((await again).ok).toBe(true);
  });
});

// The live tail has the same per-connection set on the daemon, and Timeline's
// tail effect undoes its subscribe on leaving the view: leaving and coming
// back before the first subscribe is answered used to write subscribe,
// subscribe, unsubscribe, and the view stopped receiving ev:"transcript".
describe("createWsClient transcript subscription order", () => {
  const SID = "sess-1";

  function openClient(): { handle: ReturnType<typeof createWsClient>; ws: MockWebSocket } {
    const handle = createWsClient(() => {});
    openHandles.push(handle);
    handle.connect();
    const ws = defined(instances.at(-1), "the socket");
    ws.readyState = MockWebSocket.OPEN;
    return { handle, ws };
  }

  test("a subscribe of a sid with nothing in flight is written at once", () => {
    const { handle, ws } = openClient();
    void handle.transcriptSubscribe(SID);
    expect(opsSent(ws)).toEqual(["transcript_subscribe"]);
  });

  test("leaving and coming back before the subscribe is answered writes no unsubscribe", async () => {
    const { handle, ws } = openClient();
    void handle.transcriptSubscribe(SID);
    const left = handle.transcriptUnsubscribe(SID);
    await flush();
    const back = handle.transcriptSubscribe(SID);
    await flush();
    expect(opsSent(ws)).toEqual(["transcript_subscribe"]);

    ws.replyTo("transcript_subscribe", { ok: true, sid: SID, size: 10 });
    await flush();
    expect(opsSent(ws)).toEqual(["transcript_subscribe", "transcript_subscribe"]);
    expect(await left).toEqual({ ok: true, sid: SID });

    ws.replyTo("transcript_subscribe", { ok: true, sid: SID, size: 10 });
    expect((await back).ok).toBe(true);
    await flush();
    expect(opsSent(ws)).toEqual(["transcript_subscribe", "transcript_subscribe"]);
  });

  test("leaving after the subscribe is answered writes the unsubscribe", async () => {
    const { handle, ws } = openClient();
    void handle.transcriptSubscribe(SID);
    ws.replyTo("transcript_subscribe", { ok: true, sid: SID, size: 10 });
    await flush();
    const left = handle.transcriptUnsubscribe(SID);
    await flush();
    expect(opsSent(ws)).toEqual(["transcript_subscribe", "transcript_unsubscribe"]);
    ws.replyTo("transcript_unsubscribe", { ok: true, sid: SID });
    expect(await left).toEqual({ ok: true, sid: SID });
  });
});

// 古い bundle のまま新 daemon と喋り続けるタブを畳む (issue 2026-09-03)。
// 判定そのものの分岐は version-guard.test.ts が持つので、ここで見るのは
// 「onOpen の hello 応答が判定に繋がっていて、接続のたびに通る」こと。
describe("createWsClient daemon version guard", () => {
  /** hello だけ返して onOpen の version 判定を通す (以降の handshake の
   *  応答は判定に関与しないので返さない)。 */
  async function helloWith(version: string, dispatch: (a: Action) => void): Promise<void> {
    const handle = createWsClient(dispatch);
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[instances.length - 1], "the latest socket");
    ws1.readyState = MockWebSocket.OPEN;
    ws1.triggerOpen();
    ws1.replyTo("hello", { ok: true, version, protocol: PROTOCOL_VERSION });
    await Promise.resolve().then(() => Promise.resolve());
  }

  function newerThanBundle(): string {
    const major = Number.parseInt(VERSION.split(".")[0] ?? "0", 10);
    return `${major + 1}.0.0`;
  }

  test("bundle と同じ version の daemon にはリロードも通知もしない", async () => {
    const actions: Action[] = [];
    await helloWith(VERSION, (a) => actions.push(a));
    expect(reloads).toBe(0);
    expect(actions).toContainEqual({
      type: "version-mismatch/detected",
      mismatch: null,
    });
  });

  // 読み直す瞬間はユーザが決める。検出しても reload は 0 回で、導線だけが立つ。
  test("daemon の方が新しければ読み直さず導線だけ出す", async () => {
    const newer = newerThanBundle();
    const actions: Action[] = [];
    await helloWith(newer, (a) => actions.push(a));
    expect(reloads).toBe(0);
    expect(actions).toContainEqual({
      type: "version-mismatch/detected",
      mismatch: { daemonVersion: newer, protocolChanged: false },
    });
  });

  // A daemon of another protocol major refuses this tab's hello (DR-0002 §4):
  // its version and protocol come from ping, and the major tells the tab that
  // nothing it sends is served until it reloads — the red guide, not the blue.
  test("hello が断られ ping の protocol の major が bundle と違えば、protocol の変化として出す", async () => {
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[instances.length - 1], "the latest socket");
    ws1.readyState = MockWebSocket.OPEN;
    ws1.triggerOpen();
    const nextMajor = { major: PROTOCOL_VERSION.major + 1, minor: 0 };
    ws1.replyTo("hello", {
      ok: false,
      error: { code: "bad_request", msg: "client speaks protocol 2.0, this daemon speaks 3.0" },
    });
    await flush();
    ws1.replyTo("ping", {
      ok: true,
      pong: true,
      version: VERSION,
      protocol: nextMajor,
      uptime: 1,
      pid: 1,
      clients: 1,
      http: [],
      httpAllow: [],
      network: "off",
    });
    await flush();
    expect(reloads).toBe(0);
    expect(actions).toContainEqual({
      type: "version-mismatch/detected",
      mismatch: { daemonVersion: VERSION, protocolChanged: true },
    });
  });
});

// ja(plamo) (DR-0049): hello が翻訳サーバの URL を載せてきたら、ブラウザから
// `<url>/health` を確かめ、通った時だけ store に URL を入れる (= タブが出る)。
// 接続のたびに最初に null へ戻すので、前の接続の URL は残らない。
describe("ja(plamo) の可用性", () => {
  const PLAMO_URL = "https://translate.example.test";

  /** hello を返し、health が `healthCallsToAwait` 回叩かれるのを待ってから
   * (0 なら待たずに) 出た translator/plamo の action を返す。 */
  async function plamoActionsAfterHello(opts: {
    url?: string;
    health: () => Response;
    healthCallsToAwait: number;
  }): Promise<{ actions: Action[]; healthCalls: string[] }> {
    _resetPlamoStateForTest({ retryDelayMs: 0 });
    const healthCalls: string[] = [];
    const { promise: healthDone, resolve: resolveHealthDone } = Promise.withResolvers<void>();
    if (opts.healthCallsToAwait === 0) resolveHealthDone();
    restoreGlobals.push(
      stubGlobal("fetch", async (input: string) => {
        healthCalls.push(input);
        if (healthCalls.length === opts.healthCallsToAwait) resolveHealthDone();
        return opts.health();
      }),
    );
    const actions: Action[] = [];
    const handle = createWsClient((a) => actions.push(a));
    openHandles.push(handle);
    handle.connect();
    const ws1 = defined(instances[0], "the first socket");
    ws1.readyState = MockWebSocket.OPEN;
    ws1.triggerOpen();
    ws1.replyTo("hello", {
      ok: true,
      version: VERSION,
      protocol: PROTOCOL_VERSION,
      ...(opts.url !== undefined ? { translate_plamo_url: opts.url } : {}),
    });
    await healthDone;
    // 最後の health の応答から dispatch までの continuation を流す。
    await flush();
    return { actions: actions.filter((a) => a.type === "translator/plamo"), healthCalls };
  }

  test("health が 200 なら URL を store に入れる", async () => {
    const { actions, healthCalls } = await plamoActionsAfterHello({
      url: PLAMO_URL,
      health: () => new Response('{"status":"ok"}'),
      healthCallsToAwait: 1,
    });
    expect(healthCalls).toEqual([`${PLAMO_URL}/health`]);
    expect(actions).toEqual([
      { type: "translator/plamo", url: null },
      { type: "translator/plamo", url: PLAMO_URL },
    ]);
  });

  test("health が通らなければ URL を入れない (タブを出さない)", async () => {
    const { actions, healthCalls } = await plamoActionsAfterHello({
      url: PLAMO_URL,
      health: () => new Response("down", { status: 503 }),
      healthCallsToAwait: 2,
    });
    expect(healthCalls).toHaveLength(2);
    expect(actions).toEqual([{ type: "translator/plamo", url: null }]);
  });

  test("hello に URL が無ければ health も叩かない", async () => {
    const { actions, healthCalls } = await plamoActionsAfterHello({
      health: () => new Response("ok"),
      healthCallsToAwait: 0,
    });
    expect(healthCalls).toEqual([]);
    expect(actions).toEqual([{ type: "translator/plamo", url: null }]);
  });
});
