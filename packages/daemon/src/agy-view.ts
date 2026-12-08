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
import { transcriptReadFile, type TranscriptReadRange } from "./transcript.ts";

/** A read answered, or refused with the wire's code and why. */
export type AgyViewAnswer<T> = { ok: true; value: T } | { ok: false; code: string; msg: string };

/** The directory of conversation `agyid` under `agyDir`, or null when the id
 * does not name one directory right under it. */
function conversationDir(agyDir: string, agyid: string): string | null {
  const dir = path.join(agyDir, agyid);
  return path.dirname(dir) === path.resolve(agyDir) ? dir : null;
}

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
    model: v.string(),
    effort: v.optional(v.string()),
    last_at: v.string(),
    process: v.optional(JsonValueSchema),
  }),
);

/** A request's record, read for whether it has an end yet: written whole and
 * with neither a result nor another end is a request agy is answering. */
const RequestRecordTextSchema = jsonText(
  v.object({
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

/** How many of a conversation's requests have no end yet. */
async function pendingRequests(dir: string): Promise<number> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return 0;
  }
  let pending = 0;
  for (const name of names) {
    if (!/^request-\d+\.json$/.test(name)) continue;
    const text = await readText(path.join(dir, name));
    const read = text === null ? null : parseWith(RequestRecordTextSchema, text);
    if (!read?.ok) continue;
    const r = read.value;
    if (r.written === "yes" && r.result === undefined && r.end === undefined) pending++;
  }
  return pending;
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
    found.push({
      agyid: record.agyid,
      created_at: record.created_at,
      last_at: record.last_at,
      model: record.model,
      ...(record.effort !== undefined ? { effort: record.effort } : {}),
      process: record.process !== undefined ? "running" : "none",
      pending: await pendingRequests(dir),
    });
  }
  return found.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

/** Where agy keeps its own conversations under the HOME it runs with. */
const AGY_BRAIN_DIR = [".gemini", "antigravity-cli", "brain"] as const;

/** agy's record of a subagent a conversation started (`brain/<parent>/
 * .system_generated/subagents/<child>.json`, DR-0072 §8), read for the id of
 * the child it names. */
const SubagentRecordTextSchema = jsonText(v.looseObject({ conversationId: v.string() }));

/** The conversations session `sid` started, by the daemon's records. */
async function conversationsStartedBy(agyDir: string, sid: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.promises.readdir(agyDir);
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const text = await readText(path.join(agyDir, name, "conversation.json"));
    const read = text === null ? null : parseWith(ConversationRecordTextSchema, text);
    if (read?.ok && read.value.created_by === sid && read.value.agyid === name) found.push(name);
  }
  return found;
}

/** Whether the daemon has a record of conversation `id` that session `sid` did
 * not start (or one that does not read): such a conversation is another
 * session's, never a descendant of `sid`'s. */
async function startedByAnother(agyDir: string, id: string, sid: string): Promise<boolean> {
  if (conversationDir(agyDir, id) === null) return false;
  const text = await readText(path.join(agyDir, id, "conversation.json"));
  if (text === null) return false;
  const read = parseWith(ConversationRecordTextSchema, text);
  return !read.ok || read.value.created_by !== sid;
}

/** The subagents conversation `id` started, by agy's records of them under
 * `brainRoot`: each a file in `subagents/` named by the id of the child it
 * names, the id naming one directory right under `brainRoot`. A record that
 * is a symbolic link is read through, as every read of the brain is
 * (DR-0008: the path is judged as named). A child the daemon has a record of
 * as another session's is left out. */
async function subagentsOf(
  brainRoot: string,
  id: string,
  agyDir: string,
  sid: string,
): Promise<string[]> {
  const dir = path.join(brainRoot, id, ".system_generated", "subagents");
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (!(entry.isFile() || entry.isSymbolicLink()) || !entry.name.endsWith(".json")) continue;
    const child = entry.name.slice(0, -".json".length);
    if (child === "" || conversationDir(brainRoot, child) === null) continue;
    const text = await readText(path.join(dir, entry.name));
    const read = text === null ? null : parseWith(SubagentRecordTextSchema, text);
    if (!read?.ok || read.value.conversationId !== child) continue;
    if (await startedByAnother(agyDir, child, sid)) continue;
    found.push(child);
  }
  return found;
}

/** A conversation's directory in agy's brain, agy's brain root, and whether
 * the conversation is a descendant of a conversation the daemon started
 * rather than one of those. */
interface BrainDir {
  dir: string;
  brainRoot: string;
  descendant: boolean;
}

/** The directory agy keeps conversation `agyid` in under `agyHome`, the HOME
 * agy runs with, for the Timeline of session `sid`: only for a conversation
 * `sid` started (the daemon's record under `agyDir` says so) or one of its
 * descendants, found by following agy's records of the subagents each
 * conversation started from the ones `sid` started (DR-0073 §1). The paths
 * are judged as named: a symbolic link on the way is read through (DR-0008). */
async function brainDirOf(
  agyDir: string,
  agyHome: string | undefined,
  sid: string,
  agyid: string,
): Promise<AgyViewAnswer<BrainDir>> {
  if (conversationDir(agyDir, agyid) === null) {
    return { ok: false, code: "bad_request", msg: `agyid ${agyid}` };
  }
  if (agyHome === undefined) {
    return { ok: false, code: "not_found", msg: "agy に渡す HOME が無い" };
  }
  const brainRoot = path.join(agyHome, ...AGY_BRAIN_DIR);
  const brain = conversationDir(brainRoot, agyid);
  if (brain === null) return { ok: false, code: "bad_request", msg: `agyid ${agyid}` };
  const seen = new Set<string>();
  let level = await conversationsStartedBy(agyDir, sid);
  for (let depth = 0; level.length > 0; depth++) {
    const next: string[] = [];
    for (const id of level) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (id === agyid) {
        return { ok: true, value: { dir: brain, brainRoot, descendant: depth > 0 } };
      }
      next.push(...(await subagentsOf(brainRoot, id, agyDir, sid)));
    }
    level = next;
  }
  return {
    ok: false,
    code: "not_found",
    msg: `agyid ${agyid} はセッション ${sid} が開始した会話でもその子孫でもない`,
  };
}

/** The transcript file of a conversation, the conversation's directory and
 * agy's brain root, and whether the conversation is a descendant (its
 * transcript grows with no output the daemon reads,
 * agy-transcript-follow.ts). */
export interface AgyTranscriptTarget {
  file: string;
  dir: string;
  brainRoot: string;
  descendant: boolean;
}

/** The transcript agy itself keeps of conversation `agyid`, one step a line
 * (`.system_generated/logs/transcript_full.jsonl`, the whole text of every
 * step), in the brain directory under `agyHome`, the HOME agy runs with: for
 * a conversation session `sid` started or one of its descendants only
 * (brainDirOf). Read by readAgyTranscript and followed by
 * agy-transcript-follow.ts. */
export async function agyTranscriptFile(
  agyDir: string,
  agyHome: string | undefined,
  sid: string,
  agyid: string,
): Promise<AgyViewAnswer<AgyTranscriptTarget>> {
  const brain = await brainDirOf(agyDir, agyHome, sid, agyid);
  if (!brain.ok) return brain;
  return {
    ok: true,
    value: {
      file: path.join(brain.value.dir, ".system_generated", "logs", "transcript_full.jsonl"),
      ...brain.value,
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
  agyDir: string,
  agyHome: string | undefined,
  sid: string,
  agyid: string,
  range: TranscriptReadRange,
): Promise<AgyViewAnswer<Omit<TranscriptReadResponse, "ok">>> {
  const target = await agyTranscriptFile(agyDir, agyHome, sid, agyid);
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
 * conversation session `sid` started or one of its descendants (brainDirOf,
 * DR-0073 §10). `checkedDir` is the conversation's directory a subscription of
 * the same connection already checked (AgyTranscriptFollows.checkedDir): the
 * scope is not checked again. A file whose real path leaves the
 * conversation's `steps/` (a link agy's tools could make) is not read. */
export async function readAgyStepOutput(
  agyDir: string,
  agyHome: string | undefined,
  sid: string,
  agyid: string,
  step: number,
  checkedDir?: string,
): Promise<AgyViewAnswer<string>> {
  let dir = checkedDir;
  if (dir === undefined) {
    const brain = await brainDirOf(agyDir, agyHome, sid, agyid);
    if (!brain.ok) return brain;
    dir = brain.value.dir;
  }
  const file = path.join(dir, ".system_generated", "steps", String(step), "output.txt");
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
