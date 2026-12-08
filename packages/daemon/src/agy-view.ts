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
import { errorText, jsonText, parseWith } from "@ccmsg/protocol/parse";
import { type AgyScope, conversationDir } from "./agy-tree.ts";
import { transcriptReadFile, type TranscriptReadRange } from "./transcript.ts";

/** A read answered, or refused with the wire's code and why. */
export type AgyViewAnswer<T> = { ok: true; value: T } | { ok: false; code: string; msg: string };

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** The whole text of request `seq`'s response, as the daemon kept it in its
 * file when it was too long to deliver (DR-0066 §7). */
export async function readAgyResponse(
  agyDir: string,
  agyid: string,
  seq: number,
): Promise<AgyViewAnswer<string>> {
  const dir = conversationDir(agyDir, agyid);
  if (dir === null) return { ok: false, code: "bad_request", msg: `agyid ${agyid}` };
  const file = path.join(dir, `response-${String(seq)}.txt`);
  try {
    return { ok: true, value: await fs.promises.readFile(file, "utf8") };
  } catch (error) {
    if (isNotFound(error)) {
      return { ok: false, code: "not_found", msg: `agyid ${agyid} の seq ${String(seq)} の応答` };
    }
    return { ok: false, code: "internal", msg: errorText(error) };
  }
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

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.promises.readFile(file, "utf8");
  } catch {
    return null;
  }
}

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
    const text = await readText(path.join(dir, name));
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
    const text = await readText(path.join(dir, "conversation.json"));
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
export type AgyScopeOf = (sid: string, agyid: string) => Promise<AgyViewAnswer<AgyScope>>;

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
): Promise<AgyViewAnswer<AgyTranscriptTarget>> {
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

/** A slice of the transcript of conversation `agyid` (agyTranscriptFile), by
 * transcript_read's byte-offset paging (transcript.ts's transcriptReadFile,
 * DR-0009 §3): the Timeline of an agy conversation reads its tail and pages
 * older as a Claude Code Timeline does (DR-0073 §11). A transcript agy has not
 * written yet reads as empty, as one that grows from nothing (its
 * subscription follows it from 0). */
export async function readAgyTranscript(
  scopeOf: AgyScopeOf,
  sid: string,
  agyid: string,
  range: TranscriptReadRange,
): Promise<AgyViewAnswer<Omit<TranscriptReadResponse, "ok">>> {
  const target = await agyTranscriptFile(scopeOf, sid, agyid);
  if (!target.ok) return target;
  const read = transcriptReadFile(target.value.file, sid, range);
  if (read.ok) return { ok: true, value: read.data };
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
): Promise<AgyViewAnswer<string>> {
  const scope = await scopeOf(sid, agyid);
  if (!scope.ok) return scope;
  const file = path.join(scope.value.dir, ".system_generated", "steps", String(step), "output.txt");
  try {
    return { ok: true, value: await fs.promises.readFile(file, "utf8") };
  } catch (error) {
    if (isNotFound(error)) {
      return {
        ok: false,
        code: "not_found",
        msg: `agyid ${agyid} の step ${String(step)} の出力が無い`,
      };
    }
    return { ok: false, code: "internal", msg: errorText(error) };
  }
}
