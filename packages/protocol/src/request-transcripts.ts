// The wire's transcript requests (client -> daemon), as schemas (DR-0038):
// reading and following a session's transcript, and the browser's half of
// the transcript trace. request.ts joins them into one request and reads a
// line with them.
//
// Unknown fields are left out rather than refused (`v.object`): see
// request.ts for why.
import * as v from "valibot";
import { AgyIdSchema } from "./agy.ts";
import { JsonValueSchema } from "./json-value.ts";
import type { Output } from "./parse.ts";

/** DR-0073 §11: an agy conversation of `sid`'s Timeline (one `sid` started,
 * or one of its descendants, DR-0073 §1), named by its conversation id: the
 * transcript read and followed is the one agy itself keeps of the
 * conversation, paged and followed as an agent's transcript is. User role
 * only. Not with `agent_id` / `run_id` / `teammate`. */
const AgyTranscriptRefSchema = v.optional(AgyIdSchema);

/**
 * Session transcript access (DR-0009 / DR-0021): read a slice of a connected
 * session's hello-validated transcript, or a historical UUID resolved by the
 * daemon below detected config dirs. There is NO client-supplied path, so no
 * traversal surface exists. Paging is by byte offset, aligned to line
 * boundaries, so a multi-hundred-MB transcript never needs a full scan or a
 * line index: the viewer starts from the tail (`before` absent) and pages older
 * by passing the previous reply's `start`, and catches up with what was
 * appended since by passing the previous reply's `end` as `after`.
 */
export const TranscriptReadRequestSchema = v.object({
  op: v.literal("transcript_read"),
  sid: v.string(),
  /** read lines that END at or before this byte offset (exclusive); absent = file end */
  before: v.optional(v.number()),
  /** read lines that START at or after this byte offset — the `end` of a
   * previous reply (or of a live-tail push) — up to the cap, oldest first.
   * The reply's `start` is `after` when the file continues from there; any
   * other `start` means it does not (the offset is past the file's end, is
   * not at a line's start, or starts a line too long to return), and the
   * reply holds no lines. An `end` short of
   * `size` means more follows: pass it as the next `after`. Not with
   * `before`. */
  after: v.optional(v.number()),
  /** cap on returned line bytes; absent = the clamp itself, which is
   * TRANSCRIPT_READ_OLDER_MAX_BYTES with `before` and TRANSCRIPT_READ_MAX_BYTES
   * otherwise */
  max_bytes: v.optional(v.number()),
  /** DR-0025 §4: read a subagent / workflow-agent / teammate transcript
   * that lives under `<sid>`'s sibling directory instead of `<sid>`'s own
   * transcript. User role only; strictly validated by the daemon-side
   * resolver (`AGENT_ID_RE` / `RUN_ID_RE` / `TEAMMATE_NAME_RE` reject any
   * character that could form a traversal). Mutually exclusive with
   * `teammate`; `run_id` only makes sense with `agent_id`. */
  agent_id: v.optional(v.string()),
  /** DR-0025 §4: workflow run id (`wf_XXXXXXXX-XXX`) that owns the
   * `agent_id`. Absent = the agent is a direct child of `<sid>` (bare
   * `subagents/agent-*.jsonl`). Without `agent_id` the read is refused
   * (`invalid_args`, or `bad_request` outside the user role). */
  run_id: v.optional(v.string()),
  /** DR-0025 §4: teammate name whose transcript should be resolved via
   * `subagents/agent-*.meta.json` scan (the transcript-side `teammate_id` is
   * `name@team`, so it cannot be reused as a filename hash). Mutually
   * exclusive with `agent_id`. */
  teammate: v.optional(v.string()),
  agyid: AgyTranscriptRefSchema,
});
export type TranscriptReadRequest = Output<typeof TranscriptReadRequestSchema>;

/** Which of `sid`'s subagent / workflow-agent / teammate transcripts a
 * subscription follows (DR-0025 §4), named as transcript_read names it:
 * `agent_id` (with `run_id` for a workflow's agent) or `teammate`; or which of
 * the agy conversations of `sid`'s Timeline (`agyid`, DR-0073 §11). None of
 * them names the session's own transcript. User role only, and the daemon
 * resolves them with transcript_read's resolver and checks. */
export const AgentTranscriptRefEntries = {
  agent_id: v.optional(v.string()),
  run_id: v.optional(v.string()),
  teammate: v.optional(v.string()),
  agyid: AgyTranscriptRefSchema,
};
const AgentTranscriptRefSchema = v.object(AgentTranscriptRefEntries);
export type AgentTranscriptRef = Output<typeof AgentTranscriptRefSchema>;

/** Follow a connected session's transcript live (user role only): after this,
 * appended complete lines arrive as `ev:"transcript"` events on this
 * connection's subscribe stream until transcript_unsubscribe / disconnect.
 * Same no-traversal property as transcript_read — the daemon only ever tails
 * the hello-validated transcript of `sid`, or the agent transcript beside it
 * that `agent_id` / `run_id` / `teammate` name (DR-0025 §4); the events of
 * an agent's carry the three as they were asked. */
export const TranscriptSubscribeRequestSchema = v.object({
  op: v.literal("transcript_subscribe"),
  sid: v.string(),
  ...AgentTranscriptRefEntries,
});
export type TranscriptSubscribeRequest = Output<typeof TranscriptSubscribeRequestSchema>;

/** Stop following what the transcript_subscribe of the same `sid` and agent
 * fields follows. */
export const TranscriptUnsubscribeRequestSchema = v.object({
  op: v.literal("transcript_unsubscribe"),
  sid: v.string(),
  ...AgentTranscriptRefEntries,
});
export type TranscriptUnsubscribeRequest = Output<typeof TranscriptUnsubscribeRequestSchema>;

/** One row of the session's conversation as the hooks module saw it go in
 * (the engine's `session.append`), passed on unread (DR-0045 §2). */
export const TranscriptPushRowSchema = v.object({
  /** The row's uuid: the jsonl line of the same row carries it. */
  uuid: v.pipe(v.string(), v.nonEmpty("Expected the row's uuid")),
  /** How the row went in (`prompt`, `response`, `tool-result`, `attachment`,
   * `queue`, …). A `queue` row has no line in the jsonl. */
  door: v.string(),
  /** The subagent or teammate whose conversation the row is in; absent on
   * the main thread. */
  agent_id: v.optional(v.string()),
  /** What made the row, as the engine says it: its kind (`human`, `model`,
   * `engine`, `hook`, `peer`, …) and, for a hook's row, the hook's event
   * (`SessionStart`, `PreToolUse`, …). For the daemon to tell, before the
   * row's line is read, whether the row is the conversation's
   * (`pushedConversationRow`, DR-0053 §3). Absent from a module before
   * protocol 2.47, and when the engine's word does not read. */
  origin: v.optional(v.object({ kind: v.string(), event: v.optional(v.string()) })),
  /** The row as the engine handed it (`{ type, role?, name?, content }`),
   * which is not the jsonl line (DR-0045 §2). */
  message: JsonValueSchema,
});
export type TranscriptPushRow = Output<typeof TranscriptPushRowSchema>;

/** The rows that went into the caller's conversation, in the order they went
 * in (session role only, DR-0045 §2): what its hooks module saw through
 * `session.append`. The daemon reads the jsonl's continuation on them, for
 * the Timelines that follow the session (`ev:"transcript"`). */
export const TranscriptPushRequestSchema = v.object({
  op: v.literal("transcript_push"),
  rows: v.pipe(v.array(TranscriptPushRowSchema), v.nonEmpty("Expected at least one row")),
});
export type TranscriptPushRequest = Output<typeof TranscriptPushRequestSchema>;

/** One boundary the browser timed: when a transcript delivery reached the
 * socket (`ws_receive`), the store (`store_dispatch`) and the DOM
 * (`dom_commit`), on the browser's own clock. */
export const ClientTracePointSchema = v.object({
  ts: v.string(),
  comp: v.literal("webui"),
  edge: v.picklist(["in", "out"]),
  kind: v.picklist(["ws_receive", "store_dispatch", "dom_commit"]),
});
export type ClientTracePoint = Output<typeof ClientTracePointSchema>;

/** Browser-side transcript boundary timestamps returned to the daemon so one
 * trace.jsonl contains the complete file-to-DOM path. User role only. */
export const ClientTraceRequestSchema = v.object({
  op: v.literal("client_trace"),
  sid: v.string(),
  start: v.number(),
  end: v.number(),
  size: v.number(),
  sampled: v.boolean(),
  elapsed_ms: v.number(),
  points: v.array(ClientTracePointSchema),
});
export type ClientTraceRequest = Output<typeof ClientTraceRequestSchema>;
