// Requests to a session's hooks module on its pipe (DR-0071 §6 stage 4), with
// no op in particular: the request written inside a `module_request` push,
// the reply matched to its request and taken from that pipe alone (Q3, Q6).
import { describe, expect, test } from "bun:test";
import { jsonText, ModuleRequestEventSchema, parseWith } from "@ccmsg/protocol";
import { callSidecar, SidecarReplies, type SidecarDeps } from "../src/sidecar-call.ts";
import type { RunInbox } from "../src/sidecar-runs.ts";

const SID = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";

describe("SidecarReplies", () => {
  const PIPE = {};

  test("the first reply under an id is the one that counts", async () => {
    const replies = new SidecarReplies();
    replies.open("i1", PIPE);
    const waited = replies.wait("i1", 5_000);
    const first = { id: "i1", ok: false, error: { code: "internal", message: "x" } } as const;
    expect(replies.take(first, PIPE)).toBe(true);
    expect(replies.take({ id: "i1", ok: true, result: {} }, PIPE)).toBe(true);
    expect(await waited).toEqual(first);
  });

  test("a reply that arrives before the wait still counts", async () => {
    const replies = new SidecarReplies();
    replies.open("i2", PIPE);
    replies.take({ id: "i2", ok: true, result: 1 }, PIPE);
    expect(await replies.wait("i2", 5_000)).toEqual({ id: "i2", ok: true, result: 1 });
  });

  test("silence until the deadline is no reply, and the id is forgotten", async () => {
    const replies = new SidecarReplies();
    replies.open("i3", PIPE);
    expect(await replies.wait("i3", 20)).toBeUndefined();
    expect(replies.take({ id: "i3", ok: true, result: 1 }, PIPE)).toBe(false);
  });

  test("a reply on another connection is not taken", () => {
    const replies = new SidecarReplies();
    replies.open("i4", PIPE);
    expect(replies.take({ id: "i4", ok: true, result: 1 }, {})).toBe(false);
  });

  test("a closed id takes no reply", () => {
    const replies = new SidecarReplies();
    replies.open("i5", PIPE);
    replies.close("i5");
    expect(replies.take({ id: "i5", ok: true, result: 1 }, PIPE)).toBe(false);
  });
});

function deps(extra: Partial<SidecarDeps> = {}): SidecarDeps {
  return {
    replies: new SidecarReplies(),
    newId: () => "id1",
    now: Date.now,
    ...extra,
  };
}

const PushTextSchema = jsonText(ModuleRequestEventSchema);

/** The pipe `via` of a run of SID, whose lines go to `lines`; `answer`, when
 * given, is called with each request written, as the module would read it. */
function onPipe(
  via: object,
  lines: string[],
  options: { open?: boolean; answer?: (id: string) => void } = {},
): RunInbox {
  return {
    via,
    name: `${SID}.run1 pipe`,
    write: (line) => {
      if (options.open === false) return false;
      lines.push(line);
      const read = parseWith(PushTextSchema, line);
      if (!read.ok) throw new Error(read.failure.summary);
      options.answer?.(read.value.request.id);
      return true;
    },
  };
}

describe("callSidecar", () => {
  // Any op goes out the same way; `describe` stands for one the daemon has no
  // dedicated code for.
  test("the request goes on the pipe as a module_request to the session, and the pipe's reply settles it", async () => {
    const pipe = {};
    const lines: string[] = [];
    const d = deps();
    const called = callSidecar(onPipe(pipe, lines), SID, "describe", {}, 1_000, d);
    const read = parseWith(PushTextSchema, lines[0] ?? "");
    if (!read.ok) throw new Error(read.failure.summary);
    expect(read.value).toEqual({
      ev: "module_request",
      sid: SID,
      request: { v: 1, op: "describe", id: "id1", args: {} },
    });
    const result = { v: [1], ops: ["describe", "prompt.send"] };
    // Another connection, even of the session, does not answer it.
    expect(d.replies.take({ id: "id1", ok: true, result }, {})).toBe(false);
    // The pipe does, under whatever id its run is named by then.
    expect(d.replies.take({ id: "id1", ok: true, result }, pipe)).toBe(true);
    expect(await called).toEqual({
      id: "id1",
      write: "written",
      reply: { ok: true, value: { id: "id1", ok: true, result } },
    });
  });

  // The reply names its request, not its op: the result is read by the op's
  // schema here, where the request was made.
  test("a result not of the op's shape is a failure, not a reply", async () => {
    const pipe = {};
    const d: SidecarDeps = deps();
    const inbox = onPipe(pipe, [], {
      answer: (id) => d.replies.take({ id, ok: true, result: { outcome: "accepted" } }, pipe),
    });
    const call = await callSidecar(inbox, SID, "describe", {}, 1_000, d);
    expect(call).toMatchObject({ id: "id1", write: "written", reply: { ok: false } });
  });

  test("a failed reply is read whatever the op", async () => {
    const error = { code: "internal", message: "describe failed" } as const;
    const pipe = {};
    const d: SidecarDeps = deps();
    const inbox = onPipe(pipe, [], {
      answer: (id) => d.replies.take({ id, ok: false, error }, pipe),
    });
    expect(await callSidecar(inbox, SID, "describe", {}, 1_000, d)).toEqual({
      id: "id1",
      write: "written",
      reply: { ok: true, value: { id: "id1", ok: false, error } },
    });
  });

  test("a pipe that is gone is not written, and its id takes no reply", async () => {
    const pipe = {};
    const d = deps();
    expect(
      await callSidecar(onPipe(pipe, [], { open: false }), OTHER, "describe", {}, 1_000, d),
    ).toEqual({ id: "id1", write: "not_written" });
    expect(d.replies.take({ id: "id1", ok: true, result: 1 }, pipe)).toBe(false);
  });

  test("no reply within the time is a written call without a reply", async () => {
    const call = await callSidecar(onPipe({}, []), SID, "describe", {}, 20, deps());
    expect(call).toEqual({ id: "id1", write: "written", reply: undefined });
  });
});
