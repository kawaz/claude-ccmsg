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
import { errorText } from "@ccmsg/protocol/parse";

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
