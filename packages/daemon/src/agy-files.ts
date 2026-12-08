// The file reads the daemon's agy views share (agy-view.ts, agy-tree.ts,
// agy-transcript-follow.ts): each answers what it read, or that the file does
// not exist, apart from the other failures, which the caller says as its own.
import * as fs from "node:fs";
import { errorText } from "@ccmsg/protocol/parse";

/** What a file read came to: the value, the file not existing, or another
 * failure in words. */
export type FileRead<T> =
  | { ok: true; value: T }
  | { ok: false; missing: true }
  | { ok: false; missing: false; error: string };

async function attempt<T>(read: () => Promise<T>): Promise<FileRead<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { ok: false, missing: true };
    }
    return { ok: false, missing: false, error: errorText(error) };
  }
}

/** The text of `file` (a symbolic link read through, DR-0008). */
export function readTextFile(file: string): Promise<FileRead<string>> {
  return attempt(() => fs.promises.readFile(file, "utf8"));
}

/** The text of `file`, or null when it cannot be read for any reason (being
 * written, removed): what is read is judged by its schema after. */
export async function readTextOrNull(file: string): Promise<string | null> {
  const read = await readTextFile(file);
  return read.ok ? read.value : null;
}

/** The stat of `file` (a symbolic link read through). */
export function statFile(file: string): Promise<FileRead<fs.Stats>> {
  return attempt(() => fs.promises.stat(file));
}

/** `file` opened for reading. The caller closes it. */
export function openFile(file: string): Promise<FileRead<fs.promises.FileHandle>> {
  return attempt(() => fs.promises.open(file, "r"));
}
