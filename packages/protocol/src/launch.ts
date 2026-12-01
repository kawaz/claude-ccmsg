// Starting a Claude Code session (DR-0018 §3): the launch a person (the webui)
// or an agent (the `launch` tool) asks for, what the daemon hands the
// configured launch command on standard input, and what it answers.
//
// A launch's fields are claude's options in snake_case (`--fork-session` is
// `fork_session`), an option without an argument a boolean. Which options go
// together is said once, by the checks of LaunchInputSchema; the tool's
// schema, the command's input and the webui's form are all read with it.
//
// The hooks module bundles this file, so it imports nothing but valibot and
// the protocol files that import nothing else.
import * as v from "valibot";
import { SESSION_ID_SHAPE } from "./ccmsg-address.ts";
import { jsonText, parseWith, type Output } from "./parse.ts";

/** The models a launch names by their short names (`claude --model`): the
 * choices the webui's selects and the tool's input schema offer, and what a
 * transcript's model is read as (`launchModelFromTranscript`). */
export const LaunchModelSchema = v.picklist(["mythos", "fable", "opus", "sonnet", "haiku"]);
export type LaunchModel = Output<typeof LaunchModelSchema>;

/** The efforts a launch may name (`claude --effort`). */
export const LaunchEffortSchema = v.picklist(["low", "medium", "high", "xhigh", "max"]);
export type LaunchEffort = Output<typeof LaunchEffortSchema>;

/** The picklist model a raw transcript model stands for, or undefined. A
 * transcript records the concrete model the API answered as
 * (`claude-fable-5[1m]`), the launch names a family (`fable`), so a
 * `claude-<family>-…` id is reduced to its family; a value already spelled as
 * a family (with or without a context suffix) is read as it is. Anything else
 * — `<synthetic>` rows, another vendor's model — has no honest answer. */
export function launchModelFromTranscript(raw: string): LaunchModel | undefined {
  const family = /^claude-([a-z]+)-/.exec(raw)?.[1] ?? raw.replace(/\[[^\]]*\]$/, "");
  const read = parseWith(LaunchModelSchema, family);
  return read.ok ? read.value : undefined;
}

/** The picklist effort a raw transcript effort stands for, or undefined. The
 * transcript uses the CLI's vocabulary, so this is a membership check: a level
 * the picklist does not have names no effort. */
export function launchEffortFromTranscript(raw: string): LaunchEffort | undefined {
  const read = parseWith(LaunchEffortSchema, raw);
  return read.ok ? read.value : undefined;
}

const LaunchCwdSchema = v.pipe(
  v.string(),
  v.check((p) => p.startsWith("/"), "絶対パスで指定する"),
);

/** "Not given" is the field's absence alone, so an empty text is refused. */
const NonEmptySchema = v.pipe(
  v.string(),
  v.minLength(1, "空にはできない (指定しない時は field ごと書かない)"),
);

/** The model a launch names: a short name (LaunchModelSchema), or a full
 * model name (`claude-opus-5-5`, `opus[1m]`), handed to the launch command as
 * it is written (kawaz 2026-12-01). The short names are kept as the first
 * option so the tool's input schema offers them as its choices. */
export const LaunchModelNameSchema = v.union([LaunchModelSchema, NonEmptySchema]);
export type LaunchModelName = Output<typeof LaunchModelNameSchema>;

/** A session id as hello takes one: a lowercase UUID. */
const SessionUuidSchema = v.pipe(v.string(), v.regex(SESSION_ID_SHAPE, "小文字の uuid で指定する"));

/** The fields of a launch, each one of claude's options (DR-0018 §3.2). The
 * object is strict: a field it does not have is refused rather than dropped,
 * since dropping it would let the caller believe it had an effect. */
export const LaunchFieldsSchema = v.strictObject({
  cwd: LaunchCwdSchema,
  model: v.optional(LaunchModelNameSchema),
  effort: v.optional(LaunchEffortSchema),
  continue: v.optional(v.boolean()),
  resume: v.optional(SessionUuidSchema),
  fork_session: v.optional(v.boolean()),
  name: v.optional(NonEmptySchema),
  prompt: v.optional(NonEmptySchema),
});

/** A model and an effort in the launch's vocabulary, each absent when there
 * is none to name: what a session runs as (`launchRunsAs`), or what a person
 * chose for a resume. */
export interface LaunchRunsAs {
  model?: LaunchModel;
  effort?: LaunchEffort;
}

/** A model and an effort as a session, its hooks module or its transcript
 * spell them (`claude-fable-5-2[1m]`, `fable[1m]`, `high`): absent or `null`
 * where the source names none. */
export interface SpelledModelEffort {
  readonly model?: string | null | undefined;
  readonly effort?: string | null | undefined;
}

/** A model and an effort as the source that decides each spells it, each
 * absent when no source names one (`spelledRunsAs`). */
export interface SpelledRunsAs {
  readonly model?: string;
  readonly effort?: string;
}

/** What a session runs as now, as spelled: per field, the value its
 * main-thread requests are sent with under the session override (`session`:
 * DR-0041 §5's `request_override.session`, the override's field over the
 * session's own, as the hooks module reports it), else the session's own as
 * its hooks module names it (`own`), else what the main context last answered
 * as (`answered`: the transcript's newest main-context assistant row). The
 * one-shot override is not taken: it holds for one turn. The first source
 * that names a field decides it, whatever its spelling. */
export function spelledRunsAs(sources: {
  session?: SpelledModelEffort | undefined;
  own?: SpelledModelEffort | undefined;
  answered?: SpelledModelEffort | undefined;
}): SpelledRunsAs {
  const { session, own, answered } = sources;
  const model = session?.model ?? own?.model ?? answered?.model ?? undefined;
  const effort = session?.effort ?? own?.effort ?? answered?.effort ?? undefined;
  return {
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

/** `spelled` in the launch's vocabulary: a field whose spelling names no
 * picklist value is left out rather than fall back to an older source. */
export function namedRunsAs(spelled: SpelledRunsAs): LaunchRunsAs {
  const model = spelled.model === undefined ? undefined : launchModelFromTranscript(spelled.model);
  const effort =
    spelled.effort === undefined ? undefined : launchEffortFromTranscript(spelled.effort);
  return {
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

/** What a session runs as now, in the launch's vocabulary: `spelledRunsAs`
 * read with `namedRunsAs`. The daemon fills a restart's or a resume's fields
 * with it; the webui's Status forms open on what the daemon answers of it
 * (`session_runs_as`), apart from the fork's, which reads it off the tab's
 * own status and overrides. */
export function launchRunsAs(sources: {
  session?: SpelledModelEffort | undefined;
  own?: SpelledModelEffort | undefined;
  answered?: SpelledModelEffort | undefined;
}): LaunchRunsAs {
  return namedRunsAs(spelledRunsAs(sources));
}

/** Whether a launch carries on from an existing session (`--continue` or
 * `--resume`) rather than starting a new one. */
export function launchContinues(launch: {
  readonly continue?: boolean;
  readonly resume?: string;
}): boolean {
  return launch.continue === true || launch.resume !== undefined;
}

/** Whether the daemon chooses the id of the session a launch starts: a new
 * session, or a fork (`--fork-session`). A resume that does not fork keeps the
 * id it resumes, and claude refuses `--session-id` there. */
export function launchMakesSession(launch: {
  readonly continue?: boolean;
  readonly resume?: string;
  readonly fork_session?: boolean;
}): boolean {
  return !launchContinues(launch) || launch.fork_session === true;
}

/** Why a new launch without a model or an effort does not read, as the webui
 * shows it under the select and the tool tells the agent. */
export const LAUNCH_CHOOSE_MESSAGE = "選んでください (continue も resume も無い新規の起動では必須)";

const NEEDS_SOURCE = "continue か resume と一緒に指定する";

/** A launch, as the `session_launch` op, the `launch` tool and the webui's
 * form read it. The checks are the combinations claude refuses or ignores
 * (docs/findings/2026-10-25-fork-with-session-id.md); each is placed on the
 * field to change, and runs as soon as the fields it reads are readable, so a
 * form shows every reason at once. */
export const LaunchInputSchema = v.pipe(
  LaunchFieldsSchema,
  v.forward(
    v.partialCheck(
      [["continue"], ["resume"]],
      (launch) => !(launch.continue === true && launch.resume !== undefined),
      "continue と resume は同時に指定できない",
    ),
    ["resume"],
  ),
  v.forward(
    v.partialCheck(
      [["continue"], ["resume"], ["fork_session"]],
      (launch) => launch.fork_session !== true || launchContinues(launch),
      NEEDS_SOURCE,
    ),
    ["fork_session"],
  ),
  v.forward(
    v.partialCheck(
      [["continue"], ["resume"], ["model"]],
      (launch) => launchContinues(launch) || launch.model !== undefined,
      LAUNCH_CHOOSE_MESSAGE,
    ),
    ["model"],
  ),
  v.forward(
    v.partialCheck(
      [["continue"], ["resume"], ["effort"]],
      (launch) => launchContinues(launch) || launch.effort !== undefined,
      LAUNCH_CHOOSE_MESSAGE,
    ),
    ["effort"],
  ),
);
export type LaunchInput = Output<typeof LaunchInputSchema>;

/** The environment variable the daemon names who asked for a launch in:
 * `user` (the person, from the webui) or the asking session's id. It is put
 * over the launch command's environment after clean_env / keep_env, so it
 * always arrives. Who asked is not a claude option, so it is not a field of
 * the command's input. */
export const LAUNCH_REQUESTED_BY_ENV = "CCMSG_LAUNCH_REQUESTED_BY";

/** What the launch command reads on standard input
 * (docs/design/launch-command.md): the launch with its `cwd` resolved to a
 * realpath and, when the launch makes a session (`launchMakesSession`), the
 * id the daemon chose for it (`--session-id`), and, when the cwd's project
 * has an autoMode, the settings file the daemon made of it (`--settings`,
 * DR-0063 §5). Every field is one of claude's options; `session_id` and
 * `settings` are the daemon's alone, never the asker's. */
export const LaunchCommandInputSchema = v.pipe(
  v.strictObject({
    ...LaunchFieldsSchema.entries,
    session_id: v.optional(SessionUuidSchema),
    settings: v.optional(LaunchCwdSchema),
  }),
  v.check(
    ({ session_id: _id, settings: _settings, ...launch }) => v.is(LaunchInputSchema, launch),
    "the launch does not read",
  ),
  v.forward(
    v.partialCheck(
      [["continue"], ["resume"], ["fork_session"], ["session_id"]],
      (input) => launchMakesSession(input) === (input.session_id !== undefined),
      "present exactly when the launch makes a session",
    ),
    ["session_id"],
  ),
);
export type LaunchCommandInput = Output<typeof LaunchCommandInputSchema>;

/** The `session_launch` reply: what the launch command did, uninterpreted.
 *
 * - `session_id`: when the launch makes a session and `exit_code` is 0, the
 *   id handed to the command. The command fails before it starts a session or
 *   exits 0 after, so a non-zero code means no session has this id.
 * - `exit_code`: the command's exit code, or `128 + <signal number>` when a
 *   signal ended it (143 for the timeout's SIGTERM, 137 for SIGKILL).
 * - `stdout` / `stderr`: the command's output as UTF-8, or, from 4096 bytes
 *   on, `output is <N> bytes, file: <path>` in its place (DR-0018 §3.6). */
export const SessionLaunchResponseSchema = v.object({
  ok: v.literal(true),
  session_id: v.optional(SessionUuidSchema),
  exit_code: v.pipe(v.number(), v.safeInteger()),
  stdout: v.string(),
  stderr: v.string(),
});
export type SessionLaunchResponse = Output<typeof SessionLaunchResponseSchema>;

/** How long the daemon waits for the launch command of a `launch_tool`
 * before it answers that the launch is still running and tells the result
 * later (DR-0018 §3.7). Well inside the 30 s a hooks module's fetch is given
 * up after; above the launch command's usual time (measured:
 * docs/findings/2026-10-28-dr-0045-stage3-verify.md). */
export const LAUNCH_TOOL_WAIT_MS = 15_000;

/** The `launch_tool` reply: the launch command's outcome when it ended within
 * LAUNCH_TOOL_WAIT_MS (`done`, the session_launch reply's fields), or
 * `running` when it had not, the result then coming into the asking
 * conversation by notify. */
export const LaunchToolResponseSchema = v.variant("outcome", [
  v.object({
    ...SessionLaunchResponseSchema.entries,
    outcome: v.literal("done"),
  }),
  v.object({ ok: v.literal(true), outcome: v.literal("running") }),
]);
export type LaunchToolResponse = Output<typeof LaunchToolResponseSchema>;
export const LaunchToolResponseTextSchema = jsonText(LaunchToolResponseSchema);

/** The launch command's longest wait (`launch_timeout_seconds`, DR-0018 §3.1). */
export const LAUNCH_TIMEOUT_SECONDS_MAX = 50;
/** After the timeout's SIGTERM, how long the command has before SIGKILL, and
 * after SIGKILL how long the daemon waits to see it exit (DR-0018 §3.5). */
export const LAUNCH_KILL_GRACE_MS = 500;
/** After the command exits, how long the daemon waits for its stdout / stderr
 * to reach EOF (DR-0018 §3.5). */
export const LAUNCH_PIPE_DRAIN_GRACE_MS = 500;

/** What a refused or failed `session_launch` means for the caller, in words
 * the webui and the tool both say: the daemon refuses a launch before it runs
 * the command, so a refusal is "not started", except `internal` (an op that
 * threw), which may have stopped after the command ran. */
export function launchErrorText(error: { readonly code: string; readonly msg: string }): {
  readonly started: "no" | "unknown";
  readonly text: string;
} {
  if (error.code === "internal") {
    return { started: "unknown", text: `起動したか確かめられなかった: ${error.msg}` };
  }
  return {
    started: "no",
    text: `ccmsg の daemon が起動を断ったので、起動していない (${error.code}): ${error.msg}`,
  };
}
