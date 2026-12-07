// Requests to a session's hooks module through its sidecar (DR-0035 §3), with
// no op in particular: the line written, the reply matched to its request.
import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import {
  jsonText,
  ModuleRequestEventSchema,
  parseWith,
  type SidecarRequest,
  SidecarRequestSchema,
} from "@ccmsg/protocol";
import { callSidecar, SidecarReplies, type SidecarDeps } from "../src/sidecar-call.ts";
import type { RunInbox } from "../src/sidecar-runs.ts";

const SID = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";

describe("SidecarReplies", () => {
  test("the first reply under an id is the one that counts", async () => {
    const replies = new SidecarReplies();
    replies.open("i1", SID);
    const waited = replies.wait("i1", 5_000);
    const first = { id: "i1", ok: false, error: { code: "internal", message: "x" } } as const;
    expect(replies.take(SID, first)).toBe(true);
    expect(replies.take(SID, { id: "i1", ok: true, result: {} })).toBe(true);
    expect(await waited).toEqual(first);
  });

  test("a reply that arrives before the wait still counts", async () => {
    const replies = new SidecarReplies();
    replies.open("i2", SID);
    replies.take(SID, { id: "i2", ok: true, result: 1 });
    expect(await replies.wait("i2", 5_000)).toEqual({ id: "i2", ok: true, result: 1 });
  });

  test("silence until the deadline is no reply, and the id is forgotten", async () => {
    const replies = new SidecarReplies();
    replies.open("i3", SID);
    expect(await replies.wait("i3", 20)).toBeUndefined();
    expect(replies.take(SID, { id: "i3", ok: true, result: 1 })).toBe(false);
  });

  test("a reply from another session is not taken", () => {
    const replies = new SidecarReplies();
    replies.open("i4", SID);
    expect(replies.take(OTHER, { id: "i4", ok: true, result: 1 })).toBe(false);
  });

  test("a closed id takes no reply", () => {
    const replies = new SidecarReplies();
    replies.open("i5", SID);
    replies.close("i5");
    expect(replies.take(SID, { id: "i5", ok: true, result: 1 })).toBe(false);
  });
});

function deps(extra: Partial<SidecarDeps> = {}): SidecarDeps {
  return {
    replies: new SidecarReplies(),
    newId: () => "id1",
    write: async () => "written",
    now: Date.now,
    ...extra,
  };
}

const RequestTextSchema = jsonText(SidecarRequestSchema);

/** A run written to at its sidecar's socket `socket`. */
function atSidecar(socket: string): RunInbox {
  return { kind: "sidecar", socket, name: path.basename(socket) };
}

/** The request in a line the daemon wrote. */
function requestIn(line: string): SidecarRequest {
  const read = parseWith(RequestTextSchema, line);
  if (!read.ok) throw new Error(`not a sidecar request: ${read.failure.summary}`);
  return read.value;
}

describe("callSidecar", () => {
  // Any op goes out the same way; `describe` stands for one the daemon has no
  // dedicated code for.
  test("writes one versioned line naming the op and waits for its reply", async () => {
    const lines: { socket: string; line: string }[] = [];
    const d: SidecarDeps = deps({
      write: async (socket, line) => {
        lines.push({ socket: path.basename(socket), line });
        d.replies.take(SID, {
          id: requestIn(line).id,
          ok: true,
          result: { v: [1], ops: ["describe", "prompt.send"] },
        });
        return "written";
      },
    });
    const call = await callSidecar(
      atSidecar(`/sidecars/${SID}.100.sock`),
      SID,
      "describe",
      {},
      1_000,
      d,
    );
    expect(lines).toEqual([
      {
        socket: `${SID}.100.sock`,
        line: `${JSON.stringify({ v: 1, op: "describe", id: "id1", args: {} })}\n`,
      },
    ]);
    expect(call).toEqual({
      id: "id1",
      write: "written",
      reply: {
        ok: true,
        value: { id: "id1", ok: true, result: { v: [1], ops: ["describe", "prompt.send"] } },
      },
    });
  });

  // The reply names its request, not its op: the result is read by the op's
  // schema here, where the request was made.
  test("a result not of the op's shape is a failure, not a reply", async () => {
    const d: SidecarDeps = deps({
      write: async (_socket, line) => {
        d.replies.take(SID, { id: requestIn(line).id, ok: true, result: { outcome: "accepted" } });
        return "written";
      },
    });
    const call = await callSidecar(atSidecar("/s"), SID, "describe", {}, 1_000, d);
    expect(call).toMatchObject({ id: "id1", write: "written", reply: { ok: false } });
  });

  test("a failed reply is read whatever the op", async () => {
    const error = { code: "internal", message: "describe failed" } as const;
    const d: SidecarDeps = deps({
      write: async (_socket, line) => {
        d.replies.take(SID, { id: requestIn(line).id, ok: false, error });
        return "written";
      },
    });
    expect(await callSidecar(atSidecar("/s"), SID, "describe", {}, 1_000, d)).toEqual({
      id: "id1",
      write: "written",
      reply: { ok: true, value: { id: "id1", ok: false, error } },
    });
  });

  test("a line nobody took is not written, and its id takes no reply", async () => {
    const d = deps({ write: async () => "not_written" });
    expect(await callSidecar(atSidecar("/s"), SID, "describe", {}, 1_000, d)).toEqual({
      id: "id1",
      write: "not_written",
    });
    expect(d.replies.take(SID, { id: "id1", ok: true, result: 1 })).toBe(false);
  });

  test("no reply within the time is a written call without a reply", async () => {
    const call = await callSidecar(atSidecar("/s"), SID, "describe", {}, 20, deps());
    expect(call).toEqual({ id: "id1", write: "written", reply: undefined });
  });

  // The line may have reached the module after all: its reply is still
  // waited for, and settles the call.
  test("a write that may have gone in still takes the module's reply", async () => {
    const result = { v: [1], ops: ["describe"] };
    const d: SidecarDeps = deps({
      write: async (_socket, line) => {
        d.replies.take(SID, { id: requestIn(line).id, ok: true, result });
        return "uncertain";
      },
    });
    expect(await callSidecar(atSidecar("/s"), SID, "describe", {}, 1_000, d)).toEqual({
      id: "id1",
      write: "uncertain",
      reply: { ok: true, value: { id: "id1", ok: true, result } },
    });
  });
});

// DR-0071 §6 stage 4: a run that takes requests on its module's pipe is
// written to there, the request inside a `module_request` push, and its
// reply is that pipe's alone to give (Q3, Q6).
describe("callSidecar on a module's pipe", () => {
  const PushTextSchema = jsonText(ModuleRequestEventSchema);

  function onPipe(via: object, lines: string[], open = true): RunInbox {
    return {
      kind: "pipe",
      via,
      name: `${SID}.run1 pipe`,
      write: (line) => {
        if (!open) return false;
        lines.push(line);
        return true;
      },
    };
  }

  test("the request goes on the pipe as a module_request to the session, and the pipe's reply settles it", async () => {
    const pipe = {};
    const lines: string[] = [];
    const d = deps({
      write: async () => {
        throw new Error("not a sidecar's socket");
      },
    });
    const called = callSidecar(onPipe(pipe, lines), SID, "describe", {}, 1_000, d);
    const read = parseWith(PushTextSchema, lines[0] ?? "");
    if (!read.ok) throw new Error(read.failure.summary);
    expect(read.value).toEqual({
      ev: "module_request",
      sid: SID,
      request: { v: 1, op: "describe", id: "id1", args: {} },
    });
    const result = { v: [1], ops: ["describe"] };
    // Another connection, even of the session, does not answer it.
    expect(d.replies.take(SID, { id: "id1", ok: true, result }, {})).toBe(false);
    // The pipe does, under whatever id its run is named by then.
    expect(d.replies.take(OTHER, { id: "id1", ok: true, result }, pipe)).toBe(true);
    expect(await called).toEqual({
      id: "id1",
      write: "written",
      reply: { ok: true, value: { id: "id1", ok: true, result } },
    });
  });

  test("a pipe that is gone is not written", async () => {
    const d = deps();
    expect(await callSidecar(onPipe({}, [], false), SID, "describe", {}, 1_000, d)).toEqual({
      id: "id1",
      write: "not_written",
    });
    expect(d.replies.sessionOf("id1")).toBeUndefined();
  });
});
