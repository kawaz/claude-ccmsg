// Requests to a session's hooks module, to one of its runs (DR-0035 §3),
// whatever the op.
//
// The daemon writes one SidecarRequest where the run takes requests
// (sidecar-runs.ts's RunInbox): on the module's pipe, inside a
// `module_request` push (DR-0071 §6 stage 4), or as a line to the run's
// sidecar socket, which the sidecar copies to a module from before that. The
// module answers on its pipe, or over `POST /op` (DR-0046) from a module of
// an earlier build, arriving here as sidecar_reply. What this file owns is
// writing a request and matching a reply to the request it names; which runs
// a session has, and where each takes requests, is sidecar-runs.ts's. What an
// op's result means belongs to whoever asked for the op (user-prompt.ts for
// prompt.send).
import { randomUUID } from "node:crypto";
import {
  MODULE_REQUEST_EVENT,
  type Parsed,
  parseWith,
  SIDECAR_OPS,
  SIDECAR_REQUEST_VERSION,
  type SidecarArgs,
  type SidecarOp,
  type SidecarReply,
  type SidecarReplyOf,
} from "@ccmsg/protocol";
import { type WriteOutcome, writeSocket } from "./peer-inject.ts";
import type { RunInbox } from "./sidecar-runs.ts";

/** Connect and flush one line to one sidecar. */
export const SIDECAR_WRITE_MS = 2_000;

interface Waiting {
  sid: string;
  /** The pipe the request was written on, when it was: the one connection
   * its reply is taken from (DR-0071 Q3, Q6). */
  via?: object;
  reply?: SidecarReply;
  notify?: () => void;
}

/** The requests waiting for their module's reply, by request id. Every
 * request has an id of its own, so a reply decides that request and no other;
 * only the first reply under an id counts. A request written on a module's
 * pipe is answered on that pipe, whatever id the session runs under by then;
 * one written to a sidecar's socket, by the session it was written to. */
export class SidecarReplies {
  readonly #waiting = new Map<string, Waiting>();

  /** Register `id` before the line is written, so a reply that beats the
   * write's own completion still finds it. `via` is the pipe it is written
   * on, absent for a sidecar's socket. */
  open(id: string, sid: string, via?: object): void {
    this.#waiting.set(id, via === undefined ? { sid } : { sid, via });
  }

  close(id: string): void {
    this.#waiting.delete(id);
  }

  /** The session the request waiting under `id` was written to, or
   * undefined when none waits under it. */
  sessionOf(id: string): string | undefined {
    return this.#waiting.get(id)?.sid;
  }

  /** Take `reply` from session `sid`, which came on connection `from`.
   * False when no request is waiting under its id for that replier — for
   * the pipe it was written on, or for `sid` when it went to a sidecar:
   * answered and forgotten already, timed out, or never sent there. A second
   * reply under an id still waiting is taken as said and changes nothing. */
  take(sid: string, reply: SidecarReply, from?: object): boolean {
    const waiting = this.#waiting.get(reply.id);
    if (waiting === undefined) return false;
    if (waiting.via !== undefined ? waiting.via !== from : waiting.sid !== sid) return false;
    if (waiting.reply === undefined) {
      waiting.reply = reply;
      waiting.notify?.();
    }
    return true;
  }

  /** The first reply under `id`, or undefined when none came within `ms`.
   * The id is forgotten either way. */
  async wait(id: string, ms: number): Promise<SidecarReply | undefined> {
    const waiting = this.#waiting.get(id);
    if (waiting === undefined) return undefined;
    const replied = Promise.withResolvers<SidecarReply | undefined>();
    waiting.notify = () => replied.resolve(waiting.reply);
    if (waiting.reply !== undefined) replied.resolve(waiting.reply);
    const deadline = setTimeout(() => replied.resolve(undefined), Math.max(0, ms));
    try {
      return await replied.promise;
    } finally {
      clearTimeout(deadline);
      this.#waiting.delete(id);
    }
  }
}

/** Injectable effects, so a test can stand in for the sockets and the
 * clock. `write` is the write to a sidecar's socket; a pipe is written by
 * the inbox's own `write`. */
export interface SidecarDeps {
  replies: SidecarReplies;
  newId(): string;
  write(socketPath: string, line: string, ms: number): Promise<WriteOutcome>;
  now(): number;
}

/** What became of one request of `Op`. `not_written`: the run's pipe or
 * sidecar has none of it, so the module never saw it. Otherwise it went in
 * (`written`) or may have (`uncertain`), and `reply` is the module's answer with its
 * result read by the op's schema — undefined when none came in time, a
 * failure when the result is not of the op's shape (a module of another
 * ccmsg). A reply settles an `uncertain` write: the module read the line. */
export type SidecarCall<Op extends SidecarOp> =
  | { id: string; write: "not_written" }
  | {
      id: string;
      write: "written" | "uncertain";
      reply: Parsed<SidecarReplyOf<Op>> | undefined;
    };

/** `reply`, to a request of `op`, with its result read: which op a reply
 * answers is known here, where the request was made, and nowhere on the way. */
function readReply<Op extends SidecarOp>(op: Op, reply: SidecarReply): Parsed<SidecarReplyOf<Op>> {
  if (!reply.ok) return { ok: true, value: reply };
  const result = parseWith<(typeof SIDECAR_OPS)[Op]["result"]>(
    SIDECAR_OPS[op].result,
    reply.result,
  );
  if (!result.ok) return result;
  return { ok: true, value: { id: reply.id, ok: true, result: result.value } };
}

/** Ask the module of a run of `sid` to run `op`, written where the run takes
 * requests (`to`), and wait for its reply. `ms` bounds the write and the
 * wait together. */
export async function callSidecar<Op extends SidecarOp>(
  to: RunInbox,
  sid: string,
  op: Op,
  args: SidecarArgs<Op>,
  ms: number,
  deps: SidecarDeps,
): Promise<SidecarCall<Op>> {
  const until = deps.now() + ms;
  const id = deps.newId();
  const request = { v: SIDECAR_REQUEST_VERSION, op, id, args };
  deps.replies.open(id, sid, to.kind === "pipe" ? to.via : undefined);
  const written: WriteOutcome =
    to.kind === "pipe"
      ? to.write(moduleRequestLine(sid, request))
        ? "written"
        : "not_written"
      : await deps.write(to.socket, `${JSON.stringify(request)}\n`, Math.min(SIDECAR_WRITE_MS, ms));
  if (written === "not_written") {
    deps.replies.close(id);
    return { id, write: written };
  }
  const reply = await deps.replies.wait(id, until - deps.now());
  return { id, write: written, reply: reply === undefined ? undefined : readReply(op, reply) };
}

/** `request` to session `sid`, as the line the daemon writes on a module's
 * pipe (ModuleRequestEventSchema): the request as it is written to a
 * sidecar's socket, inside the push. */
function moduleRequestLine(sid: string, request: object): string {
  return `${JSON.stringify({ ev: MODULE_REQUEST_EVENT, sid, request })}\n`;
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // ESRCH is gone; EPERM is a process that exists but is not ours, so not a
    // harness of this user's session either.
    return false;
  }
}

export function productionSidecarDeps(replies: SidecarReplies): SidecarDeps {
  return {
    replies,
    newId: randomUUID,
    write: (socketPath, line, ms) => writeSocket(socketPath, line, ms),
    now: Date.now,
  };
}
