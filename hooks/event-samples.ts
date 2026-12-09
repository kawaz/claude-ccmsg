// Samples of every event the engine raises (DR-0070): for each kind, the
// latest few received, so a feature built on the mods can look up what an
// event carries without a probe of its own. One `*` hook keeps them in
// memory; at most once an hour, and at session.end, the module writes them
// itself into the session's directory under the daemon's state dir
// (`<stateDir>/sessions/<sid>.event-samples/`), one file of JSON lines per
// kind, by the rules of @ccmsg/protocol's event-samples. It writes by
// `$.process.run`, which session.end still runs when the process is ending
// (the module's pipe to the daemon is gone by then, and `$.process.open`
// refused). What a write takes leaves the memory, written or not: the samples
// are a sampling, and a write that fails is not made again. A session without
// a composer keeps and writes none (DR-0071 §7).
//
// The hook is on every event, several times a turn, so what it does per
// event is kept to a reference and a time: the event is held as the engine
// handed it (a frozen value), and its size and its JSON text are made only
// when the samples are written.
import * as v from "valibot";
import {
  CUT_EVENT,
  cutHttpFetch,
  eventOfKind,
  eventSampleLineText,
  eventSamplesDirName,
  eventSamplesKindFile,
  EVENT_SAMPLES_MAX_COUNT,
  HttpFetchEventSchema,
  keptSamples,
  kindFileWrite,
  utf8ByteLength,
} from "@ccmsg/protocol/event-samples";
import { errorText, parseWith } from "@ccmsg/protocol/parse";
import type { Engine, On } from "./engine.ts";
import { moduleStateDir } from "./module-pipe.ts";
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
    /** Each kind's events since the last write, newest first, at most
     * EVENT_SAMPLES_MAX_COUNT (the sizes are applied when written). */
    kinds: Map<string, Received[]>;
    /** When the last write began, or when the module loaded (Date.now). */
    writtenAt: number;
    /** The write under way, which never rejects. */
    writing: Promise<void> | undefined;
    /** The engine's version, read at the first write. */
    engineVersion: string | undefined;
  };
}

/** What the samples read and write: their own state, and whether the
 * session has a composer. */
export type EventSamplesHost = EventSamplesState & Pick<LifecycleState, "interactive">;

export function newEventSamplesState(now: number = Date.now()): EventSamplesState {
  return {
    eventSamples: {
      kinds: new Map(),
      writtenAt: now,
      writing: undefined,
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

/** The argv of a process.run, as far as the module tells its own writes. */
const ProcessRunArgsSchema = v.object({ argv: v.array(v.string()) });

/** session.end's input, as far as the samples read it: the ending session. */
const SessionEndIdSchema = v.object({ sessionId: v.string() });

/** The script that measures the kinds' files the samples are to go to:
 * `$1` the session's directory, the rest the files' names. For each file
 * there with lines, `F ./<name>`, then the UTF-8 size of each of its lines
 * (without the newline), one a line. Nothing for a directory or a file not
 * there.
 *
 * Design rationale: the sizes are read by a process rather than by
 * `$.fs.read`, which would hand the module every line of the file (a kind's
 * two newest are kept whatever their size) where the keeping rule needs only
 * their count and sizes. `LC_ALL=C` makes awk's length count bytes. */
export const MEASURE_SCRIPT = `cd "$1" 2>/dev/null || exit 0
shift
n=$#
for f in "$@"; do
  [ -f "$f" ] && set -- "$@" "./$f"
done
shift "$n"
[ "$#" -gt 0 ] || exit 0
LC_ALL=C exec awk 'FNR == 1 { print "F " FILENAME } { print length($0) }' "$@"`;

/** The script that writes the samples into the session's directory `$1`
 * (made when missing; the directory and the files readable by the user
 * alone). Standard input is, for each file, a header `<name> TAB <a|r> TAB
 * <skip> TAB <keep> TAB <count>` and then `count` lines. `a` appends the
 * lines to the file; `r` writes, into a directory of its own beside the
 * files, `keep` of the file's lines after the first `skip` and then the
 * lines, and the file is replaced with it by a rename. Nothing guards a write
 * that fails or meets another's: the samples are a sampling, and a sample
 * lost or a line left broken is let be. */
export const WRITE_SCRIPT = `umask 077
mkdir -p "$1" && cd "$1" || exit 1
t=".tmp-$$"
rm -rf "$t" && mkdir "$t" || exit 1
res=$(LC_ALL=C awk -v t="$t" '
function fail(msg) { print msg > "/dev/stderr"; exit 2 }
{
  if (split($0, h, "\\t") != 5) fail("not a header: " substr($0, 1, 80))
  name = h[1]; mode = h[2]; skip = h[3] + 0; keep = h[4] + 0; count = h[5] + 0
  if (mode == "r") {
    out = t "/" name
    printf "" > out
    k = 0
    while (k < skip + keep && (getline line < ("./" name)) > 0) {
      k++
      if (k > skip) print line > out
    }
    close("./" name)
  } else out = "./" name
  for (i = 0; i < count; i++) {
    if ((getline line) <= 0) fail("the lines of " name " end early")
    if (mode == "a") print line >> out
    else print line > out
  }
  close(out)
  if (mode == "r") print name
}')
st=$?
set --
for n in $res; do set -- "$@" "$t/$n"; done
[ "$#" -eq 0 ] || mv -f "$@" . || st=3
rm -rf "$t"
exit "$st"`;

/** The process.run that measures the files `names` of the directory `dir`. */
export function measureArgv(dir: string, names: readonly string[]): string[] {
  return ["/bin/sh", "-c", MEASURE_SCRIPT, "sh", dir, ...names];
}

/** The process.run that writes into the directory `dir`.
 *
 * Design rationale: written by a process rather than `$.fs.write`, which
 * refuses a text over 4 MiB (a kind's two newest are kept whatever their
 * size), writes a file whole where the lines are appended, and renames
 * nothing. */
export function writeArgv(dir: string): string[] {
  return ["/bin/sh", "-c", WRITE_SCRIPT, "sh", dir];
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
  if (!isOwnWrite(event, e)) remember(state, kindOf(event, e), e, now);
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

/** Whether `e` is a process.run of the samples' own writes: its standard
 * input holds the lines written, which kept would come back in the next
 * write. */
function isOwnWrite(event: string, e: unknown): boolean {
  if (event !== "process.run") return false;
  const read = parseWith(ProcessRunArgsSchema, e);
  if (!read.ok) return false;
  const [shell, flag, script] = read.value.argv;
  return (
    shell === "/bin/sh" && flag === "-c" && (script === MEASURE_SCRIPT || script === WRITE_SCRIPT)
  );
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

/** The samples of a kind's file to write: their lines, oldest first, and the
 * UTF-8 size of each (without the newline). */
export interface FileSamples {
  readonly lines: readonly string[];
  readonly bytes: readonly number[];
}

/** Take the samples out of the memory to write, by the file of their kind
 * (kinds whose files are one go into it by time), each kind's samples cut to
 * what is kept. An event that has no JSON text (the engine handed something
 * JSON does not hold) is dropped. */
export function takeSamples(
  state: EventSamplesState,
  engineVersion: string | undefined,
): Map<string, FileSamples> {
  const kinds = state.eventSamples.kinds;
  const byFile = new Map<string, { at: number; text: string; bytes: number }[]>();
  for (const [kind, list] of kinds) {
    const texts = list.flatMap((received) => {
      const text = lineOf(kind, received, engineVersion);
      return text === undefined ? [] : [{ at: received.at, text, bytes: utf8ByteLength(text) }];
    });
    const kept = keptSamples(texts, (t) => t.bytes);
    const name = eventSamplesKindFile(kind);
    byFile.set(name, [...(byFile.get(name) ?? []), ...kept.reverse()]);
  }
  kinds.clear();
  const out = new Map<string, FileSamples>();
  for (const name of [...byFile.keys()].sort()) {
    // Oldest first; the sort keeps the order of the samples of one time.
    const samples = (byFile.get(name) ?? []).sort((a, b) => a.at - b.at);
    if (samples.length === 0) continue;
    out.set(name, { lines: samples.map((s) => s.text), bytes: samples.map((s) => s.bytes) });
  }
  return out;
}

/** The line of `received`, of `kind`: the event of an http.fetch kind cut
 * (its body to its head, its credentials hidden). Undefined when the event has no JSON
 * text. */
function lineOf(
  kind: string,
  received: Received,
  engineVersion: string | undefined,
): string | undefined {
  const read =
    eventOfKind(kind) === CUT_EVENT ? parseWith(HttpFetchEventSchema, received.event) : undefined;
  const cut = read?.ok === true ? cutHttpFetch(read.value) : undefined;
  const eventText = jsonOf(cut === undefined ? received.event : cut.event);
  if (eventText === undefined) return undefined;
  return eventSampleLineText(
    kind,
    engineVersion,
    new Date(received.at).toISOString(),
    cut?.truncated,
    eventText,
  );
}

function jsonOf(event: unknown): string | undefined {
  try {
    const text: unknown = JSON.stringify(event);
    return typeof text === "string" ? text : undefined;
  } catch {
    return undefined;
  }
}

const MEASURED_FILE = /^F \.\/([A-Za-z0-9._-]+)$/u;
const MEASURED_LINE = /^(\d+)$/u;

/** The measure's output (MEASURE_SCRIPT): the size of each line of each
 * file, by file; undefined when it is not of that form. A file not in it is
 * not there, or empty. */
export function measuredFiles(stdout: string): Map<string, number[]> | undefined {
  const out = new Map<string, number[]>();
  let current: number[] | undefined;
  for (const line of stdout.split("\n")) {
    if (line === "") continue;
    const file = MEASURED_FILE.exec(line)?.[1];
    const length = MEASURED_LINE.exec(line)?.[1];
    if (file !== undefined) {
      current = [];
      out.set(file, current);
    } else if (length !== undefined && current !== undefined) {
      current.push(Number(length));
    } else return undefined;
  }
  return out;
}

/** The standard input of the write (WRITE_SCRIPT) of `files`, each by how
 * its measured file takes it (kindFileWrite). */
export function writeInput(
  files: ReadonlyMap<string, FileSamples>,
  measured: ReadonlyMap<string, readonly number[]>,
): string {
  const parts: string[] = [];
  for (const [name, { lines, bytes }] of files) {
    const write = kindFileWrite(measured.get(name) ?? [], bytes);
    const newest = lines.slice(lines.length - write.added);
    const how =
      write.kind === "append" ? "a\t0\t0" : `r\t${String(write.skip)}\t${String(write.keep)}`;
    parts.push(`${name}\t${how}\t${String(newest.length)}\n`, ...newest.map((l) => `${l}\n`));
  }
  return parts.join("");
}

/** Write the samples into the session's directory, as `sid` (the session's
 * id now when undefined: session.end's for /clear writes as the session that
 * ends). The samples are taken out of the memory, then the kinds' files are
 * measured and written. A write that fails is logged and its samples are
 * lost. Never rejects. */
export async function writeSamples(
  $: Engine,
  state: EventSamplesHost,
  sid: string | undefined,
): Promise<void> {
  const s = state.eventSamples;
  try {
    const [id, stateDir] = await Promise.all([sid ?? $.session.id(), moduleStateDir($)]);
    s.engineVersion ??= await engineVersion($);
    const files = takeSamples(state, s.engineVersion);
    if (files.size === 0) return;
    const dir = `${stateDir}/sessions/${eventSamplesDirName(id)}`;
    const measure = await $.process.run(measureArgv(dir, [...files.keys()]));
    const measured = measure.exitCode === 0 ? measuredFiles(measure.stdout) : undefined;
    if (measured === undefined) {
      $.ui.log(
        `ccmsg: event samples not written to ${dir}: not measured: exit ${String(measure.exitCode)}: ${measure.stderr}`,
        { to: "debug" },
      );
      return;
    }
    const ran = await $.process.run(writeArgv(dir), { stdin: writeInput(files, measured) });
    if (ran.exitCode !== 0) {
      $.ui.log(
        `ccmsg: event samples not written to ${dir}: exit ${String(ran.exitCode)}: ${ran.stderr}`,
        { to: "debug" },
      );
    }
  } catch (error) {
    try {
      $.ui.log(`ccmsg: event samples not written: ${errorText(error)}`, { to: "debug" });
    } catch {
      // Nothing more to tell it by.
    }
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
