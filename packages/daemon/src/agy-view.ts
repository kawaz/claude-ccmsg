// What the webui reads of the agy conversations the daemon keeps (DR-0066 §4)
// to show them in the Timeline. Read straight from `<stateDir>/agy/`, apart
// from AgyConversations (agy.ts), which runs the conversations: these reads
// only look, and answer the same whether agy is configured or not.
//
// A conversation is named by its agyid and a request by its seq, never by a
// path, so nothing outside the agy directory is read: an agyid is a name of
// one directory right under it (`.` and `..` are no such name).
import * as fs from "node:fs";
import * as path from "node:path";
import * as v from "valibot";
import type { AgyConversationSummary, TranscriptReadResponse } from "@ccmsg/protocol";
import { JsonValueSchema } from "@ccmsg/protocol/json-value";
import { jsonText, parseWith } from "@ccmsg/protocol/parse";
import type { AgyAnswer } from "./agy.ts";
import { readTextFile, readTextOrNull } from "./agy-files.ts";
import { type AgyScope, conversationDir } from "./agy-tree.ts";
import { transcriptReadFile, type TranscriptReadRange } from "./transcript.ts";

/** The whole text of `file`, or not_found (naming `what`) when it does not
 * exist. */
async function readWhole(file: string, what: string): Promise<AgyAnswer<string>> {
  const read = await readTextFile(file);
  if (read.ok) return read;
  return read.missing
    ? { ok: false, code: "not_found", msg: what }
    : { ok: false, code: "internal", msg: read.error };
}

/** The whole text of request `seq`'s response, as the daemon kept it in its
 * file when it was too long to deliver (DR-0066 §7). */
export async function readAgyResponse(
  agyDir: string,
  agyid: string,
  seq: number,
): Promise<AgyAnswer<string>> {
  const dir = conversationDir(agyDir, agyid);
  if (dir === null) return { ok: false, code: "bad_request", msg: `agyid ${agyid}` };
  return readWhole(
    path.join(dir, `response-${String(seq)}.txt`),
    `agyid ${agyid} の seq ${String(seq)} の応答`,
  );
}

/** A conversation's record (agy.ts's), read for the fields the session's
 * status lists. */
const ConversationRecordTextSchema = jsonText(
  v.object({
    agyid: v.string(),
    created_at: v.string(),
    created_by: v.string(),
    description: v.optional(v.string()),
    model: v.string(),
    effort: v.optional(v.string()),
    last_at: v.string(),
    process: v.optional(JsonValueSchema),
  }),
);

/** A request's record, read for whether it has an end yet (written whole and
 * with neither a result nor another end is a request agy is answering) and
 * for the subagent or teammate it goes to. */
const RequestRecordTextSchema = jsonText(
  v.object({
    seq: v.optional(v.number()),
    to: v.optional(v.object({ agent_id: v.optional(v.string()) })),
    written: v.string(),
    result: v.optional(JsonValueSchema),
    end: v.optional(JsonValueSchema),
  }),
);

/** How many of a conversation's requests have no end yet, and the agent its
 * first request goes to (the one whose run started it, DR-0072 §16). */
async function readRequests(dir: string): Promise<{ pending: number; agentId?: string }> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return { pending: 0 };
  }
  let pending = 0;
  let first: { seq: number; agentId?: string } | undefined;
  for (const name of names) {
    const seq = /^request-(\d+)\.json$/.exec(name)?.[1];
    if (seq === undefined) continue;
    const text = await readTextOrNull(path.join(dir, name));
    const read = text === null ? null : parseWith(RequestRecordTextSchema, text);
    if (!read?.ok) continue;
    const r = read.value;
    if (r.written === "yes" && r.result === undefined && r.end === undefined) pending++;
    const n = r.seq ?? Number(seq);
    if (first === undefined || n < first.seq) {
      const agentId = r.to?.agent_id;
      first = { seq: n, ...(agentId !== undefined ? { agentId } : {}) };
    }
  }
  return { pending, ...(first?.agentId !== undefined ? { agentId: first.agentId } : {}) };
}

/** The agy conversations session `sid` started, newest first. A conversation
 * whose record does not read is left out, as one being written or removed. */
export async function listAgyConversations(
  agyDir: string,
  sid: string,
): Promise<AgyConversationSummary[]> {
  let names: string[];
  try {
    names = await fs.promises.readdir(agyDir);
  } catch {
    return [];
  }
  const found: AgyConversationSummary[] = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const dir = path.join(agyDir, name);
    const text = await readTextOrNull(path.join(dir, "conversation.json"));
    const read = text === null ? null : parseWith(ConversationRecordTextSchema, text);
    if (!read?.ok || read.value.created_by !== sid || read.value.agyid !== name) continue;
    const record = read.value;
    const requests = await readRequests(dir);
    found.push({
      agyid: record.agyid,
      ...(record.description !== undefined ? { description: record.description } : {}),
      ...(requests.agentId !== undefined ? { agent_id: requests.agentId } : {}),
      created_at: record.created_at,
      last_at: record.last_at,
      model: record.model,
      ...(record.effort !== undefined ? { effort: record.effort } : {}),
      process: record.process !== undefined ? "running" : "none",
      pending: requests.pending,
    });
  }
  return found.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

/** The scope of the Timeline of session `sid`: conversation `agyid` when it
 * is one `sid` started or one of its descendants (agy-tree.ts's
 * AgyTrees.scope, DR-0073 §1). */
export type AgyScopeOf = (sid: string, agyid: string) => Promise<AgyAnswer<AgyScope>>;

/** The transcript file of a conversation, the conversation's directory and
 * agy's brain root, and whether the conversation is a descendant (its
 * transcript grows with no output the daemon reads,
 * agy-transcript-follow.ts). */
export interface AgyTranscriptTarget extends AgyScope {
  file: string;
}

/** The transcript agy itself keeps of conversation `agyid`, one step a line
 * (`.system_generated/logs/transcript_full.jsonl`, the whole text of every
 * step), in its brain directory: for a conversation session `sid` started or
 * one of its descendants only (`scopeOf`). Read by readAgyTranscript and
 * followed by agy-transcript-follow.ts. */
export async function agyTranscriptFile(
  scopeOf: AgyScopeOf,
  sid: string,
  agyid: string,
): Promise<AgyAnswer<AgyTranscriptTarget>> {
  const scope = await scopeOf(sid, agyid);
  if (!scope.ok) return scope;
  return {
    ok: true,
    value: {
      file: path.join(scope.value.dir, ".system_generated", "logs", "transcript_full.jsonl"),
      ...scope.value,
    },
  };
}

/** A step of agy's transcript, read for its type. */
const StepTypeTextSchema = jsonText(v.looseObject({ type: v.optional(v.string()) }));

/** Whether a line of agy's transcript is a tool's result (`GENERIC`): the
 * Timeline draws it in the card of the call before it. */
function isToolResult(line: string): boolean {
  const read = parseWith(StepTypeTextSchema, line);
  return read.ok && read.value.type === "GENERIC";
}

type TranscriptPage = Omit<TranscriptReadResponse, "ok">;

/** `page` extended back over the lines before it while it starts with a
 * tool's result, to the line before the results (the call they answer), or
 * the transcript's start (DR-0073 §11). The Timeline draws a result in its
 * call's card once the call is read; a page that started with a result would
 * draw it on its own, and reading the page before would then take that item
 * away. */
function withCallsOfResults(file: string, sid: string, page: TranscriptPage): TranscriptPage {
  let extended = page;
  for (;;) {
    const first = extended.lines[0];
    if (extended.start === 0 || first === undefined || !isToolResult(first)) return extended;
    const older = transcriptReadFile(file, sid, { before: extended.start });
    if (!older.ok || older.data.lines.length === 0) return extended;
    const lines = older.data.lines;
    let from = lines.length - 1;
    while (from > 0 && isToolResult(lines[from] ?? "")) from--;
    const skipped = lines.slice(0, from).reduce((n, line) => n + Buffer.byteLength(line) + 1, 0);
    extended = {
      ...extended,
      lines: [...lines.slice(from), ...extended.lines],
      start: older.data.start + skipped,
    };
  }
}

/** A slice of the transcript of conversation `agyid` (agyTranscriptFile), by
 * transcript_read's byte-offset paging (transcript.ts's transcriptReadFile,
 * DR-0009 §3): the Timeline of an agy conversation reads its tail and pages
 * older as a Claude Code Timeline does (DR-0073 §11). The tail and an older
 * page that start with a tool's result are extended back to its call
 * (withCallsOfResults). A transcript agy has not written yet reads as empty,
 * as one that grows from nothing (its subscription follows it from 0). */
export async function readAgyTranscript(
  scopeOf: AgyScopeOf,
  sid: string,
  agyid: string,
  range: TranscriptReadRange,
): Promise<AgyAnswer<Omit<TranscriptReadResponse, "ok">>> {
  const target = await agyTranscriptFile(scopeOf, sid, agyid);
  if (!target.ok) return target;
  const read = transcriptReadFile(target.value.file, sid, range);
  if (read.ok) {
    return {
      ok: true,
      value:
        range.after === undefined
          ? withCallsOfResults(target.value.file, sid, read.data)
          : read.data,
    };
  }
  if (read.code === "not_found" && !fs.existsSync(target.value.file)) {
    return { ok: true, value: { sid, lines: [], start: 0, end: 0, size: 0 } };
  }
  return { ok: false, code: read.code, msg: read.msg };
}

/** The whole output of the tool call agy cut short in step `step` of
 * conversation `agyid` (`.system_generated/steps/<step>/output.txt`), for a
 * conversation session `sid` started or one of its descendants (`scopeOf`,
 * DR-0073 §10). */
export async function readAgyStepOutput(
  scopeOf: AgyScopeOf,
  sid: string,
  agyid: string,
  step: number,
): Promise<AgyAnswer<string>> {
  const scope = await scopeOf(sid, agyid);
  if (!scope.ok) return scope;
  return readWhole(
    path.join(scope.value.dir, ".system_generated", "steps", String(step), "output.txt"),
    `agyid ${agyid} の step ${String(step)} の出力が無い`,
  );
}
