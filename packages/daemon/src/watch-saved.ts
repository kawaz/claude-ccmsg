// What the tool `watch`'s registry keeps on disk (DR-0077 §17, §18):
// `<state dir>/watch/registrations.json`, the `"session"` registrations and
// the stops not yet heard by the process that ran the registration, so both
// outlive the daemon's restarts. The registry says what is kept
// (WatchSaved, watch-registry.ts); this reads and writes the file.
//
// The file is written whole, to a temporary file beside it and renamed over
// it, as owner.json is (watch-files.ts). It is read once, when the daemon
// starts: an entry that does not read is left out (said in the log), the
// others are kept.
import * as fs from "node:fs";
import * as path from "node:path";
import * as v from "valibot";
import {
  errorText,
  JsonObjectSchema,
  jsonText,
  parseWith,
  WatchIdSchema,
  WatchRecordSchema,
} from "@ccmsg/protocol";
import type { WatchSaved } from "./watch-registry.ts";

const PidSchema = v.pipe(v.number(), v.integer(), v.minValue(1));

/** The file: its two lists, each entry read on its own (below). */
const SavedFileTextSchema = jsonText(
  v.object({
    watches: v.array(JsonObjectSchema),
    stopped: v.array(JsonObjectSchema),
  }),
);

/** A registration, and the run that runs it (none while it waits for a run
 * of its session). */
const SavedWatchSchema = v.object({
  record: WatchRecordSchema,
  runner: v.optional(
    v.object({
      pid: PidSchema,
      started_at: v.number(),
      sid: v.pipe(v.string(), v.nonEmpty()),
      run_id: v.pipe(v.string(), v.nonEmpty()),
    }),
  ),
});

/** A stop, and the process that ran the registration stopped. */
const SavedStopSchema = v.object({
  id: WatchIdSchema,
  pid: PidSchema,
  started_at: v.number(),
  reason: v.picklist(["abort", "user_abort"]),
});

export const WATCH_SAVED_FILE = "registrations.json";

export interface WatchSavedLog {
  warn(msg: string): void;
}

/** What `file` keeps; nothing when it is not there or does not read. */
export function readWatchSaved(file: string, log: WatchSavedLog): WatchSaved {
  const none: WatchSaved = { watches: [], stopped: [] };
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) {
      log.warn(`watch: ${file} is not read: ${errorText(e)}`);
    }
    return none;
  }
  const read = parseWith(SavedFileTextSchema, text);
  if (!read.ok) {
    log.warn(`watch: ${file} does not read: ${read.failure.summary}`);
    return none;
  }
  const watches: WatchSaved["watches"][number][] = [];
  for (const entry of read.value.watches) {
    const one = parseWith(SavedWatchSchema, entry);
    if (!one.ok) {
      log.warn(`watch: a registration of ${file} is left out: ${one.failure.summary}`);
      continue;
    }
    const { record, runner } = one.value;
    watches.push(
      runner === undefined
        ? { record }
        : {
            record,
            runner: {
              owner: { pid: runner.pid, startedAt: runner.started_at },
              sid: runner.sid,
              runId: runner.run_id,
            },
          },
    );
  }
  const stopped: WatchSaved["stopped"][number][] = [];
  for (const entry of read.value.stopped) {
    const one = parseWith(SavedStopSchema, entry);
    if (!one.ok) {
      log.warn(`watch: a stop of ${file} is left out: ${one.failure.summary}`);
      continue;
    }
    const { id, pid, started_at, reason } = one.value;
    stopped.push({ id, owner: { pid, startedAt: started_at }, reason });
  }
  return { watches, stopped };
}

/** Write `saved` to `file` (0600, its directory 0700). A write that fails
 * is said in the log; the registry goes on holding it in memory. */
export function writeWatchSaved(file: string, saved: WatchSaved, log: WatchSavedLog): void {
  const body = {
    watches: saved.watches.map(({ record, runner }) => ({
      record,
      ...(runner !== undefined
        ? {
            runner: {
              pid: runner.owner.pid,
              started_at: runner.owner.startedAt,
              sid: runner.sid,
              run_id: runner.runId,
            },
          }
        : {}),
    })),
    stopped: saved.stopped.map(({ id, owner, reason }) => ({
      id,
      pid: owner.pid,
      started_at: owner.startedAt,
      reason,
    })),
  };
  const tmp = `${file}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    log.warn(`watch: ${file} is not written: ${errorText(e)}`);
  }
}
