// The launch the tool `session`'s `resume` stands for (DR-0078 統括の判断 A, B,
// F): a session that is not running, opened again by its id where it ran,
// under the name it had. The call names only the session; where it ran and
// its name are read from its transcript, as the webui's Session Search reads
// them for its "resume" (DR-0018 §3.9).
import * as fs from "node:fs";
import {
  CustomTitleRowSchema,
  ErrorCode,
  jsonText,
  LaunchInputSchema,
  parseWith,
  type LaunchInput,
} from "@ccmsg/protocol";
import type { VerifiedProcess } from "./session-kill.ts";
import { scanTranscriptCwd } from "./virtual-sessions.ts";

const SCAN_CHUNK_BYTES = 1024 * 1024;
/** A line holding this may be a title row; the others are not parsed. */
const TITLE_ROW_MARK = '"custom-title"';
const TitleLineSchema = jsonText(CustomTitleRowSchema);

/** The title the session last had: the `customTitle` of the transcript's last
 * `custom-title` row that names one (`/rename`, `--name`), or undefined. The
 * whole file is read, a line parsed only when it holds the row's type.
 *
 * Design rationale: the last row rather than the first, which Session Search
 * takes (its scan stops at the head): a resume is to come back under the name
 * the session had when it stopped, and a resume is rare enough to read the
 * file to its end for it. */
export async function scanTranscriptTitle(file: string): Promise<string | undefined> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(file, "r");
  } catch {
    return undefined;
  }
  let title: string | undefined;
  const inspect = (line: string): void => {
    if (!line.includes(TITLE_ROW_MARK)) return;
    const row = parseWith(TitleLineSchema, line);
    if (row.ok && row.value.customTitle !== "") title = row.value.customTitle;
  };
  try {
    let carry = "";
    const decoder = new TextDecoder();
    for (;;) {
      const chunk = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
      const { bytesRead } = await handle.read(chunk, 0, SCAN_CHUNK_BYTES, null);
      if (bytesRead === 0) break;
      const lines = (carry + decoder.decode(chunk.subarray(0, bytesRead), { stream: true })).split(
        "\n",
      );
      carry = lines.pop() ?? "";
      for (const line of lines) inspect(line);
    }
    inspect(carry + decoder.decode());
    return title;
  } finally {
    await handle.close();
  }
}

export interface SessionResumeDeps {
  /** The session's process, as session_kill finds it (fresh, pid-verified). */
  process(): Promise<VerifiedProcess>;
  /** The session's transcript, or undefined when none is found. */
  transcript(): Promise<string | undefined>;
}

export type SessionResumeLaunch =
  | { ok: true; launch: LaunchInput }
  | { ok: false; code: ErrorCode; msg: string };

/** The launch that opens the stopped session `sid` again with `prompt`: its
 * cwd the transcript's first (where claude keeps the session, and where
 * `--resume` finds it), its name the transcript's last title, when it has one.
 * Refused while the session runs: two processes would write one transcript,
 * and a running session is opened again by `restart`. The model and effort
 * are left for the daemon to fill as for any resume (DR-0018 §3.2). */
export async function sessionResumeLaunch(
  sid: string,
  prompt: string,
  deps: SessionResumeDeps,
): Promise<SessionResumeLaunch> {
  const running = await deps.process();
  if (running.found) {
    return {
      ok: false,
      code: ErrorCode.invalid_args,
      msg: `セッション ${sid} は動いている (pid ${String(running.record.pid)})。動いているセッションを開き直すのは restart`,
    };
  }
  const file = await deps.transcript();
  if (file === undefined) {
    return { ok: false, code: ErrorCode.session_not_found, msg: `session not found: ${sid}` };
  }
  const cwd = await scanTranscriptCwd(file);
  if (cwd === undefined) {
    return {
      ok: false,
      code: ErrorCode.not_found,
      msg: `the transcript of session ${sid} records no cwd to resume it in`,
    };
  }
  const name = await scanTranscriptTitle(file);
  const read = parseWith(LaunchInputSchema, {
    cwd,
    resume: sid,
    ...(name !== undefined ? { name } : {}),
    prompt,
  });
  if (!read.ok) return { ok: false, code: ErrorCode.invalid_args, msg: read.failure.summary };
  return { ok: true, launch: read.value };
}
