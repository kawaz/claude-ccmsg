// What the webui reads of the daemon's agy conversations (DR-0066 §4), to
// show them in the Timeline: the ops of the user role, apart from the tool
// `agy`'s ops of the session role (agy.ts). Every op names a conversation by
// its agyid and a request by its seq, never by a path: the daemon reads only
// under its own `<stateDir>/agy/`.
import * as v from "valibot";
import { AgyIdSchema } from "./agy.ts";
import type { Output } from "./parse.ts";

const SeqSchema = v.pipe(v.number(), v.integer("seq は整数"), v.minValue(1, "seq は 1 から"));

/** The session whose Timeline reads an agy conversation (DR-0073 §10): the
 * daemon reads only a conversation that session started, or one of its
 * descendants (§1). */
const ViewerSidSchema = v.pipe(v.string(), v.nonEmpty("Expected the session id"));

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

/** The fields of one descendant of an agy conversation beside its children
 * (DR-0072 §8, §15): a subagent agy started, as agy's own records have it.
 * `role` and `type_name` are its record's `subagentDescriptor`, `state` its
 * record's `state` as written (`SUBAGENT_STATE_ALIVE`, `SUBAGENT_STATE_KILLED`,
 * an open set). The rest is read off its transcript: `model` the `model` of
 * its latest `PLANNER_RESPONSE` line (`gemini-4-neon-high`), `last_at` the
 * `created_at` of its last line, and `in_turn` whether that line is inside a
 * turn rather than its end (a `PLANNER_RESPONSE` with no tool call, or an
 * `ERROR_MESSAGE`); a transcript with no line yet is inside its first turn. */
const AgyDescendantFieldsSchema = v.object({
  agyid: AgyIdSchema,
  role: v.optional(v.string()),
  type_name: v.optional(v.string()),
  state: v.optional(v.string()),
  model: v.optional(v.string()),
  last_at: v.optional(v.string()),
  in_turn: v.boolean(),
});

/** A descendant with the subagents it started in turn.
 *
 * Design rationale: a type cannot be inferred from a schema that refers to
 * itself, so the recursive part alone is an interface the schema is
 * annotated with (as `AgentTreeNode`). */
export interface AgyDescendant extends Output<typeof AgyDescendantFieldsSchema> {
  readonly children: readonly AgyDescendant[];
}
export const AgyDescendantSchema: v.GenericSchema<AgyDescendant> = v.object({
  ...AgyDescendantFieldsSchema.entries,
  children: v.array(v.lazy(() => AgyDescendantSchema)),
});

/** One of the agy conversations a session started (DR-0066 §4's record,
 * `created_by`), as the session's status lists them: its name (`description`,
 * DR-0072 §7), what it started with, when it was last asked or answered,
 * whether its process runs, and how many requests have no result yet (the
 * words of status, §8). `agent_id` is the subagent or teammate whose run
 * started it (its first request's), absent for the session's main thread
 * (DR-0072 §16). `descendants` are the subagents agy started in it, as the
 * daemon keeps them (DR-0072 §8). */
export const AgyConversationSummarySchema = v.object({
  agyid: AgyIdSchema,
  description: v.optional(v.string()),
  agent_id: v.optional(v.string()),
  created_at: v.string(),
  last_at: v.string(),
  model: v.string(),
  effort: v.optional(v.string()),
  process: v.picklist(["running", "none"]),
  pending: v.number(),
  descendants: v.optional(v.array(AgyDescendantSchema)),
});
export type AgyConversationSummary = Output<typeof AgyConversationSummarySchema>;

/** The whole output of a tool call agy cut short in its transcript (the
 * step's content says "The tool's output was truncated … file://…/brain/
 * <agyid>/.system_generated/steps/<n>/output.txt"), named by the step `n` the
 * file is kept under. The daemon reads `steps/<n>/output.txt` of a
 * conversation session `sid` started or one of its descendants, as
 * transcript_read and transcript_subscribe of the conversation do (DR-0073
 * §10・§11). */
export const AgyStepOutputReadRequestSchema = v.object({
  op: v.literal("agy_step_output_read"),
  sid: ViewerSidSchema,
  agyid: AgyIdSchema,
  step: v.pipe(v.number(), v.integer("step は整数"), v.minValue(0, "step は 0 から")),
});
export type AgyStepOutputReadRequest = Output<typeof AgyStepOutputReadRequestSchema>;

/** The file's text as agy wrote it. */
export const AgyStepOutputReadResponseSchema = v.object({
  ok: v.literal(true),
  text: v.string(),
});
export type AgyStepOutputReadResponse = Output<typeof AgyStepOutputReadResponseSchema>;
