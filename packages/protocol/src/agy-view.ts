// What the webui reads of the daemon's agy conversations (DR-0066 §4), to
// show them in the Timeline: the ops of the user role, apart from the tool
// `agy`'s ops of the session role (agy.ts). Every op names a conversation by
// its agyid and a request by its seq, never by a path: the daemon reads only
// under its own `<stateDir>/agy/`.
import * as v from "valibot";
import { AgyIdSchema } from "./agy.ts";
import type { Output } from "./parse.ts";

const SeqSchema = v.pipe(v.number(), v.integer("seq は整数"), v.minValue(1, "seq は 1 から"));

/** The whole text of a response the delivered note names by its file
 * (`output is <N> bytes, file: <path>`, DR-0066 §7). */
export const AgyResponseReadRequestSchema = v.object({
  op: v.literal("agy_response_read"),
  agyid: AgyIdSchema,
  seq: SeqSchema,
});
export type AgyResponseReadRequest = Output<typeof AgyResponseReadRequestSchema>;

export const AgyResponseReadResponseSchema = v.object({
  ok: v.literal(true),
  text: v.string(),
});
export type AgyResponseReadResponse = Output<typeof AgyResponseReadResponseSchema>;
