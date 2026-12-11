// The wake of a session's main conversation (DR-0066 §7, K16, K17; DR-0077
// §16), as schemas (DR-0038): the hooks module asks it once the main
// conversation stopped without a request that carried a text the module
// added to it (an agy response, a watch notice), and the daemon writes the
// wake of no content (EMPTY_WAKE_TEXT) into the asking session's peer socket.
//
// The hooks module bundles this file, so it imports nothing but valibot and
// parse.ts.
import * as v from "valibot";
import { jsonText, type Output } from "./parse.ts";

/** conversation_wake: start the asking session's main conversation. Session
 * role only; the session woken is the connection's, never one named. */
export const ConversationWakeRequestSchema = v.object({ op: v.literal("conversation_wake") });

/** The same request under the name a hooks module bundled before
 * conversation_wake sends (it was asked only for agy's responses then).
 * Served while sessions that loaded such a module run (DR-0077 段 3, as
 * DR-0071 段 6 keeps the older modules' ways in until their sessions are
 * gone). */
export const AgyWakeRequestSchema = v.object({ op: v.literal("agy_wake") });

/** Whether the wake was written into a run of the session. */
export const ConversationWakeResponseSchema = v.object({
  ok: v.literal(true),
  woken: v.boolean(),
});
export type ConversationWakeResponse = Output<typeof ConversationWakeResponseSchema>;
export const ConversationWakeResponseTextSchema = jsonText(ConversationWakeResponseSchema);
