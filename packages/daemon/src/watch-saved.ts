// What the tool `watch`'s registry keeps on disk (DR-0077 §17, §18):
// `<state dir>/watch/registrations.json`, the `"session_id"` and `"cwd"`
// registrations (a `"cwd"` one with the cwd it belongs to and the sessions
// of it found started since, §8), the registrations parked for a process, the runs whose `"session_proc"`
// registrations hold their session, and the stops not yet heard by the
// process that ran the registration, so they outlive the daemon's restarts. The registry says what is kept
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
  type Output,
  parseWith,
  WatchIdSchema,
  WatchRecordSchema,
  WatchStopReasonSchema,
} from "@ccmsg/protocol";
import type { WatchHandoff, WatchOwner, WatchRunner, WatchSaved } from "./watch-registry.ts";

const PidSchema = v.pipe(v.number(), v.integer(), v.minValue(1));

/** The file: its two lists, each entry read on its own (below). */
const SavedFileTextSchema = jsonText(
  v.object({
    watches: v.array(JsonObjectSchema),
    holders: v.optional(v.array(JsonObjectSchema), []),
    stopped: v.array(JsonObjectSchema),
  }),
);

const SavedOwnerSchema = v.object({ pid: PidSchema, started_at: v.number() });

const SavedRunnerSchema = v.object({
  pid: PidSchema,
  started_at: v.number(),
  sid: v.pipe(v.string(), v.nonEmpty()),
  run_id: v.pipe(v.string(), v.nonEmpty()),
});

/** What an `owner: "cwd"` registration keeps for its moves (WatchHandoff). */
const SavedHandoffSchema = v.object({
  cwd: v.pipe(v.string(), v.nonEmpty()),
  seen: v.array(
    v.object({
      pid: PidSchema,
      started_at: v.number(),
      sid: v.pipe(v.string(), v.nonEmpty()),
      listed: v.boolean(),
      told: v.optional(v.boolean()),
    }),
  ),
});

/** A registration, and the run that runs it, or the process it is parked
 * for, or neither (a `"session_id"` one waiting for a run of its session, a
 * `"cwd"` one for a run of its cwd). */
const SavedWatchSchema = v.object({
  record: WatchRecordSchema,
  runner: v.optional(SavedRunnerSchema),
  held_for: v.optional(SavedOwnerSchema),
  handoff: v.optional(SavedHandoffSchema),
});

function handoffOf(saved: Output<typeof SavedHandoffSchema>): WatchHandoff {
  return {
    cwd: saved.cwd,
    seen: saved.seen.map(({ pid, started_at, sid, listed, told }) => ({
      owner: { pid, startedAt: started_at },
      sid,
      listed,
      ...(told !== undefined ? { told } : {}),
    })),
  };
}

function handoffText(handoff: WatchHandoff): Output<typeof SavedHandoffSchema> {
  return {
    cwd: handoff.cwd,
    seen: handoff.seen.map(({ owner, sid, listed, told }) => ({
      pid: owner.pid,
      started_at: owner.startedAt,
      sid,
      listed,
      ...(told !== undefined ? { told } : {}),
    })),
  };
}

function runnerOf(saved: Output<typeof SavedRunnerSchema>): WatchRunner {
  return {
    owner: { pid: saved.pid, startedAt: saved.started_at },
    sid: saved.sid,
    runId: saved.run_id,
  };
}

function runnerText(runner: WatchRunner): Output<typeof SavedRunnerSchema> {
  return {
    pid: runner.owner.pid,
    started_at: runner.owner.startedAt,
    sid: runner.sid,
    run_id: runner.runId,
  };
}

function ownerText(owner: WatchOwner): Output<typeof SavedOwnerSchema> {
  return { pid: owner.pid, started_at: owner.startedAt };
}

/** A stop, and the process that ran the registration stopped. */
const SavedStopSchema = v.object({
  id: WatchIdSchema,
  pid: PidSchema,
  started_at: v.number(),
  reason: WatchStopReasonSchema,
});

export const WATCH_SAVED_FILE = "registrations.json";

export interface WatchSavedLog {
  warn(msg: string): void;
}

/** What `file` keeps; nothing when it is not there or does not read. */
export function readWatchSaved(file: string, log: WatchSavedLog): WatchSaved {
  const none: WatchSaved = { watches: [], holders: [], stopped: [] };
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
    const { record, runner, held_for, handoff } = one.value;
    // What an `owner: "cwd"` registration keeps for its moves, and only it.
    if ((record.spec.owner === "cwd") !== (handoff !== undefined)) {
      log.warn(
        `watch: a registration of ${file} is left out: ` +
          (handoff === undefined
            ? `owner "cwd" without its handoff`
            : `a handoff on owner "${record.spec.owner ?? "session_proc"}"`),
      );
      continue;
    }
    watches.push({
      record,
      ...(runner !== undefined ? { runner: runnerOf(runner) } : {}),
      ...(held_for !== undefined
        ? { held_for: { pid: held_for.pid, startedAt: held_for.started_at } }
        : {}),
      ...(handoff !== undefined ? { handoff: handoffOf(handoff) } : {}),
    });
  }
  const holders: WatchRunner[] = [];
  for (const entry of read.value.holders) {
    const one = parseWith(SavedRunnerSchema, entry);
    if (!one.ok) {
      log.warn(`watch: a holder of ${file} is left out: ${one.failure.summary}`);
      continue;
    }
    holders.push(runnerOf(one.value));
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
  return { watches, holders, stopped };
}

/** Write `saved` to `file` (0600, its directory 0700): whether it was
 * written. A write that fails is said in the log; the registry goes on
 * holding it in memory, and writes it again later. */
export function writeWatchSaved(file: string, saved: WatchSaved, log: WatchSavedLog): boolean {
  const body = {
    watches: saved.watches.map(({ record, runner, held_for, handoff }) => ({
      record,
      ...(runner !== undefined ? { runner: runnerText(runner) } : {}),
      ...(held_for !== undefined ? { held_for: ownerText(held_for) } : {}),
      ...(handoff !== undefined ? { handoff: handoffText(handoff) } : {}),
    })),
    holders: saved.holders.map(runnerText),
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
    return true;
  } catch (e) {
    log.warn(`watch: ${file} is not written: ${errorText(e)}`);
    return false;
  }
}
