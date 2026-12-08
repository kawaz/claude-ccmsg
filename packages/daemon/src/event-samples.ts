// The samples of the engine's events (DR-0070) the daemon writes into a
// session's directory `<stateDir>/sessions/<sid>.event-samples/`, by the
// rules the hooks module writes them by (@ccmsg/protocol's event-samples):
// those a hooks module of an older version names to it (`event_samples`, a
// file of every kind), and those of the files it kept before
// (`<sid>.event-samples.json`), turned into the directory once after the
// daemon starts and removed. A sample already in a kind's file is not written
// twice: an older module names the samples it named before again with the
// new ones. The directory goes with the other files of the session's under
// `sessions/`, 30 days after it was last written (`pruneOldSessionFiles` of
// `ccmsg sidecar begin`).
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as v from "valibot";
import {
  CUT_EVENT_KIND,
  cutHttpFetch,
  type EventSample,
  EventSampleSchema,
  eventSampleLineText,
  eventSamplesDirName,
  eventSamplesKindFile,
  errorText,
  HttpFetchEventSchema,
  jsonText,
  keptSamples,
  kindFileWrite,
  parseWith,
} from "@ccmsg/protocol";
import { turnSlice, yieldToEventLoop } from "./event-loop.ts";
import { writeReplacing } from "./hand-edited-file.ts";
import type { KeyedSerial } from "./serial.ts";

/** `<stateDir>/sessions/<sid>.event-samples/`. */
export function eventSamplesDirOf(stateDir: string, sid: string): string {
  return path.join(stateDir, "sessions", eventSamplesDirName(sid));
}

/** The end of the name of a session's file of samples of the older form,
 * `<sid>.event-samples.json`. */
export const OLD_EVENT_SAMPLES_SUFFIX = ".event-samples.json";

/** A file of samples of the older form, its samples not read yet: each is
 * read on its own (EventSampleSchema) with the event loop handed a turn
 * between them, as a long walk does (DR-0029). */
const SamplesOutlineTextSchema = jsonText(
  v.object({ kinds: v.record(v.string(), v.array(v.unknown())) }),
);

/** Lines of samples by the kind's file they go to, each file's oldest
 * first. */
type LinesByFile = Map<string, string[]>;

/** Why a file of samples was not taken. */
export type TakeFailure =
  | { readonly kind: "unreadable"; readonly message: string }
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "not_written"; readonly message: string };

/** Write the samples of the file `from` an older hooks module wrote into
 * session `sid`'s directory, after the samples there. A file that does not
 * read, or does not read as samples, is a failure, and the session's samples
 * stay as they were. */
export async function takeEventSamples(
  stateDir: string,
  sid: string,
  from: string,
): Promise<{ ok: true } | { ok: false; failure: TakeFailure }> {
  let text: string;
  try {
    text = await fs.readFile(from, "utf8");
  } catch (e) {
    return { ok: false, failure: { kind: "unreadable", message: errorText(e) } };
  }
  const read = await readSamples(text);
  if (!read.ok) return { ok: false, failure: { kind: "invalid", message: read.message } };
  try {
    await keepLines(eventSamplesDirOf(stateDir, sid), read.lines, "after");
  } catch (e) {
    return { ok: false, failure: { kind: "not_written", message: errorText(e) } };
  }
  return { ok: true };
}

/** Turn each file of samples of the older form under `<stateDir>/sessions/`
 * into the session's directory, its samples put before those already there
 * (they are older), and remove the file. A file that does not read as
 * samples, or whose samples are not written, stays, and is logged: the next
 * start tries it again. A file whose samples were written but which was not
 * removed comes out the same the next time, as a sample already in a file is
 * not written twice. One file at a time, each in `serial` for its session
 * (as `event_samples` is), the event loop handed a turn between them; stops
 * when `stopped` says so. */
export async function moveOldEventSamples(
  stateDir: string,
  serial: KeyedSerial<string>,
  log: { info(msg: string): void; warn(msg: string): void },
  stopped: () => boolean = () => false,
): Promise<void> {
  const dir = path.join(stateDir, "sessions");
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(OLD_EVENT_SAMPLES_SUFFIX)) continue;
    if (stopped()) return;
    const sid = name.slice(0, -OLD_EVENT_SAMPLES_SUFFIX.length);
    const file = path.join(dir, name);
    await serial(sid, () => moveOldFile(stateDir, sid, file, log));
    await yieldToEventLoop();
  }
}

async function moveOldFile(
  stateDir: string,
  sid: string,
  file: string,
  log: { info(msg: string): void; warn(msg: string): void },
): Promise<void> {
  const to = eventSamplesDirOf(stateDir, sid);
  try {
    const read = await readSamples(await fs.readFile(file, "utf8"));
    if (!read.ok) {
      log.warn(`event samples: ${file} not moved: ${read.message}`);
      return;
    }
    await keepLines(to, read.lines, "before");
    await fs.rm(file);
  } catch (e) {
    log.warn(`event samples: ${file} not moved: ${errorText(e)}`);
    return;
  }
  log.info(`event samples: ${file} moved to ${to}`);
}

/** The lines of the samples of a file of the older form (each kind's
 * samples newest first), by the file of their kind, oldest first. */
async function readSamples(
  text: string,
): Promise<{ ok: true; lines: LinesByFile } | { ok: false; message: string }> {
  const outline = parseWith(SamplesOutlineTextSchema, text);
  if (!outline.ok) return { ok: false, message: outline.failure.summary };
  const slice = turnSlice();
  const byFile = new Map<string, { at: number; text: string }[]>();
  for (const [kind, items] of Object.entries(outline.value.kinds)) {
    const name = eventSamplesKindFile(kind);
    const lines = byFile.get(name) ?? [];
    byFile.set(name, lines);
    // Newest first in the file: turned around, oldest first.
    for (let at = items.length - 1; at >= 0; at--) {
      const read = parseWith(EventSampleSchema, items[at]);
      if (!read.ok)
        return { ok: false, message: `${kind}[${String(at)}]: ${read.failure.summary}` };
      lines.push({ at: Date.parse(read.value.received_at), text: lineOf(kind, read.value) });
      if (slice.spent()) await slice.pass();
    }
  }
  const out: LinesByFile = new Map();
  for (const [name, lines] of byFile) {
    // Kinds that share a file go into it by time; the sort keeps the order
    // of the lines of one time.
    out.set(
      name,
      lines.sort((a, b) => a.at - b.at).map((line) => line.text),
    );
  }
  return { ok: true, lines: out };
}

/** The line of `sample` of `kind`, cut as the hooks module cuts it. */
function lineOf(kind: string, sample: EventSample): string {
  const read = kind === CUT_EVENT_KIND ? parseWith(HttpFetchEventSchema, sample.event) : undefined;
  const cut = read?.ok === true ? cutHttpFetch(read.value) : undefined;
  return eventSampleLineText(
    kind,
    sample.claude_code_version,
    sample.received_at,
    cut?.truncated,
    JSON.stringify(cut === undefined ? sample.event : cut.event),
  );
}

/** Write `lines` into the kinds' files of the directory `dir` (made when
 * missing, readable by the user alone), each file kept by the keeping rule:
 * after the lines there (`after`), or before them (`before`, lines older than
 * the file's). A line already in the file is not written again. */
async function keepLines(
  dir: string,
  lines: LinesByFile,
  place: "after" | "before",
): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  for (const [name, texts] of lines) {
    await keepFileLines(path.join(dir, name), texts, place);
  }
}

const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");

async function keepFileLines(
  file: string,
  texts: readonly string[],
  place: "after" | "before",
): Promise<void> {
  let content = "";
  try {
    content = await fs.readFile(file, "utf8");
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e;
  }
  // A file that does not end in a newline ends in a line a write cut short,
  // which is dropped.
  const unfinished = content !== "" && !content.endsWith("\n");
  const held = content.split("\n").slice(0, -1);
  const seen = new Set(held);
  const added = texts.filter((text) => {
    if (seen.has(text)) return false;
    seen.add(text);
    return true;
  });
  if (added.length === 0 && !unfinished) return;
  if (place === "after") {
    const write = kindFileWrite(held.map(byteLength), unfinished, added.map(byteLength));
    const newest = added.slice(added.length - write.added);
    if (write.kind === "append") {
      if (newest.length > 0) await fs.appendFile(file, linesText(newest), { mode: 0o600 });
      return;
    }
    const kept = held.slice(write.skip, write.skip + write.keep);
    await writeReplacing(file, linesText([...kept, ...newest]), 0o600);
    return;
  }
  const kept = keptSamples([...added, ...held].reverse(), byteLength).reverse();
  if (!unfinished && kept.length === held.length && kept.every((t, i) => t === held[i])) return;
  await writeReplacing(file, linesText(kept), 0o600);
}

function linesText(lines: readonly string[]): string {
  return lines.map((line) => `${line}\n`).join("");
}
