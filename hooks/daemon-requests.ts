// The daemon's requests to the module, and the module's replies (DR-0035 §3).
//
// The daemon writes each request on the module's pipe (module-pipe.ts,
// DR-0071 §6 stage 4), inside a `module_request` push that names the session
// it is to: the id the run was named under when the daemon wrote it. A
// request names an op (`{ v, op, id, args }`); every request with an id gets
// one reply (`{ id, ok, result }` or `{ id, ok: false, error }`), which goes
// back as the op `sidecar_reply` on the pipe the request came on. A request
// that is not one this module runs is logged and not answered: the daemon,
// getting no reply, takes it as unconfirmed at its deadline. The ops are each
// concern's: `prompt.send` (prompt-send.ts), `session.facts` (facts.ts),
// `agent.append` and `agent.send` (subagents.ts),
// `request.override` (request-override.ts), `turn.abort` (turn-abort.ts),
// `session.rename` (session-rename.ts), `fork.ask` and `fork.stop`
// (fork-ask.ts), `notice.append` (agy.ts), `watch.start`, `watch.stop` and
// `watch.note` (watch.ts); `describe` says which ops the module has, and the plugin's
// version.
import { errorText, type Parsed, parseWith } from "@ccmsg/protocol/parse";
import {
  type DescribeResult,
  type FailedSidecarReply,
  SIDECAR_OP_NAMES,
  SIDECAR_REQUEST_VERSION,
  type SidecarErrorCode,
  type SidecarReplyOf,
  type SidecarRequest,
  SidecarRequestSchema,
} from "@ccmsg/protocol/sidecar";
import { appendNotice } from "./agy.ts";
import type { ConversationAppendState } from "./conversation-append.ts";
import type { Engine } from "./engine.ts";
import { currentFacts, type FactsHost } from "./facts.ts";
import { askFork, type ForkState, stopFork } from "./fork-ask.ts";
import { type PipeState, pluginVersion } from "./module-pipe.ts";
import type { TerminalState } from "./own-terminal.ts";
import { type PromptSendState, type QueuedSend, queuePromptSend } from "./prompt-send.ts";
import { requestOverrideSet } from "./request-override.ts";
import type { LifecycleState } from "./session-lifecycle.ts";
import { renameSession } from "./session-rename.ts";
import { appendToAgent, sendToAgent } from "./subagents.ts";
import { abortMainTurn, type TurnAbortState } from "./turn-abort.ts";
import { noteWatch, startWatch, stopWatch, type WatchToolState } from "./watch.ts";

/** What the ops a request runs read and write. */
export type RequestsHost = ConversationAppendState &
  PipeState &
  LifecycleState &
  PromptSendState &
  FactsHost &
  TurnAbortState &
  ForkState &
  TerminalState &
  WatchToolState;

/** The reply to one request this module runs. */
export type Reply =
  | SidecarReplyOf<"describe">
  | SidecarReplyOf<"prompt.send">
  | SidecarReplyOf<"session.facts">
  | SidecarReplyOf<"agent.append">
  | SidecarReplyOf<"agent.send">
  | SidecarReplyOf<"notice.append">
  | SidecarReplyOf<"request.override">
  | SidecarReplyOf<"turn.abort">
  | SidecarReplyOf<"session.rename">
  | SidecarReplyOf<"fork.ask">
  | SidecarReplyOf<"fork.stop">
  | SidecarReplyOf<"watch.start">
  | SidecarReplyOf<"watch.stop">
  | SidecarReplyOf<"watch.note">;

function failed(id: string, code: SidecarErrorCode, message: string): FailedSidecarReply {
  return { id, ok: false, error: { code, message } };
}

/** Read one request, once: a request of this version, of an op the module
 * runs, with that op's args, or a failure (DR-0038). */
export function readRequest(request: unknown): Parsed<SidecarRequest> {
  return parseWith(SidecarRequestSchema, request);
}

/** describe's result. The version is the plugin's, read from its
 * package.json as the run's name reads it (DR-0071 Q9); left out when it
 * cannot be read. */
async function describe($: Engine): Promise<DescribeResult> {
  const version = await pluginVersion($);
  return {
    v: [SIDECAR_REQUEST_VERSION],
    ops: [...SIDECAR_OP_NAMES],
    ...(version !== undefined ? { version } : {}),
  };
}

/** The reply to one request that came to session `sid` in `generation`:
 * the op's, or `internal` when anything is thrown on the way, so every
 * request is answered. Never rejects. */
export async function replyTo(
  $: Engine,
  state: RequestsHost,
  sid: string,
  generation: number,
  request: SidecarRequest,
): Promise<Reply> {
  const { id } = request;
  try {
    switch (request.op) {
      case "describe":
        return { id, ok: true, result: await describe($) };
      case "prompt.send": {
        const { text, override, mode } = request.args;
        const queued: QueuedSend = {
          id,
          text,
          sid,
          generation,
          ...(override !== undefined ? { override } : {}),
          ...(mode !== undefined ? { mode } : {}),
        };
        return await queuePromptSend($, state, queued);
      }
      case "session.facts":
        return { id, ok: true, result: await currentFacts($, state) };
      case "agent.append":
        return { id, ok: true, result: await appendToAgent($, request.args) };
      case "agent.send":
        return { id, ok: true, result: await sendToAgent($, request.args) };
      case "notice.append":
        return { id, ok: true, result: await appendNotice($, state, sid, request.args) };
      case "request.override":
        return { id, ok: true, result: requestOverrideSet($, state, request.args) };
      case "turn.abort":
        return { id, ok: true, result: await abortMainTurn($, state) };
      case "session.rename":
        return { id, ok: true, result: await renameSession($, state, request.args) };
      case "fork.ask":
        return { id, ok: true, result: await askFork($, state, request.args) };
      case "fork.stop":
        return { id, ok: true, result: await stopFork($, state, request.args) };
      case "watch.start":
        return { id, ok: true, result: await startWatch($, state, request.args) };
      case "watch.stop":
        return { id, ok: true, result: await stopWatch($, state, request.args) };
      case "watch.note":
        return { id, ok: true, result: await noteWatch($, state, sid, request.args) };
    }
  } catch (e) {
    $.ui.log(`ccmsg: request ${id} failed: ${errorText(e)}`, { to: "debug" });
    return failed(id, "internal", errorText(e));
  }
}
