// The lines between a session's hooks module and its watch child (`ccmsg
// sidecar watch`, DR-0077 §15), as schemas (DR-0038).
//
// The module holds the child open (`$.process.open`) and writes one request
// a line to its standard input: run a registration's `cmd` once (`start`),
// stop that run (`stop`), or stop it and remove the registration's state
// file (`forget`). The child writes one event a line to its standard output:
// a run started, one piece of its output (`message`), how it ended, or why a
// line was refused. Every line names the registration (`id`), so one child
// can run the commands of any number of registrations, one run of each at a
// time.
//
// The child decides nothing (DR-0077 W3): when to start a run, whether a
// piece is worth telling the agent, and what a failure means are the
// module's. What the child does is mechanical: it cuts the standard output
// into pieces by the boundary it is given, strips ANSI escapes, keeps a
// piece over WATCH_INLINE_MAX_BYTES in a file, hashes the piece, and stops
// the command's process group.
//
// The hooks module bundles this file, so it imports nothing but valibot,
// parse.ts and json-value.ts.
import * as v from "valibot";
import { JsonObjectSchema } from "./json-value.ts";
import { jsonText, type Output } from "./parse.ts";

/** The environment variable that names the registration's state file to
 * its `cmd` (DR-0077 §10). */
export const WATCH_STATE_ENV = "CCMSG_WATCH_STATE";

/** A piece of at most this many bytes (UTF-8, ANSI escapes stripped) is
 * carried in its `message` line; a longer one is kept in a file (§5). */
export const WATCH_INLINE_MAX_BYTES = 32 * 1024;

/** A piece's file keeps at most this many bytes; the rest is dropped, and
 * the `message` line says how much was kept (§5). */
export const WATCH_FILE_MAX_BYTES = 5 * 1024 * 1024;

/** With an `idle` boundary, output that does not pause is cut this long
 * after its piece began (§1 `message.boundary`). */
export const WATCH_IDLE_CUT_MAX_MS = 60_000;

/** How much of the standard error an `exit` line carries: its first lines,
 * at most this many, and at most this many bytes of them (§6 "標準エラーの
 * 先頭の数行"). */
export const WATCH_STDERR_HEAD_LINES = 10;
export const WATCH_STDERR_HEAD_MAX_BYTES = 4 * 1024;

/** A registration's id, as the daemon draws it. It is the first part of the
 * names of the registration's files, so it is letters, digits, `_` and `-`
 * only. */
export const WatchIdSchema = v.pipe(
  v.string(),
  v.regex(/^[0-9A-Za-z_-]{1,64}$/, "a watch id is 1 to 64 letters, digits, _ or -"),
);

const AbsolutePathSchema = v.pipe(
  v.string(),
  v.check((p) => p.startsWith("/"), "an absolute path"),
);

const PositiveMsSchema = v.pipe(v.number(), v.integer(), v.minValue(1));
const EpochMsSchema = v.pipe(v.number(), v.integer(), v.minValue(0));
const ByteCountSchema = v.pipe(v.number(), v.integer(), v.minValue(0));

/** Where the standard output is cut into pieces (§1 `message.boundary`):
 * after every line, after it paused for `idle_ms` (never inside a line), or
 * once for the whole run, when it ended. */
export const WatchBoundarySchema = v.union([
  v.picklist(["line", "run"]),
  v.strictObject({ idle_ms: PositiveMsSchema }),
]);
export type WatchBoundary = Output<typeof WatchBoundarySchema>;

/** The registration's state as the module made it (§10), written to the
 * state file as it is. An object: v.record alone takes an array too (it is
 * an object), and turns it into one, so an array is told apart first. */
const WatchStateSchema = v.lazy((input) =>
  Array.isArray(input) ? v.never("the state is an object") : JsonObjectSchema,
);

/** `start`: run `cmd` once, with `/bin/sh -c`, in `cwd`, in its own process
 * group, its standard input empty. Before it starts, `state` is written to
 * the registration's state file (watchStatePath(dir, id), mode 0600), named
 * to the command by WATCH_STATE_ENV. A piece too long for its line is kept
 * in a file under `dir`. `run_timeout_ms`, when given, stops the run that
 * long after it started. Refused while a run of the same `id` is on. */
export const WatchStartRequestSchema = v.strictObject({
  op: v.literal("start"),
  id: WatchIdSchema,
  cmd: v.pipe(v.string(), v.nonEmpty("cmd is not empty")),
  cwd: AbsolutePathSchema,
  dir: AbsolutePathSchema,
  boundary: WatchBoundarySchema,
  run_timeout_ms: v.optional(PositiveMsSchema),
  state: WatchStateSchema,
});
export type WatchStartRequest = Output<typeof WatchStartRequestSchema>;

/** `stop`: stop the run of `id` (its whole process group), if one is on.
 * Its `exit` line says it was stopped (`killed_by: "stop"`). */
export const WatchStopRequestSchema = v.strictObject({
  op: v.literal("stop"),
  id: WatchIdSchema,
});

/** `forget`: the registration is gone. Stop its run as `stop` does, and
 * remove its state file under `dir`. */
export const WatchForgetRequestSchema = v.strictObject({
  op: v.literal("forget"),
  id: WatchIdSchema,
  dir: AbsolutePathSchema,
});

/** A line the module writes to the child. */
export const WatchChildRequestSchema = v.variant("op", [
  WatchStartRequestSchema,
  WatchStopRequestSchema,
  WatchForgetRequestSchema,
]);
export type WatchChildRequest = Output<typeof WatchChildRequestSchema>;
export const WatchChildRequestLineSchema = jsonText(WatchChildRequestSchema);

/** The path of a registration's state file in `dir`. */
export function watchStatePath(dir: string, id: string): string {
  return `${dir}/${id}.state.json`;
}

/** `started`: the run of `id` started at `at` (epoch ms) as process `pid`
 * (the leader of its process group), its state file written at
 * `state_path`. */
export const WatchStartedEventSchema = v.strictObject({
  ev: v.literal("started"),
  id: WatchIdSchema,
  at: EpochMsSchema,
  pid: v.pipe(v.number(), v.integer(), v.minValue(1)),
  state_path: AbsolutePathSchema,
});

/** A piece's text: in the line, or in a file of which `kept_bytes` bytes
 * were kept (fewer than the piece's `bytes` when it was cut short). */
export const WatchBodySchema = v.union([
  v.strictObject({ text: v.string() }),
  v.strictObject({ file: AbsolutePathSchema, kept_bytes: ByteCountSchema }),
]);
export type WatchBody = Output<typeof WatchBodySchema>;

/** `message`: one piece of the run's standard output, cut at `at`: its
 * size (`bytes`, UTF-8, ANSI escapes stripped), the SHA-256 (hex) of its
 * text with ANSI escapes stripped and trimmed (what `notify: "changed"`
 * compares, §4), and its text. A run's pieces come between its `started`
 * and its `exit`, in order. */
export const WatchMessageEventSchema = v.strictObject({
  ev: v.literal("message"),
  id: WatchIdSchema,
  at: EpochMsSchema,
  bytes: ByteCountSchema,
  hash: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/, "a SHA-256 in hex")),
  body: WatchBodySchema,
});
export type WatchMessageEvent = Output<typeof WatchMessageEventSchema>;

/** `exit`: the run of `id` ended at `at`: the shell's exit code, or the
 * signal it ended by; whether the child stopped it (`killed_by`: its
 * `run_timeout_ms` ran out, or a `stop` / `forget`); and the first lines of
 * its standard error, ANSI escapes stripped. */
export const WatchExitEventSchema = v.strictObject({
  ev: v.literal("exit"),
  id: WatchIdSchema,
  at: EpochMsSchema,
  code: v.nullable(v.pipe(v.number(), v.integer())),
  signal: v.nullable(v.string()),
  killed_by: v.nullable(v.picklist(["run_timeout", "stop"])),
  stderr_head: v.string(),
});
export type WatchExitEvent = Output<typeof WatchExitEventSchema>;

/** `start_failed`: the run of `id` did not start (its state file could not
 * be written, or the shell could not be spawned): no `started` and no
 * `exit` come for it. */
export const WatchStartFailedEventSchema = v.strictObject({
  ev: v.literal("start_failed"),
  id: WatchIdSchema,
  at: EpochMsSchema,
  error: v.string(),
});

/** `refused`: a line the child did not act on: not a request it reads, a
 * `start` while a run of the same `id` is on, or a `forget` whose state file
 * could not be removed (its run is stopped all the same). */
export const WatchRefusedEventSchema = v.strictObject({
  ev: v.literal("refused"),
  id: v.optional(WatchIdSchema),
  reason: v.string(),
});

/** A line the child writes to the module. */
export const WatchChildEventSchema = v.variant("ev", [
  WatchStartedEventSchema,
  WatchMessageEventSchema,
  WatchExitEventSchema,
  WatchStartFailedEventSchema,
  WatchRefusedEventSchema,
]);
export type WatchChildEvent = Output<typeof WatchChildEventSchema>;
export const WatchChildEventLineSchema = jsonText(WatchChildEventSchema);
