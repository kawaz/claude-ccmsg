// Requests to a session's hooks module, to one of its runs (DR-0035 §3),
// whatever the op.
//
// The daemon writes one SidecarRequest on the module's pipe of the run
// (sidecar-runs.ts's RunInbox), inside a `module_request` push (DR-0071 §6
// stage 4). The module answers on the same pipe, arriving here as
// sidecar_reply. What this file owns is writing a request and matching a
// reply to the request it names; which runs a session has is
// sidecar-runs.ts's. What an op's result means belongs to whoever asked for
// the op (user-prompt.ts for prompt.send).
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
import type { RunInbox } from "./sidecar-runs.ts";

interface Waiting {
  /** The pipe the request was written on: the one connection its reply is
   * taken from (DR-0071 Q3, Q6). */
  via: object;
  reply?: SidecarReply;
  notify?: () => void;
}

/** The requests waiting for their module's reply, by request id. Every
 * request has an id of its own, so a reply decides that request and no other;
 * only the first reply under an id counts. A request is answered on the pipe
 * it was written on, whatever id the session runs under by then. */
export class SidecarReplies {
  readonly #waiting = new Map<string, Waiting>();

  /** Register `id` before the line is written, so a reply that beats the
   * write's own completion still finds it. `via` is the pipe it is written
   * on. */
  open(id: string, via: object): void {
    this.#waiting.set(id, { via });
  }

  close(id: string): void {
    this.#waiting.delete(id);
  }

  /** Take `reply`, which came on connection `from`. False when no request
   * is waiting under its id on that pipe: answered and forgotten already,
   * timed out, or never written there. A second reply under an id still
   * waiting is taken as said and changes nothing. */
  take(reply: SidecarReply, from: object): boolean {
    const waiting = this.#waiting.get(reply.id);
    if (waiting === undefined) return false;
    if (waiting.via !== from) return false;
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

/** Injectable effects, so a test can stand in for the request ids and the
 * clock. A pipe is written by the inbox's own `write`. */
export interface SidecarDeps {
  replies: SidecarReplies;
  newId(): string;
  now(): number;
}

/** What became of one request of `Op`. `not_written`: the run's pipe has
 * none of it, so the module never saw it. Otherwise it went in (`written`),
 * and `reply` is the module's answer with its result read by the op's
 * schema — undefined when none came in time, a failure when the result is
 * not of the op's shape (a module of another ccmsg). */
export type SidecarCall<Op extends SidecarOp> =
  | { id: string; write: "not_written" }
  | {
      id: string;
      write: "written";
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

/** Ask the module of a run of `sid` to run `op`, written on the run's pipe
 * (`to`), and wait for its reply within `ms`. */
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
  deps.replies.open(id, to.via);
  if (!to.write(moduleRequestLine(sid, request))) {
    deps.replies.close(id);
    return { id, write: "not_written" };
  }
  const reply = await deps.replies.wait(id, until - deps.now());
  return { id, write: "written", reply: reply === undefined ? undefined : readReply(op, reply) };
}

/** `request` to session `sid`, as the line the daemon writes on a module's
 * pipe (ModuleRequestEventSchema): the request inside the push. */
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
    now: Date.now,
  };
}
