// The tool `session` (DR-0078): an agent starts a session, carries one on,
// restarts one or stops one, as schemas (DR-0038).
//
// - The tool's input: the fields as the model is shown them
//   (SessionFieldsSchema, one object, DR-0018 §3.7) and each op's own strict
//   schema, read by readSessionCall into the call the module asks the daemon
//   (SessionCall).
// - The daemon's op `session_tool` (session role): the call, answered with
//   its outcome when it ends within TOOL_REPLY_WAIT_MS, else `running`
//   (SessionToolResponseSchema), the outcome then told to the asking
//   conversation (DR-0018 §3.7's way).
//
// The hooks module bundles this file, so it imports nothing but valibot and
// the protocol files that import nothing else.
import * as v from "valibot";
import { LaunchFieldsSchema, LaunchInputSchema, SessionLaunchResponseSchema } from "./launch.ts";
import { jsonText, type Output, type Parsed, parseWith, strictObjectMessage } from "./parse.ts";

/** The first prompt of a session `continue`, `resume` or `restart` opens
 * when the call names none (kawaz 2026-12-11). */
export const SESSION_RESUMED_PROMPT = "process resumed";

/** The tool's ops. */
export const SessionOpSchema = v.picklist(["launch", "continue", "resume", "restart", "stop"]);
export type SessionOp = Output<typeof SessionOpSchema>;

const Launch = LaunchFieldsSchema.entries;
/** A session id: a lowercase uuid, as a launch's `resume`. */
const SidSchema = Launch.resume.wrapped;
const CwdSchema = Launch.cwd;
const PromptSchema = Launch.prompt.wrapped;

/** The names a model writes for the session's id or the like and the tool
 * has no field of: refused by name, so the model looks for the tool's own
 * (`session_id`). */
const FIELDS_THE_TOOL_LACKS = ["sid", "session", "sessionId", "id"];

/** A check that the call holds none of FIELDS_THE_TOOL_LACKS.
 *
 * Design rationale: not a strict object. The engine puts its own fields
 * beside a tool's input (the tool's name, the call's id, a subagent's id,
 * whatever it adds later), so a strict schema would refuse every call; the
 * names a model gets wrong are listed instead. */
const refusesFieldsTheToolLacks = v.rawCheck<Record<string, unknown>>(({ dataset, addIssue }) => {
  if (!dataset.typed) return;
  const field = FIELDS_THE_TOOL_LACKS.find((name) => name in dataset.value);
  if (field !== undefined) addIssue({ message: `${field}: session の tool に無い field` });
});

/** The tool's fields, one object for the model (DR-0018 §3.7: a top-level
 * `oneOf` / `anyOf` makes Claude Code drop the tool): the ops' fields
 * together, each op's own read by readSessionCall. */
export const SessionFieldsSchema = v.pipe(
  v.looseObject({}),
  refusesFieldsTheToolLacks,
  v.object({
    op: SessionOpSchema,
    cwd: v.optional(CwdSchema),
    model: Launch.model,
    effort: Launch.effort,
    name: Launch.name,
    prompt: Launch.prompt,
    session_id: v.optional(SidSchema),
  }),
);
export type SessionFields = Output<typeof SessionFieldsSchema>;

/** What an op's strict object says of a key: a field the op takes none of,
 * or one it needs that the call lacks. */
const NOT_FOR_THIS_OP = strictObjectMessage(
  "この op には書けない field",
  "この op に必要な field が無い",
);

const LaunchOpSchema = v.strictObject(
  {
    cwd: CwdSchema,
    model: Launch.model.wrapped,
    effort: Launch.effort,
    name: Launch.name,
    prompt: PromptSchema,
  },
  NOT_FOR_THIS_OP,
);
const ContinueOpSchema = v.strictObject({ cwd: CwdSchema, prompt: Launch.prompt }, NOT_FOR_THIS_OP);
const SidOpSchema = v.strictObject(
  { session_id: SidSchema, prompt: Launch.prompt },
  NOT_FOR_THIS_OP,
);
const StopOpSchema = v.strictObject({ session_id: SidSchema }, NOT_FOR_THIS_OP);

/** A call of the tool as the module asks the daemon it: `launch` the launch
 * it stands for (LaunchInputSchema), the others their target and the first
 * prompt, SESSION_RESUMED_PROMPT where the call named none. */
export const SessionCallSchema = v.variant("op", [
  v.object({ op: v.literal("launch"), launch: LaunchInputSchema }),
  v.object({ op: v.literal("continue"), cwd: CwdSchema, prompt: PromptSchema }),
  v.object({ op: v.literal("resume"), session_id: SidSchema, prompt: PromptSchema }),
  v.object({ op: v.literal("restart"), session_id: SidSchema, prompt: PromptSchema }),
  v.object({ op: v.literal("stop"), session_id: SidSchema }),
]);
export type SessionCall = Output<typeof SessionCallSchema>;

/** A call's fields read by its op's strict schema, so a field the op does not
 * take is refused by name. */
export function readSessionCall(fields: SessionFields): Parsed<SessionCall> {
  const { op, ...rest } = fields;
  switch (op) {
    case "launch": {
      const read = parseWith(LaunchOpSchema, rest);
      if (!read.ok) return read;
      const launch = parseWith(LaunchInputSchema, read.value);
      return launch.ok ? { ok: true, value: { op, launch: launch.value } } : launch;
    }
    case "continue": {
      const read = parseWith(ContinueOpSchema, rest);
      if (!read.ok) return read;
      const { cwd, prompt = SESSION_RESUMED_PROMPT } = read.value;
      return { ok: true, value: { op, cwd, prompt } };
    }
    case "resume":
    case "restart": {
      const read = parseWith(SidOpSchema, rest);
      if (!read.ok) return read;
      const { session_id, prompt = SESSION_RESUMED_PROMPT } = read.value;
      return { ok: true, value: { op, session_id, prompt } };
    }
    case "stop": {
      const read = parseWith(StopOpSchema, rest);
      return read.ok ? { ok: true, value: { op, session_id: read.value.session_id } } : read;
    }
  }
}

/** The launch a `continue` stands for: claude's `--continue` in `cwd`. */
export function continueLaunch(call: { readonly cwd: string; readonly prompt: string }): {
  cwd: string;
  continue: true;
  prompt: string;
} {
  return { cwd: call.cwd, continue: true, prompt: call.prompt };
}

/** What a call that ended came to, by its op:
 *
 * - `launch` / `continue` / `resume`: the launch command's outcome, as
 *   session_launch answers it (DR-0018 §3.4)
 * - `restart`: session_restart's (DR-0028 「restart」)
 * - `stop`: session_kill's (`terminated`, DR-0028) */
export const SessionToolResultSchema = v.variant("op", [
  v.object({
    op: v.picklist(["launch", "continue", "resume"]),
    session_id: SessionLaunchResponseSchema.entries.session_id,
    exit_code: SessionLaunchResponseSchema.entries.exit_code,
    stdout: SessionLaunchResponseSchema.entries.stdout,
    stderr: SessionLaunchResponseSchema.entries.stderr,
  }),
  v.object({
    op: v.literal("restart"),
    restarted: v.literal(true),
    session_id: SidSchema,
    exit_code: SessionLaunchResponseSchema.entries.exit_code,
    stdout: SessionLaunchResponseSchema.entries.stdout,
    stderr: SessionLaunchResponseSchema.entries.stderr,
  }),
  v.object({ op: v.literal("stop"), terminated: v.boolean() }),
]);
export type SessionToolResult = Output<typeof SessionToolResultSchema>;

/** The `session_tool` reply: the call's result when it ended within
 * TOOL_REPLY_WAIT_MS (`done`), or `running` when it had not, the result then
 * told to the asking conversation (`sessionOutcomeNotice`'s text). */
export const SessionToolResponseSchema = v.variant("outcome", [
  v.object({ ok: v.literal(true), outcome: v.literal("done"), result: SessionToolResultSchema }),
  v.object({ ok: v.literal(true), outcome: v.literal("running") }),
]);
export type SessionToolResponse = Output<typeof SessionToolResponseSchema>;
export const SessionToolResponseTextSchema = jsonText(SessionToolResponseSchema);

/** A result as the tool answers it: its fields but `op`, as JSON. */
export function sessionResultText(result: SessionToolResult): string {
  const { op: _op, ...fields } = result;
  return JSON.stringify(fields);
}

/** What a call's target is, in the texts that tell of it: the cwd of a
 * launch or a continue, the session of the others. */
export function sessionCallTarget(call: SessionCall): string {
  switch (call.op) {
    case "launch":
      return `cwd: ${call.launch.cwd}`;
    case "continue":
      return `cwd: ${call.cwd}`;
    case "resume":
    case "restart":
    case "stop":
      return `session_id: ${call.session_id}`;
  }
}

/** What a refused or failed call means for the caller, in the words the tool
 * and the late notice both say. The daemon checks every reason to refuse
 * before it stops or starts anything (DR-0028), so a refusal is "nothing
 * done", except `internal` (an op that threw) and, for a restart,
 * `launch_command_unavailable`, which comes after the stop. */
export function sessionErrorText(
  op: SessionOp,
  error: { readonly code: string; readonly msg: string },
): { readonly done: "nothing" | "unknown" | "stopped"; readonly text: string } {
  if (error.code === "internal") {
    return { done: "unknown", text: `${op} が何をしたか確かめられなかった: ${error.msg}` };
  }
  if (op === "restart" && error.code === "launch_command_unavailable") {
    return {
      done: "stopped",
      text: `restart はセッションを止めたが、起動コマンドを実行できず開き直していない (${error.code}): ${error.msg}`,
    };
  }
  const nothing =
    op === "stop" ? "止めていない" : op === "restart" ? "止めも開きもしていない" : "起動していない";
  return {
    done: "nothing",
    text: `ccmsg の daemon が ${op} を断ったので、${nothing} (${error.code}): ${error.msg}`,
  };
}

/** The text a call that was answered `running` is told by once it ends
 * (DR-0018 §3.7): its result as the tool would have answered it, or why it
 * failed. */
export function sessionOutcomeNotice(
  call: SessionCall,
  outcome:
    | { readonly ok: true; readonly result: SessionToolResult }
    | { readonly ok: false; readonly code: string; readonly msg: string },
): string {
  const head = `ccmsg の session の ${call.op} (${sessionCallTarget(call)}) が終わった`;
  if (outcome.ok) return `${head}: ${sessionResultText(outcome.result)}`;
  const failed = sessionErrorText(call.op, outcome);
  return `${head}: ${failed.text}${failed.done === "unknown" ? "。`peers` で確かめる" : ""}`;
}
