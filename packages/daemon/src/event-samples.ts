// The samples of the engine's events a session's hooks module wrote
// (DR-0070), kept per session in `<stateDir>/sessions/<sid>.event-samples.json`:
// for each kind, the latest few, by the rule the module keeps them by
// (`keptSamples`). Each file the module names (`event_samples`) is folded
// into the session's: a sample already there is not kept twice. The file
// goes with the other files of the session's under `sessions/`, 30 days
// after it was last written (`pruneOldSessionFiles` of `ccmsg sidecar begin`).
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as v from "valibot";
import {
  type EventSample,
  EventSampleSchema,
  eventSampleText,
  eventSamplesFileText,
  errorText,
  jsonText,
  keptSamples,
  parseWith,
} from "@ccmsg/protocol";
import { turnSlice } from "./event-loop.ts";
import { writeReplacing } from "./hand-edited-file.ts";

/** `<stateDir>/sessions/<sid>.event-samples.json`. */
export function eventSamplesFileOf(stateDir: string, sid: string): string {
  return path.join(stateDir, "sessions", `${sid}.event-samples.json`);
}

/** A file of samples, its samples not read yet: each is read on its own
 * (EventSampleSchema) with the event loop handed a turn between them, as a
 * long walk does (DR-0029). */
const SamplesOutlineTextSchema = jsonText(
  v.object({ kinds: v.record(v.string(), v.array(v.unknown())) }),
);

/** One sample, read, with its text as the file holds it. */
interface ReadSample {
  readonly sample: EventSample;
  readonly text: string;
}

/** Why a file of samples was not taken. */
export type TakeFailure =
  | { readonly kind: "unreadable"; readonly message: string }
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "not_written"; readonly message: string };

/** Fold the samples of the file `from` into session `sid`'s. A file that does
 * not read, or does not read as samples, is a failure, and the session's
 * samples stay as they were. The session's own file is read again each
 * time; one that does not read as samples is logged and replaced. */
export async function takeEventSamples(
  stateDir: string,
  sid: string,
  from: string,
  log: { warn(msg: string): void },
): Promise<{ ok: true } | { ok: false; failure: TakeFailure }> {
  let incomingText: string;
  try {
    incomingText = await fs.readFile(from, "utf8");
  } catch (e) {
    return { ok: false, failure: { kind: "unreadable", message: errorText(e) } };
  }
  const incoming = await readSamples(incomingText);
  if (!incoming.ok) return { ok: false, failure: { kind: "invalid", message: incoming.message } };
  const file = eventSamplesFileOf(stateDir, sid);
  let held = new Map<string, ReadSample[]>();
  try {
    const read = await readSamples(await fs.readFile(file, "utf8"));
    if (read.ok) held = read.kinds;
    else log.warn(`event samples: ${file} does not read, replaced: ${read.message}`);
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) {
      log.warn(`event samples: ${file} does not read, replaced: ${errorText(e)}`);
    }
  }
  const merged = mergeSamples(held, incoming.kinds);
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await writeReplacing(file, merged, 0o600);
  } catch (e) {
    return { ok: false, failure: { kind: "not_written", message: errorText(e) } };
  }
  return { ok: true };
}

/** The samples of a file's text, each kind's in the file's order. */
async function readSamples(
  text: string,
): Promise<{ ok: true; kinds: Map<string, ReadSample[]> } | { ok: false; message: string }> {
  const outline = parseWith(SamplesOutlineTextSchema, text);
  if (!outline.ok) return { ok: false, message: outline.failure.summary };
  const slice = turnSlice();
  const kinds = new Map<string, ReadSample[]>();
  for (const [kind, items] of Object.entries(outline.value.kinds)) {
    const samples: ReadSample[] = [];
    for (const [at, item] of items.entries()) {
      const read = parseWith(EventSampleSchema, item);
      if (!read.ok)
        return { ok: false, message: `${kind}[${String(at)}]: ${read.failure.summary}` };
      const sample = read.value;
      samples.push({
        sample,
        text: eventSampleText(
          sample.claude_code_version,
          sample.received_at,
          JSON.stringify(sample.event),
        ),
      });
      if (slice.spent()) await slice.pass();
    }
    kinds.set(kind, samples);
  }
  return { ok: true, kinds };
}

/** The file's text of `held` and `incoming` together: each kind's samples
 * newest first, a sample in both once, cut by the rule the module keeps them
 * by. The kinds in name order. */
function mergeSamples(
  held: ReadonlyMap<string, readonly ReadSample[]>,
  incoming: ReadonlyMap<string, readonly ReadSample[]>,
): string {
  const kinds = [...new Set([...held.keys(), ...incoming.keys()])].sort();
  return eventSamplesFileText(
    kinds.map((kind) => {
      const seen = new Set<string>();
      const all = [...(incoming.get(kind) ?? []), ...(held.get(kind) ?? [])].filter((s) => {
        if (seen.has(s.text)) return false;
        seen.add(s.text);
        return true;
      });
      // Newest first; samples of one time keep the order above (the file's
      // newer ones first).
      all.sort((a, b) => Date.parse(b.sample.received_at) - Date.parse(a.sample.received_at));
      const kept = keptSamples(all, (s) => Buffer.byteLength(s.text, "utf8"));
      return [kind, kept.map((s) => s.text)] as const;
    }),
  );
}
