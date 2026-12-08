// Samples of every event the engine raises (DR-0070): for each kind, the
// latest few received, so a feature built on the mods can look up what an
// event carries without a probe of its own. One `*` hook keeps them in
// memory; at most once an hour, and at session.end, the module writes them
// itself into the session's directory under the daemon's state dir
// (`<stateDir>/sessions/<sid>.event-samples/`), one file of JSON lines per
// kind, by the rules of @ccmsg/protocol's event-samples. It writes by
// `$.process.run`, which session.end still runs when the process is ending
// (the module's pipe to the daemon is gone by then, and `$.process.open`
// refused). What is written leaves the memory. A session without a composer
// keeps and writes none (DR-0071 §7).
//
// The hook is on every event, several times a turn, so what it does per
// event is kept to a reference and a time: the event is held as the engine
// handed it (a frozen value), and its size and its JSON text are made only
// when the samples are written.
import * as v from "valibot";
import {
  CUT_EVENT_KIND,
  cutHttpFetch,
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
    /** Each kind's events not written yet, newest first, at most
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
 * (without the newline), one a line; after them, `wc -c` of the files (the
 * size of each whole). Nothing for a directory or a file not there.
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
LC_ALL=C awk 'FNR == 1 { print "F " FILENAME } { print length($0) }' "$@" && LC_ALL=C wc -c "$@"`;

/** The script that writes the samples into the session's directory `$1`
 * (made when missing; the directory and the files readable by the user
 * alone). Standard input is, for each file, a header `<name> TAB <a|r> TAB
 * <skip> TAB <keep> TAB <count>` and then `count` lines. `a` appends the
 * lines to the file; `r` writes, into a directory of its own beside the
 * files, `keep` of the file's lines after the first `skip` and then the
 * lines (one already among those kept is left out: a write cut short in the
 * middle of an append is not written twice), and the file is replaced with
 * it by a rename, so a write cut short leaves the file as it was. Each file
 * written is named on standard output, one a line. */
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
    split("", seen)
    k = 0
    while (k < skip + keep && (getline line < ("./" name)) > 0) {
      k++
      if (k > skip) { print line > out; seen[line] = 1 }
    }
    close("./" name)
  } else out = "./" name
  for (i = 0; i < count; i++) {
    if ((getline line) <= 0) fail("the lines of " name " end early")
    if (mode == "a") print line >> out
    else if (!(line in seen)) print line > out
  }
  close(out)
  print mode " " name
}')
st=$?
staged=
while read -r m n; do
  case "$m" in
    a) printf '%s\\n' "$n" ;;
    r) staged="$staged $n" ;;
  esac
done <<EOF
$res
EOF
if [ -n "$staged" ]; then
  set --
  for n in $staged; do set -- "$@" "$t/$n"; done
  mv -f "$@" . || st=3
  for n in $staged; do [ -e "$t/$n" ] || printf '%s\\n' "$n"; done
fi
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

/** The samples of a kind's file to write: the events they are of, and their
 * lines, oldest first. */
export interface FileSamples {
  readonly received: readonly Received[];
  readonly lines: readonly string[];
}

/** The samples to write, by the file of their kind (kinds whose files are
 * one go into it by time), each kind's samples cut to what is kept, and the
 * memory cut to the same. An event that has no JSON text (the engine handed
 * something JSON does not hold) is dropped. */
export function samplesToWrite(
  state: EventSamplesState,
  engineVersion: string | undefined,
): Map<string, FileSamples> {
  const kinds = state.eventSamples.kinds;
  const byFile = new Map<string, { received: Received; text: string }[]>();
  for (const [kind, list] of kinds) {
    const texts = list.flatMap((received) => {
      const text = lineOf(kind, received, engineVersion);
      return text === undefined ? [] : [{ received, text, bytes: utf8ByteLength(text) }];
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
    const name = eventSamplesKindFile(kind);
    byFile.set(name, [...(byFile.get(name) ?? []), ...kept.reverse()]);
  }
  const out = new Map<string, FileSamples>();
  for (const name of [...byFile.keys()].sort()) {
    // Oldest first; the sort keeps the order of the samples of one time.
    const samples = (byFile.get(name) ?? []).sort((a, b) => a.received.at - b.received.at);
    out.set(name, {
      received: samples.map((s) => s.received),
      lines: samples.map((s) => s.text),
    });
  }
  return out;
}

/** The line of `received`, of `kind`: an http.fetch cut (its body to its
 * head, its credentials hidden). Undefined when the event has no JSON
 * text. */
function lineOf(
  kind: string,
  received: Received,
  engineVersion: string | undefined,
): string | undefined {
  const read =
    kind === CUT_EVENT_KIND ? parseWith(HttpFetchEventSchema, received.event) : undefined;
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

/** What a kind's file holds, as the measure tells it: the size of each line
 * and whether the file ends in a line with no newline. */
export interface MeasuredFile {
  readonly held: readonly number[];
  readonly unfinished: boolean;
}

const MEASURED_FILE = /^F \.\/([A-Za-z0-9._-]+)$/u;
const MEASURED_LINE = /^(\d+)$/u;
const MEASURED_SIZE = /^\s*(\d+) \.\/([A-Za-z0-9._-]+)$/u;
const MEASURED_TOTAL = /^\s*\d+ total$/u;

/** The measure's output (MEASURE_SCRIPT), by file; undefined when it is not
 * of that form. A file not in it is not there. A file whose size is not that
 * of its lines and their newlines ends in a line a write cut short, which is
 * not among its lines. */
export function measuredFiles(stdout: string): Map<string, MeasuredFile> | undefined {
  const lines = new Map<string, number[]>();
  const sizes = new Map<string, number>();
  let current: number[] | undefined;
  for (const line of stdout.split("\n")) {
    if (line === "" || MEASURED_TOTAL.test(line)) continue;
    const file = MEASURED_FILE.exec(line)?.[1];
    const length = MEASURED_LINE.exec(line)?.[1];
    const size = MEASURED_SIZE.exec(line);
    if (file !== undefined) {
      current = [];
      lines.set(file, current);
    } else if (length !== undefined && current !== undefined) {
      current.push(Number(length));
    } else if (size?.[1] !== undefined && size[2] !== undefined) {
      current = undefined;
      sizes.set(size[2], Number(size[1]));
    } else return undefined;
  }
  const out = new Map<string, MeasuredFile>();
  for (const [name, size] of sizes) {
    const held = lines.get(name) ?? [];
    const whole = held.reduce((sum, bytes) => sum + bytes + 1, 0);
    out.set(
      name,
      size === whole ? { held, unfinished: false } : { held: held.slice(0, -1), unfinished: true },
    );
  }
  return out;
}

/** The standard input of the write (WRITE_SCRIPT) of `files`, each by how
 * its measured file takes it (kindFileWrite). */
export function writeInput(
  files: ReadonlyMap<string, FileSamples>,
  measured: ReadonlyMap<string, MeasuredFile>,
): string {
  const parts: string[] = [];
  for (const [name, { lines }] of files) {
    const file = measured.get(name) ?? { held: [], unfinished: false };
    const write = kindFileWrite(file.held, file.unfinished, lines.map(utf8ByteLength));
    const newest = lines.slice(lines.length - write.added);
    const how =
      write.kind === "append" ? "a\t0\t0" : `r\t${String(write.skip)}\t${String(write.keep)}`;
    parts.push(`${name}\t${how}\t${String(newest.length)}\n`, ...newest.map((l) => `${l}\n`));
  }
  return parts.join("");
}

/** Write the samples into the session's directory, as `sid` (the session's
 * id now when undefined: session.end's for /clear writes as the session that
 * ends). The kinds' files are measured, then written; the samples of each
 * file written leave the memory, and the others stay for the next write.
 * Never rejects: what fails is logged. */
export async function writeSamples(
  $: Engine,
  state: EventSamplesHost,
  sid: string | undefined,
): Promise<void> {
  const s = state.eventSamples;
  try {
    const [id, stateDir] = await Promise.all([sid ?? $.session.id(), moduleStateDir($)]);
    s.engineVersion ??= await engineVersion($);
    const files = samplesToWrite(state, s.engineVersion);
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
    const written = new Set(ran.stdout.split("\n"));
    for (const [name, { received }] of files) {
      if (written.has(name)) forget(state, received);
    }
    if (ran.exitCode !== 0) {
      $.ui.log(
        `ccmsg: event samples not all written to ${dir}: exit ${String(ran.exitCode)}: ${ran.stderr}`,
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

/** Drop `received` from the memory: written, they are not written again. */
function forget(state: EventSamplesState, received: readonly Received[]): void {
  const gone = new Set(received);
  for (const [kind, list] of state.eventSamples.kinds) {
    const left = list.filter((r) => !gone.has(r));
    if (left.length === 0) state.eventSamples.kinds.delete(kind);
    else state.eventSamples.kinds.set(kind, left);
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
