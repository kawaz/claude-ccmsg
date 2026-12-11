// The rows that go into the session's conversation, passed on to the daemon
// as they go in (DR-0045 §2): what the engine's `session.append` carries, not
// read for what it says. The daemon reads the transcript's jsonl on them for
// the Timelines that follow the session, and later finds in them what it acts
// on. The pushes go on the module's pipe as the run (DR-0071 §6, stage 2),
// one at a time, in the order the rows went in; the rows that went in while a
// push was out go together in the next (the daemon serves the requests of a
// connection side by side, so two pushes out at once could land out of
// order). A push that does not arrive is dropped, not sent again, and its
// rows are read from the jsonl with the next one (DR-0071 Q6). A session
// without a composer pushes none (DR-0071 §7).
import * as v from "valibot";
import type { TranscriptPushRow } from "@ccmsg/protocol";
import { JsonValueSchema } from "@ccmsg/protocol/json-value";
import { errorText, jsonText, parseWith } from "@ccmsg/protocol/parse";
import type { Engine } from "./engine.ts";
import { type PipeState, pipeOp } from "./module-pipe.ts";
import type { LifecycleState } from "./session-lifecycle.ts";

/** What made the row, as the module passes it on: the kind and, for a
 * hook's row, the hook's event. An origin that does not read in this shape
 * is left out, and the row is pushed without it. */
const AppendOriginSchema = v.fallback(
  v.optional(v.looseObject({ kind: v.string(), event: v.optional(v.string()) })),
  undefined,
);

/** What the module reads of `session.append`: the row's uuid, the door it
 * went in by, what made it, whose conversation it is in, and the row as the
 * engine has it. */
export const SessionAppendInputSchema = v.looseObject({
  uuid: v.string(),
  door: v.string(),
  origin: AppendOriginSchema,
  agentId: v.optional(v.string()),
  message: JsonValueSchema,
});

/** What the event settles to when the engine or a plugin beneath refused
 * the row: it is not in the conversation. */
const RefusedSchema = v.looseObject({ deny: v.unknown() });

/** A row with nothing in it (a hook that ran and said nothing): Claude Code
 * writes it no line, so its push would only have the daemon wait for one. */
const EmptyRowSchema = v.looseObject({ content: v.pipe(v.array(v.unknown()), v.length(0)) });

/** The daemon's answer to a push. */
const PushedTextSchema = jsonText(v.looseObject({ ok: v.literal(true) }));

export interface TranscriptPushState {
  /** The rows not pushed yet, oldest first. */
  unpushed: TranscriptPushRow[];
  /** Whether a push is out. */
  pushing: boolean;
}

export function newTranscriptPushState(): TranscriptPushState {
  return { unpushed: [], pushing: false };
}

/** A row went into the conversation (`result` is what the event settled
 * to): push it, or let the push that is out take it next. A refused row, a
 * row with no content, and a row of a session without a composer are not
 * pushed. Never rejects. */
export function rowAppended<R>(
  $: Engine,
  state: TranscriptPushState & PipeState & Pick<LifecycleState, "interactive">,
  input: v.InferOutput<typeof SessionAppendInputSchema>,
  result: R,
): void {
  if (state.interactive !== true) return;
  if (parseWith(RefusedSchema, result).ok) return;
  if (parseWith(EmptyRowSchema, input.message).ok) return;
  state.unpushed.push({
    uuid: input.uuid,
    door: input.door,
    ...(input.origin !== undefined
      ? {
          origin: {
            kind: input.origin.kind,
            ...(input.origin.event !== undefined ? { event: input.origin.event } : {}),
          },
        }
      : {}),
    ...(input.agentId !== undefined ? { agent_id: input.agentId } : {}),
    message: input.message,
  });
  if (!state.pushing) void pushAll($, state);
}

/** Push the rows waiting, and those that come while each push is out, until
 * none waits. Each push is asked as the session's id now. */
async function pushAll($: Engine, state: TranscriptPushState & PipeState): Promise<void> {
  state.pushing = true;
  try {
    while (state.unpushed.length > 0) {
      const rows = state.unpushed.splice(0);
      const sid = await $.session.id();
      const asked = await pipeOp($, state, { op: "transcript_push", rows }, { asSession: sid });
      if (asked.kind === "answered") {
        if (!parseWith(PushedTextSchema, asked.text).ok) {
          $.ui.log(`ccmsg: transcript_push refused: ${asked.text}`, { to: "debug" });
        }
      } else {
        $.ui.log(`ccmsg: transcript_push not delivered (${asked.kind})`, { to: "debug" });
      }
    }
  } catch (error) {
    $.ui.log(`ccmsg: transcript_push failed: ${errorText(error)}`, { to: "debug" });
    state.unpushed.length = 0;
  } finally {
    state.pushing = false;
  }
}
