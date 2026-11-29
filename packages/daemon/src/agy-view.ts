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
import type { AgyConversationSummary } from "@ccmsg/protocol";
import { JsonValueSchema } from "@ccmsg/protocol/json-value";
import { errorText, jsonText, parseWith } from "@ccmsg/protocol/parse";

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

/** The directory agy keeps conversation `agyid` in under `agyHome`, the HOME
 * agy runs with: for a conversation the daemon has a record of under
 * `agyDir` only. */
async function brainDirOf(
  agyDir: string,
  agyHome: string | undefined,
  agyid: string,
): Promise<AgyViewAnswer<string>> {
  const dir = conversationDir(agyDir, agyid);
  if (dir === null) return { ok: false, code: "bad_request", msg: `agyid ${agyid}` };
  if ((await readText(path.join(dir, "conversation.json"))) === null) {
    return { ok: false, code: "not_found", msg: `agyid ${agyid} はこの daemon の会話ではない` };
  }
  if (agyHome === undefined) {
    return { ok: false, code: "not_found", msg: "agy に渡す HOME が無い" };
  }
  const brain = conversationDir(path.join(agyHome, ...AGY_BRAIN_DIR), agyid);
  if (brain === null) return { ok: false, code: "bad_request", msg: `agyid ${agyid}` };
  return { ok: true, value: brain };
}

/** The transcript agy itself keeps of conversation `agyid`, one step a line
 * (`.system_generated/logs/transcript_full.jsonl`, the whole text of every
 * step), read from the brain directory under `agyHome`, the HOME agy runs
 * with. Only a conversation the daemon has a record of under `agyDir` is
 * read. */
export async function readAgyTranscript(
  agyDir: string,
  agyHome: string | undefined,
  agyid: string,
): Promise<AgyViewAnswer<string[]>> {
  const brain = await brainDirOf(agyDir, agyHome, agyid);
  if (!brain.ok) return brain;
  const file = path.join(brain.value, ".system_generated", "logs", "transcript_full.jsonl");
  try {
    const text = await fs.promises.readFile(file, "utf8");
    return { ok: true, value: text.split("\n").filter((line) => line !== "") };
  } catch (error) {
    if (isNotFound(error)) {
      return { ok: false, code: "not_found", msg: `agyid ${agyid} の agy の transcript が無い` };
    }
    return { ok: false, code: "internal", msg: errorText(error) };
  }
}

/** The whole output of the tool call agy cut short in step `step` of
 * conversation `agyid` (`.system_generated/steps/<step>/output.txt`), for a
 * conversation the daemon has a record of. A file whose real path leaves the
 * conversation's `steps/` (a link agy's tools could make) is not read. */
export async function readAgyStepOutput(
  agyDir: string,
  agyHome: string | undefined,
  agyid: string,
  step: number,
): Promise<AgyViewAnswer<string>> {
  const brain = await brainDirOf(agyDir, agyHome, agyid);
  if (!brain.ok) return brain;
  const steps = path.join(brain.value, ".system_generated", "steps");
  const file = path.join(steps, String(step), "output.txt");
  try {
    const [realSteps, realFile] = await Promise.all([
      fs.promises.realpath(steps),
      fs.promises.realpath(file),
    ]);
    if (!realFile.startsWith(realSteps + path.sep)) {
      return { ok: false, code: "bad_request", msg: `agyid ${agyid} の step ${String(step)}` };
    }
    return { ok: true, value: await fs.promises.readFile(realFile, "utf8") };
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
