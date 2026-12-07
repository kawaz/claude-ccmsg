// Samples of every event the engine raises (DR-0070): for each kind, the
// latest few received, each whole, so a feature built on the mods can look
// up what an event carries without a probe of its own. One `*` hook keeps
// them in memory; at most once an hour, and at session.end, they are written
// to `$TMPDIR/ccmsg-event-samples-<sid>.json` and the file is named to the
// daemon (`event_samples`, on the module's pipe as the session, DR-0071 §6
// stage 3), which folds them into the session's file under its state dir. A
// write leaves the memory as it is. A session without a composer keeps and
// writes none (DR-0071 §7).
//
// The hook is on every event, several times a turn, so what it does per
// event is kept to a reference and a time: the event is held as the engine
// handed it (a frozen value), and its size and its JSON text are made only
// when the samples are written.
import * as v from "valibot";
import {
  eventSampleText,
  eventSamplesFileText,
  eventSamplesTempName,
  EVENT_SAMPLES_MAX_COUNT,
  keptSamples,
  utf8ByteLength,
} from "@ccmsg/protocol/event-samples";
import { errorText, jsonText, parseWith } from "@ccmsg/protocol/parse";
import type { Engine, On } from "./engine.ts";
import { type PipeState, pipeOp } from "./module-pipe.ts";
import type { LifecycleState } from "./session-lifecycle.ts";

/** How long after a write the next one waits, in ms: the samples are written
 * by the first event once this has passed. */
export const EVENT_SAMPLES_WRITE_INTERVAL_MS = 60 * 60 * 1000;

/** One event as received.
 *
 * Design rationale: `event` is held as `unknown`, the engine's own type for
 * a `*` hook's input, rather than read by a schema: reading every event of
 * every kind as JSON would cost the hook a walk of each event (a request of
 * the turn is megabytes). It is only ever turned into JSON text, when the
 * samples are written. */
interface Received {
  readonly event: unknown;
  /** When the hook received it (Date.now). */
  readonly at: number;
}

export interface EventSamplesState {
  eventSamples: {
    /** Each kind's events, newest first, at most EVENT_SAMPLES_MAX_COUNT
     * (the sizes are applied when written). */
    kinds: Map<string, Received[]>;
    /** When the last write began, or when the module loaded (Date.now). */
    writtenAt: number;
    /** The write under way, which never rejects. */
    writing: Promise<void> | undefined;
    /** The file the write under way writes: the `process.run` that writes
     * it is not kept as a sample (it holds the whole file). */
    writingTo: string | undefined;
    /** The engine's version, read at the first write. */
    engineVersion: string | undefined;
  };
}

/** What the samples read and write: their own state, the module's pipe the
 * file is named to the daemon on, and whether the session has a composer. */
export type EventSamplesHost = EventSamplesState & PipeState & Pick<LifecycleState, "interactive">;

export function newEventSamplesState(now: number = Date.now()): EventSamplesState {
  return {
    eventSamples: {
      kinds: new Map(),
      writtenAt: now,
      writing: undefined,
      writingTo: undefined,
      engineVersion: undefined,
    },
  };
}

/** How an event's samples are told apart beyond its name: `sep` names the
 * shape of one event, which goes into the kind as `<event>:<sep>`. A kind to
 * tell apart is one row here. */
export interface KindSeparator {
  readonly event: string;
  readonly sep?: (e: unknown) => string;
}

/** session.append's door, as transcript-push.ts reads it. */
const DoorSchema = v.object({ door: v.string() });

/** The tool an event is about: `tool` in the module's own events, `tool_name`
 * in the classic hooks' payloads. */
const ToolSchema = v.object({ tool: v.string() });
const ClassicToolSchema = v.object({ tool_name: v.string() });

function toolOf(e: unknown): string {
  const read = parseWith(ToolSchema, e);
  if (read.ok) return read.value.tool;
  const classic = parseWith(ClassicToolSchema, e);
  return classic.ok ? classic.value.tool_name : "?";
}

/** classic SessionStart's source (startup / resume / compact / clear). */
const SourceSchema = v.object({ source: v.string() });

/** session.state's status, and what a waiting session waits for. */
const SessionStateSchema = v.object({
  status: v.string(),
  waitingFor: v.optional(v.string()),
});

export const KIND_SEPARATORS: readonly KindSeparator[] = [
  {
    event: "session.append",
    sep: (e) => {
      const read = parseWith(DoorSchema, e);
      return read.ok ? read.value.door : "?";
    },
  },
  {
    // busy and idle go round every turn and would push the rare waiting ones
    // out of the kind's newest ten; waiting is told apart by what it waits for
    // (lab-claude 2026-12-05: a session stopped for a confirmation is the
    // state worth having samples of).
    event: "session.state",
    sep: (e) => {
      const read = parseWith(SessionStateSchema, e);
      if (!read.ok) return "?";
      const { status, waitingFor } = read.value;
      return waitingFor === undefined ? status : `${status}:${waitingFor}`;
    },
  },
  // A tool's events by the tool: Bash goes round far more than the rest and
  // the shapes differ by tool (lab-claude 2026-12-05).
  ...[
    "tool.call",
    "tool.check",
    "tool.judge",
    "classic.PreToolUse",
    "classic.PostToolUse",
    "classic.PostToolUseFailure",
  ].map((event) => ({ event, sep: toolOf })),
  {
    // resume and compact are rare, and the ones most wanted (lab-claude
    // 2026-12-05).
    event: "classic.SessionStart",
    sep: (e) => {
      const read = parseWith(SourceSchema, e);
      return read.ok ? read.value.source : "?";
    },
  },
];

const separatorOf = new Map(KIND_SEPARATORS.map((row) => [row.event, row.sep]));

/** The kind `e` of `event` is kept under. */
export function kindOf(event: string, e: unknown): string {
  const sep = separatorOf.get(event);
  return sep === undefined ? event : `${event}:${sep(e)}`;
}

/** The argv of a process.run, as far as the module tells its own write. */
const ProcessRunArgsSchema = v.object({ argv: v.array(v.string()) });

/** session.end's input, as far as the samples read it: the ending session. */
const SessionEndIdSchema = v.object({ sessionId: v.string() });

/** The daemon's answer to `event_samples`. */
const TakenTextSchema = jsonText(v.looseObject({ ok: v.literal(true) }));

/** The command that writes the samples file: its text on standard input,
 * readable by the user alone.
 *
 * Design rationale: written by a process rather than `$.fs.write`, which
 * refuses a text over 4 MiB, and the samples of a session are often more
 * (a kind's two newest are kept whatever their size). */
export function writeArgv(file: string): string[] {
  return ["/bin/sh", "-c", 'umask 077 && cat > "$1"', "sh", file];
}

/** Register the `*` hook. It keeps each event and passes it on as received,
 * whatever comes of keeping it; at session.end it passes it on once the
 * samples are written. Registered after the module's other hooks, so it is
 * the innermost: what the others do ahead of an event does not wait on its
 * write. `isOwnTalk` picks out the events of the module's own talk with the
 * daemon (its pipe's sends and reads, module-pipe.ts), which are passed on
 * and not kept: they come with every request, and would push the other
 * samples of their kinds out. */
export function registerEventSamples(
  on: On,
  state: EventSamplesHost,
  isOwnTalk: (event: string, e: unknown) => boolean = () => false,
): void {
  on("*", ($, e, next) => {
    let written: Promise<void> | undefined;
    try {
      if (!isOwnTalk(next.event, e)) written = eventSeen($, state, next.event, e);
    } catch {
      // eventSeen catches its own failures; the event goes on regardless.
    }
    return written === undefined
      ? next(e)
      : written.then(
          () => next(e),
          () => next(e),
        );
  }).catch((_$, e, next) => next(e));
}

/** Keep `e` of `event`, and start a write when one is due. Answers the write
 * the event waits on (session.end's), which never rejects. A session known
 * to have no composer keeps nothing (DR-0071 §7); before session.start says
 * so, events are kept.
 *
 * Touches `$` only to write, and never at engine.create, where it is still
 * empty. */
export function eventSeen(
  $: Engine,
  state: EventSamplesHost,
  event: string,
  e: unknown,
): Promise<void> | undefined {
  const s = state.eventSamples;
  if (state.interactive === false) {
    s.kinds.clear();
    return undefined;
  }
  const now = Date.now();
  if (!isOwnWrite(state, event, e)) remember(state, kindOf(event, e), e, now);
  if (event === "session.end") {
    const read = parseWith(SessionEndIdSchema, e);
    return startWrite(
      state,
      writeAtEnd($, state, s.writing, read.ok ? read.value.sessionId : undefined),
    );
  }
  if (
    event !== "engine.create" &&
    s.writing === undefined &&
    now - s.writtenAt >= EVENT_SAMPLES_WRITE_INTERVAL_MS
  ) {
    s.writtenAt = now;
    void startWrite(state, writeSamples($, state, undefined));
  }
  return undefined;
}

/** Hold `write` as the write under way until it settles. */
function startWrite(state: EventSamplesState, write: Promise<void>): Promise<void> {
  const s = state.eventSamples;
  s.writing = write;
  void write.finally(() => {
    if (s.writing === write) s.writing = undefined;
  });
  return write;
}

/** session.end's write, as the ending session `sid`: after the write under
 * way (`before`), whatever the throttle says. */
async function writeAtEnd(
  $: Engine,
  state: EventSamplesHost,
  before: Promise<void> | undefined,
  sid: string | undefined,
): Promise<void> {
  await before;
  state.eventSamples.writtenAt = Date.now();
  await writeSamples($, state, sid);
}

/** Whether `e` is the process.run of the write under way. */
function isOwnWrite(state: EventSamplesState, event: string, e: unknown): boolean {
  const to = state.eventSamples.writingTo;
  if (to === undefined || event !== "process.run") return false;
  const read = parseWith(ProcessRunArgsSchema, e);
  return read.ok && read.value.argv.includes(to);
}

function remember(state: EventSamplesState, kind: string, event: unknown, at: number): void {
  const received: Received = { event, at };
  const list = state.eventSamples.kinds.get(kind);
  if (list === undefined) {
    state.eventSamples.kinds.set(kind, [received]);
    return;
  }
  list.unshift(received);
  if (list.length > EVENT_SAMPLES_MAX_COUNT) list.length = EVENT_SAMPLES_MAX_COUNT;
}

/** The samples file's text, each kind's samples cut to what is kept, and the
 * memory cut to the same. An event that has no JSON text (the engine handed
 * something JSON does not hold) is dropped. */
export function samplesText(state: EventSamplesState, engineVersion: string | undefined): string {
  const kinds = state.eventSamples.kinds;
  const out: [string, string[]][] = [];
  for (const kind of [...kinds.keys()].sort()) {
    const list = kinds.get(kind) ?? [];
    const texts = list.flatMap((received) => {
      const eventText = jsonOf(received.event);
      if (eventText === undefined) return [];
      const text = eventSampleText(engineVersion, new Date(received.at).toISOString(), eventText);
      return [{ received, text, bytes: utf8ByteLength(text) }];
    });
    const kept = keptSamples(texts, (t) => t.bytes);
    if (kept.length === 0) {
      kinds.delete(kind);
      continue;
    }
    kinds.set(
      kind,
      kept.map((t) => t.received),
    );
    out.push([kind, kept.map((t) => t.text)]);
  }
  return eventSamplesFileText(out);
}

function jsonOf(event: unknown): string | undefined {
  try {
    const text: unknown = JSON.stringify(event);
    return typeof text === "string" ? text : undefined;
  } catch {
    return undefined;
  }
}

/** Write the samples to the session's `$TMPDIR` and name the file to the
 * daemon, as `sid` (the session's id now when undefined): on the module's
 * pipe while the run is named as that session (session.end's for /clear
 * writes before the run is named under the new id). Never rejects: what
 * fails is logged, and the next write tries again. */
export async function writeSamples(
  $: Engine,
  state: EventSamplesHost,
  sid: string | undefined,
): Promise<void> {
  const s = state.eventSamples;
  try {
    const [id, tmpdir] = await Promise.all([sid ?? $.session.id(), $.env.get("TMPDIR")]);
    if (tmpdir === undefined || tmpdir === "") {
      $.ui.log("ccmsg: event samples not written: no TMPDIR", { to: "debug" });
      return;
    }
    s.engineVersion ??= await engineVersion($);
    const file = `${tmpdir.replace(/\/+$/, "")}/${eventSamplesTempName(id)}`;
    const text = samplesText(state, s.engineVersion);
    s.writingTo = file;
    const ran = await $.process.run(writeArgv(file), { stdin: text });
    if (ran.exitCode !== 0) {
      $.ui.log(
        `ccmsg: event samples not written to ${file}: exit ${String(ran.exitCode)}: ${ran.stderr}`,
        { to: "debug" },
      );
      return;
    }
    const asked = await pipeOp($, state, { op: "event_samples", path: file }, { asSession: id });
    if (asked.kind !== "answered") {
      $.ui.log(`ccmsg: event_samples not delivered (${asked.kind})`, { to: "debug" });
    } else if (!parseWith(TakenTextSchema, asked.text).ok) {
      $.ui.log(`ccmsg: event_samples refused: ${asked.text}`, { to: "debug" });
    }
  } catch (error) {
    try {
      $.ui.log(`ccmsg: event samples not written: ${errorText(error)}`, { to: "debug" });
    } catch {
      // Nothing more to tell it by.
    }
  } finally {
    s.writingTo = undefined;
  }
}

/** The engine's version, or undefined when it does not say. */
async function engineVersion($: Engine): Promise<string | undefined> {
  try {
    return (await $.session.version()).version;
  } catch {
    return undefined;
  }
}
