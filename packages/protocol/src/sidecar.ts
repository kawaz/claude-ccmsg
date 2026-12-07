// The daemon's requests to a session's hooks module and the module's replies
// (DR-0035 §3), as schemas (DR-0038).
//
// The daemon writes each request on the module's pipe (DR-0071), inside a
// `module_request` push; to a run of a module from before that, it writes
// the request as one line to the run's sidecar socket, and the sidecar copies
// the line to the module unread. The module answers every request it can
// name (one with an `id`) with one reply, which it hands the daemon as a
// SidecarReplyRequest on its pipe (a module from before it: over `POST /op`,
// DR-0046). A request names an operation (`op`), so what the module can be
// asked grows by adding ops, not by changing the request.
//
// The hooks module bundles this file, so it imports nothing but valibot,
// parse.ts and request-override.ts.
import * as v from "valibot";
import { jsonText, type Parsed, parseWith, type Output } from "./parse.ts";
import {
  RequestOverrideFieldSchema,
  RequestOverrideSchema,
  RequestOverrideStateSchema,
} from "./request-override.ts";

/** The version of the request line. A module reads a line of this version
 * only. */
export const SIDECAR_REQUEST_VERSION = 1;

/** What a request and its reply are matched by: unique per request. */
export const SidecarRequestIdSchema = v.pipe(v.string(), v.nonEmpty("an id is not empty"));

// --- the run ---------------------------------------------------------------

/** What tells one run of a session from another (two harness processes of one
 * session, a resume started twice). The hooks module draws it when it is
 * loaded, which is when the run starts, and keeps it for the run's life: a
 * sidecar started again and a sidecar under a new session id (/clear,
 * /resume) name the same run. The sidecar's socket is named after it
 * (`<sid>.<run id>.sock`), and the sidecar names it to the daemon
 * (sidecar_hello). Lowercase letters and digits, so it can sit in a file name,
 * and at most 16 of them, so the socket's name stays short. */
export const SIDECAR_RUN_ID_MAX = 16;
export const SidecarRunIdSchema = v.pipe(
  v.string(),
  v.regex(/^[0-9a-z]+$/, "a run id is lowercase letters and digits"),
  v.maxLength(SIDECAR_RUN_ID_MAX, `a run id is at most ${String(SIDECAR_RUN_ID_MAX)} characters`),
);

/** A run id for a run started at `startedAt` (epoch ms): the start in base 36,
 * then digits of `random` (in [0, 1)), so two runs of a session loaded in the
 * same millisecond still differ. */
export function sidecarRunId(startedAt: number, random: number): string {
  const digits = Math.floor(random * 36 ** 8)
    .toString(36)
    .padStart(8, "0");
  return `${Math.floor(startedAt).toString(36)}${digits}`.slice(0, SIDECAR_RUN_ID_MAX);
}

// --- prompt.send -----------------------------------------------------------

/** How a prompt.send's text goes into the session (DR-0035 §3): `bash` runs
 * it as the person's bash mode command (`! <text>` typed in the composer),
 * whose output enters the conversation. Absent for the person's prompt. */
export const PromptSendModeSchema = v.picklist(["bash"]);
export type PromptSendMode = Output<typeof PromptSendModeSchema>;

/** `prompt.send`: put `text` into the session as the person's own prompt —
 * fill the composer, press Enter on the session's terminal, and keep the
 * person's half-typed draft (DR-0035 §1, §5). The text is taken verbatim and
 * must hold something other than whitespace. `override` is the one-shot
 * override of the turn the prompt starts or joins (DR-0041 §4), absent for
 * none; a bash mode command carries none (`mode`). `mode` is how the text
 * goes in (PromptSendModeSchema). Fields beside these are left out rather
 * than refused. */
export const PromptSendArgsSchema = v.object({
  text: v.pipe(
    v.string(),
    v.check((text) => text.trim() !== "", "text holds something other than whitespace"),
  ),
  override: v.optional(RequestOverrideSchema),
  mode: v.optional(PromptSendModeSchema),
});
export type PromptSendArgs = Output<typeof PromptSendArgsSchema>;

/** The reasons a session's hooks module gives for a prompt.send it could not
 * put in (the wire's UserPromptReason, but for `no_module`, which is the
 * daemon's own conclusion).
 *
 * - `dialog`: a dialog holds the keys, so the composer refused the text
 * - `no_composer`: the session draws no composer (headless)
 * - `refused`: another plugin's hook kept the text out of the composer
 * - `no_terminal`: the run has no hyoui terminal to send Enter to
 * - `not_submitted`: Enter did not submit the text; the composer was put back
 *   to what the person had typed
 * - `enter_failed`: sending the keys to the terminal failed — Enter, or for a
 *   bash mode command the `!` that switches the composer to bash mode, which
 *   was not seen to switch it — and the text never left the composer; the
 *   composer was put back as for `not_submitted`
 * - `session_changed`: the run moved to another session id (/clear, /resume)
 *   before Enter, so the text was not put in */
export const UserPromptModuleReasonSchema = v.picklist([
  "dialog",
  "no_composer",
  "refused",
  "no_terminal",
  "not_submitted",
  "enter_failed",
  "session_changed",
]);
export type UserPromptModuleReason = Output<typeof UserPromptModuleReasonSchema>;

/** What a `prompt.send` that ran says. `accepted` means the harness's
 * `prompt.submit` of the filled text from the composer went through: the
 * prompt is in the session, or queued behind the running turn. For a bash
 * mode command, which raises no prompt.submit, it means Enter took the command
 * out of the composer (`prompt.change` with `origin.kind: "clear"`): the
 * command runs, or is queued behind the running turn. `unconfirmed`
 * is the module not knowing: Enter went out but no such submit came and the
 * composer no longer holds the text, or the
 * session changed its id (/clear, /resume) after Enter, or after the fill with
 * the composer no longer holding the text. */
export const PromptSendResultSchema = v.variant("outcome", [
  v.object({ outcome: v.literal("accepted") }),
  v.object({ outcome: v.literal("not_delivered"), reason: UserPromptModuleReasonSchema }),
  v.object({ outcome: v.literal("unconfirmed") }),
]);
export type PromptSendResult = Output<typeof PromptSendResultSchema>;

// --- describe --------------------------------------------------------------

/** The args of an op that takes none: `{}`, and a key in it or an array is
 * refused, so a caller that means more learns that this module does not do
 * it. An object schema takes an array for an object with no keys, so the
 * array is refused before it. */
const NoArgsSchema = v.pipe(
  v.unknown(),
  v.check((args) => !Array.isArray(args), "args is an object, not an array"),
  v.strictObject({}),
);

/** `describe`: what the module can be asked. It takes no arguments. */
export const DescribeArgsSchema = NoArgsSchema;
export type DescribeArgs = Output<typeof DescribeArgsSchema>;

export const DescribeResultSchema = v.object({
  /** The request versions (`v`) the module reads. */
  v: v.array(v.number()),
  /** The ops the module runs, `describe` included. */
  ops: v.array(v.string()),
  /** The ccmsg version of the plugin the module was loaded from; absent when
   * the module could not tell. */
  version: v.optional(v.string()),
});
export type DescribeResult = Output<typeof DescribeResultSchema>;

// --- session.facts ---------------------------------------------------------

/** A moment, in epoch milliseconds as the module's clock (`$.clock.now()`)
 * reads it. */
const EpochMsSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(1));

/** The session's context window as Claude Code itself uses it
 * (`$.session.usage().context`, `session.measure`): `window` is the window of
 * the model the session runs now, environment overrides included; `tokens`
 * the input the last response of the live window was answered over (absent
 * before the first response and right after a compaction). `at` is when the
 * module read them. */
export const SessionFactsContextSchema = v.object({
  window: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  tokens: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  at: EpochMsSchema,
});
export type SessionFactsContext = Output<typeof SessionFactsContextSchema>;

/** Whether the session's main thread is answering a turn now, from Claude
 * Code's own turn start and end (`turn.start` / `turn.complete`), and since
 * when. `idle` from the session's start until its first turn. */
export const SessionTurnStateSchema = v.picklist(["responding", "idle"]);
export const SessionFactsTurnSchema = v.object({
  state: SessionTurnStateSchema,
  since: EpochMsSchema,
});
export type SessionFactsTurn = Output<typeof SessionFactsTurnSchema>;

/** A subagent or teammate of the session whose loop is running a turn now
 * (between its `turn.start` and `turn.complete`), which is when a message can
 * be added to its conversation (DR-0039 §6): its id (`agentId`), the task's
 * description and the agent type as `$.agent.list()` gives them, and when
 * the turn started — absent when the module did not see it start (one
 * already running when the module was loaded). */
export const SessionFactsSubagentSchema = v.object({
  id: v.pipe(v.string(), v.nonEmpty()),
  description: v.optional(v.string()),
  type: v.optional(v.string()),
  since: v.optional(EpochMsSchema),
});
export type SessionFactsSubagent = Output<typeof SessionFactsSubagentSchema>;

/** What a session's hooks module knows of its session through Claude Code
 * itself (DR-0035 §3), and the transcript cannot tell, or tells late: the
 * model as the session names it (`$.session.model()`, a launch-time `[1m]`
 * kept), the effort, the context window and its fill, and whether its main
 * thread is answering a turn. The module sends the whole of it each time a
 * part moves, so the facts the daemon holds are replaced, never merged; `at`
 * is when the module put them together, and facts older than the ones held
 * are dropped.
 * A part the module does not know yet is absent. */
export const SessionFactsSchema = v.object({
  at: EpochMsSchema,
  model: v.optional(v.pipe(v.string(), v.nonEmpty())),
  /** The effort the latest main-thread turn ran at (`low` ... `max`, as
   * Claude Code names it), known from the first turn's end. */
  effort: v.optional(v.pipe(v.string(), v.nonEmpty())),
  context: v.optional(SessionFactsContextSchema),
  turn: v.optional(SessionFactsTurnSchema),
  /** The subagents running a turn now, in no particular order; absent until
   * the module has read them. */
  subagents: v.optional(v.array(SessionFactsSubagentSchema)),
  /** The model and the effort the overrides put on the main thread's
   * requests (DR-0041 §5): the session override over the session's own
   * values, and the one-shot override. Absent from a module without the
   * overrides. `model` and `effort` above stay the session's own. */
  request_override: v.optional(RequestOverrideStateSchema),
});
export type SessionFacts = Output<typeof SessionFactsSchema>;

/** `session.facts`: the module's facts as they are now. The daemon asks it
 * when a run's sidecar names the run, which is when a daemon that started
 * after the module has none of what the module sent before. It takes no
 * arguments. */
export const SessionFactsArgsSchema = NoArgsSchema;

// --- agent.append ----------------------------------------------------------

const AgentIdSchema = v.pipe(v.string(), v.nonEmpty("an agent id is not empty"));
const AgentTextSchema = v.pipe(
  v.string(),
  v.check((text) => text.trim() !== "", "text holds something other than whitespace"),
);

/** `agent.append` (DR-0039 §6): add what a person wrote (`user_message`) to
 * the conversation of the session's subagent `agentId` while its loop runs,
 * as context its next request carries; the module marks the text as the
 * person's. `text` must hold something other than whitespace. */
export const AgentAppendArgsSchema = v.object({
  agentId: AgentIdSchema,
  text: AgentTextSchema,
});
export type AgentAppendArgs = Output<typeof AgentAppendArgsSchema>;

/** The line the module puts above what `agent.append` adds, which marks the
 * text as the person's, written through ccmsg (DR-0039 §6). The subagent's
 * transcript keeps the added text as one `isMeta` user row of a plugin's
 * origin whose text block starts with this line and a newline; the webui's
 * Timeline reads such a row as the person's words. */
export const AGENT_APPEND_MARK = "ユーザから (ccmsg 経由):";

/** Why an agent.append was not added.
 *
 * - `not_running`: no loop of that id runs now (the subagent ended, or there
 *   is no such id; Claude Code does not tell the two apart)
 * - `refused`: the append was refused for another reason (a hook above) */
export const AgentAppendReasonSchema = v.picklist(["not_running", "refused"]);
export type AgentAppendReason = Output<typeof AgentAppendReasonSchema>;

export const AgentAppendResultSchema = v.variant("outcome", [
  v.object({ outcome: v.literal("appended") }),
  v.object({ outcome: v.literal("not_delivered"), reason: AgentAppendReasonSchema }),
]);
export type AgentAppendResult = Output<typeof AgentAppendResultSchema>;

// --- notice.append ---------------------------------------------------------

/** `notice.append` (DR-0066 §7): add a response of an agy conversation into
 * the session's conversation, the main one or the subagent / teammate
 * `agentId`'s, with `$.session.append`: `mark` (`agyid:<agyid> から:`, the
 * daemon's spelling) as the first line, `text` below it. An agent whose loop
 * does not run (a waiting teammate, an ended subagent) refuses the append;
 * the module then keeps the text and appends it at that agent's next
 * `turn.start`, which the daemon's wake that follows starts (K15). */
export const NoticeAppendArgsSchema = v.object({
  agentId: v.optional(AgentIdSchema),
  mark: v.pipe(v.string(), v.nonEmpty("a mark is not empty")),
  text: AgentTextSchema,
});
export type NoticeAppendArgs = Output<typeof NoticeAppendArgsSchema>;

/** What a notice.append came to: `appended`, or not, why as agent.append's
 * (`not_running`: kept for the agent's next turn.start). */
export const NoticeAppendResultSchema = AgentAppendResultSchema;
export type NoticeAppendResult = Output<typeof NoticeAppendResultSchema>;

// --- agent.send ------------------------------------------------------------

/** `agent.send` (DR-0039 §3): send what the session `from` sent with `send`
 * to the session's subagent or teammate `agentId` with `$.session.send`,
 * which reaches it whether its loop runs, waits or has ended: a waiting
 * teammate wakes, an ended subagent is resumed from its transcript, and a
 * running one reads it after its current request or turn. The module marks
 * the text as from that session. `text` must hold something other than
 * whitespace. */
export const AgentSendArgsSchema = v.object({
  agentId: AgentIdSchema,
  from: v.pipe(v.string(), v.nonEmpty("a sender is not empty")),
  text: AgentTextSchema,
});
export type AgentSendArgs = Output<typeof AgentSendArgsSchema>;

/** Why an agent.send was not delivered.
 *
 * - `no_agent`: the session has no agent of that id (Claude Code found no
 *   transcript to resume it from): a wrong id, or another session's agent
 * - `refused`: Claude Code did not deliver it for another reason (a hook's
 *   refusal, the recipient refusing), or the call rejected */
export const AgentSendReasonSchema = v.picklist(["no_agent", "refused"]);
export type AgentSendReason = Output<typeof AgentSendReasonSchema>;

/** What an agent.send came to: `delivered` once the message is in the
 * agent's inbox (not that it was read), or `not_delivered` with the reason
 * and, in `message`, what Claude Code said, for the daemon's log. */
export const AgentSendResultSchema = v.variant("outcome", [
  v.object({ outcome: v.literal("delivered") }),
  v.object({
    outcome: v.literal("not_delivered"),
    reason: AgentSendReasonSchema,
    message: v.string(),
  }),
]);
export type AgentSendResult = Output<typeof AgentSendResultSchema>;

// --- agent.wake ------------------------------------------------------------

/** The whole text of a wake: no content, and no mark of a sender. What the
 * woken conversation reads is what was added to it before (DR-0066 §7). */
export const EMPTY_WAKE_TEXT = ".";

/** `agent.wake` (DR-0066 §7): start the next turn of the session's subagent
 * or teammate `agentId` with `$.session.send` of EMPTY_WAKE_TEXT as it is,
 * reaching it as agent.send's text does whether its loop runs, waits or has
 * ended. */
export const AgentWakeArgsSchema = v.object({ agentId: AgentIdSchema });
export type AgentWakeArgs = Output<typeof AgentWakeArgsSchema>;

/** What an agent.wake came to, as agent.send's. */
export const AgentWakeResultSchema = AgentSendResultSchema;
export type AgentWakeResult = Output<typeof AgentWakeResultSchema>;

// --- request.override ------------------------------------------------------

/** `request.override` (DR-0041 §3): the session override of the session's
 * main-thread requests, whole (`{}` is none). The daemon holds it and sends it
 * again to a run that names itself; the module updates the one-shot
 * override's fields it changes too. `clear_once` names the fields a person's
 * change named (DR-0041 §6.5): the module takes them out of the one-shot
 * override as well, even where the session override's value stays, so a
 * field cleared to the session's own value is that from the next request.
 * Absent when the daemon sends the override again to a run that names
 * itself. */
export const RequestOverrideArgsSchema = v.object({
  ...RequestOverrideSchema.entries,
  clear_once: v.optional(v.array(RequestOverrideFieldSchema)),
});
export type RequestOverrideArgs = Output<typeof RequestOverrideArgsSchema>;

export const RequestOverrideResultSchema = v.object({ outcome: v.literal("applied") });
export type RequestOverrideResult = Output<typeof RequestOverrideResultSchema>;

// --- turn.abort ------------------------------------------------------------

/** `turn.abort` (DR-0044 §1): stop the turn the session's main loop is
 * running now with `$.turn.abort` on the id its `turn.start` carried. A
 * subagent's or teammate's turn is not stopped. It takes no arguments. */
export const TurnAbortArgsSchema = NoArgsSchema;
export type TurnAbortArgs = Output<typeof TurnAbortArgsSchema>;

/** What a `turn.abort` came to: `aborted` (`$.turn.abort` resolved),
 * `no_turn` (the main loop runs no turn the module knows of, so nothing was
 * asked of the engine), or `refused` (`$.turn.abort` rejected; `message` is
 * what it said). */
export const TurnAbortResultSchema = v.variant("outcome", [
  v.object({ outcome: v.literal("aborted") }),
  v.object({ outcome: v.literal("no_turn") }),
  v.object({ outcome: v.literal("refused"), message: v.string() }),
]);
export type TurnAbortResult = Output<typeof TurnAbortResultSchema>;

// --- session.rename --------------------------------------------------------

/** `session.rename` (DR-0047): give the session the name `name` with the
 * built-in `/rename`, run by `$.command.run`. The daemon has checked the name
 * (trimmed, not empty, no control characters). */
export const SessionRenameArgsSchema = v.object({
  name: v.pipe(v.string(), v.nonEmpty("a name is not empty")),
});
export type SessionRenameArgs = Output<typeof SessionRenameArgsSchema>;

/** What a `session.rename` came to: `renamed` (`$.command.run` resolved),
 * `queued` (the main loop runs a turn, or the run did not end within the
 * module's wait: the engine runs `/rename` once the session is idle), or
 * `refused` (`$.command.run` rejected; `message` is what it said). */
export const SessionRenameResultSchema = v.variant("outcome", [
  v.object({ outcome: v.literal("renamed") }),
  v.object({ outcome: v.literal("queued") }),
  v.object({ outcome: v.literal("refused"), message: v.string() }),
]);
export type SessionRenameResult = Output<typeof SessionRenameResultSchema>;

// --- fork.ask / fork.stop --------------------------------------------------

/** The effort levels a fork's requests can be asked at (the engine's
 * ModelEffort). */
export const ForkEffortSchema = v.picklist(["low", "medium", "high", "xhigh", "max"]);
export type ForkEffort = Output<typeof ForkEffortSchema>;

/** The description the module starts a btw's fork under: what the session
 * lists the fork by (`$.agent.list()`, the `subagents/agent-<id>.meta.json`
 * Claude Code writes), and how a btw's fork is told from the session's other
 * agents. */
export const FORK_DESCRIPTION = "ccmsg btw";

/** A key the daemon gives one fork it asks for, which `fork.stop` names it
 * by: the fork's agent id is the module's alone. */
export const ForkKeySchema = v.pipe(v.string(), v.nonEmpty("a fork key is not empty"));

/** `fork.ask` (DR-0060 §2): answer `prompt` with a fork of the main
 * conversation (`$.agent.spawn({ subagentType: "fork" })`), a subagent that
 * starts from the session's conversation, tools and model, and whose report
 * the module takes so nothing reaches the conversation. It runs on the
 * session's model and effort: a fork takes neither (2.1.330). `prompt` holds
 * something other than whitespace. The reply comes once the fork ended. */
export const ForkAskArgsSchema = v.object({
  key: ForkKeySchema,
  prompt: v.pipe(
    v.string(),
    v.check((text) => text.trim() !== "", "prompt holds something other than whitespace"),
  ),
});
export type ForkAskArgs = Output<typeof ForkAskArgsSchema>;

const TokenCountSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

/** What a fork cost: its turn's requests summed, as the engine's
 * `turn.complete` says (a fork that ran tools made more than one request, and
 * each read the session's prompt cache again). `cache_read_input_tokens` is
 * how much of the prompt cache the fork read. */
export const ForkUsageSchema = v.object({
  input_tokens: TokenCountSchema,
  output_tokens: TokenCountSchema,
  cache_read_input_tokens: TokenCountSchema,
  cache_creation_input_tokens: TokenCountSchema,
});
export type ForkUsage = Output<typeof ForkUsageSchema>;

/** Why a fork gave no answer:
 *
 * - `old_engine`: this Claude Code forks no subagent for a plugin (before
 *   2.1.330); `message` is the version it says it is
 * - `denied`: the spawn was refused (a hook's or the engine's own reason, in
 *   `message`: past a limit, a Stop)
 * - `not_ready`: the main conversation was compacted or cleared and has sent
 *   no request since; a fork then wrote the prompt cache anew and had the
 *   session's instructions put after its prompt, which it could lose
 *   (2026-11-23-btw-via-agent-fork §8), so none is started
 * - `failed`: the fork's run failed (`message` is what it had written, when
 *   anything)
 * - `stopped`: the fork's run was stopped (by `fork.stop`, or in the session)
 * - `empty`: the run ended with no text */
export const ForkReasonSchema = v.picklist([
  "old_engine",
  "denied",
  "not_ready",
  "failed",
  "stopped",
  "empty",
]);
export type ForkReason = Output<typeof ForkReasonSchema>;

/** What a `fork.ask` came to: the fork's answer, or why it gave none. `usage`
 * and `effort` are what its turn cost and what its first request went at,
 * absent where the engine said nothing of them. */
export const ForkAskResultSchema = v.variant("outcome", [
  v.object({
    outcome: v.literal("answered"),
    text: v.string(),
    usage: v.optional(ForkUsageSchema),
    effort: v.optional(ForkEffortSchema),
  }),
  v.object({
    outcome: v.literal("not_answered"),
    reason: ForkReasonSchema,
    message: v.optional(v.string()),
    usage: v.optional(ForkUsageSchema),
    effort: v.optional(ForkEffortSchema),
  }),
]);
export type ForkAskResult = Output<typeof ForkAskResultSchema>;

/** `fork.stop`: stop the fork the daemon asked under `key`, as the TaskStop
 * tool stops a background agent. Its `fork.ask` is answered `stopped` once
 * the run ended. */
export const ForkStopArgsSchema = v.object({ key: ForkKeySchema });
export type ForkStopArgs = Output<typeof ForkStopArgsSchema>;

/** What a `fork.stop` came to: `stopped`, `not_running` (no fork of this load
 * runs under the key: it ended, or never started), or `refused` (the stop
 * was refused; `message` says why). */
export const ForkStopResultSchema = v.variant("outcome", [
  v.object({ outcome: v.literal("stopped") }),
  v.object({ outcome: v.literal("not_running") }),
  v.object({ outcome: v.literal("refused"), message: v.string() }),
]);
export type ForkStopResult = Output<typeof ForkStopResultSchema>;

// --- the ops ---------------------------------------------------------------

/** Each op's arguments and result. */
export const SIDECAR_OPS = {
  describe: { args: DescribeArgsSchema, result: DescribeResultSchema },
  "prompt.send": { args: PromptSendArgsSchema, result: PromptSendResultSchema },
  "session.facts": { args: SessionFactsArgsSchema, result: SessionFactsSchema },
  "agent.append": { args: AgentAppendArgsSchema, result: AgentAppendResultSchema },
  "agent.send": { args: AgentSendArgsSchema, result: AgentSendResultSchema },
  "agent.wake": { args: AgentWakeArgsSchema, result: AgentWakeResultSchema },
  "notice.append": { args: NoticeAppendArgsSchema, result: NoticeAppendResultSchema },
  "request.override": { args: RequestOverrideArgsSchema, result: RequestOverrideResultSchema },
  "turn.abort": { args: TurnAbortArgsSchema, result: TurnAbortResultSchema },
  "session.rename": { args: SessionRenameArgsSchema, result: SessionRenameResultSchema },
  "fork.ask": { args: ForkAskArgsSchema, result: ForkAskResultSchema },
  "fork.stop": { args: ForkStopArgsSchema, result: ForkStopResultSchema },
} as const;
export type SidecarOp = keyof typeof SIDECAR_OPS;
export type SidecarArgs<Op extends SidecarOp> = Output<(typeof SIDECAR_OPS)[Op]["args"]>;
export type SidecarResult<Op extends SidecarOp> = Output<(typeof SIDECAR_OPS)[Op]["result"]>;

/** The ops, in the order describe lists them. */
export const SIDECAR_OP_NAMES = [
  "describe",
  "prompt.send",
  "session.facts",
  "agent.append",
  "agent.send",
  "agent.wake",
  "notice.append",
  "request.override",
  "turn.abort",
  "session.rename",
  "fork.ask",
  "fork.stop",
] as const satisfies readonly SidecarOp[];

/** The schema of a request of `op` with args read by `args`. */
type RequestSchema<
  Op extends SidecarOp,
  A extends (typeof SIDECAR_OPS)[Op]["args"],
> = v.ObjectSchema<
  {
    readonly v: v.LiteralSchema<typeof SIDECAR_REQUEST_VERSION, undefined>;
    readonly op: v.LiteralSchema<Op, undefined>;
    readonly id: typeof SidecarRequestIdSchema;
    readonly args: A;
  },
  undefined
>;

function requestSchema<const Op extends SidecarOp, A extends (typeof SIDECAR_OPS)[Op]["args"]>(
  op: Op,
  args: A,
): RequestSchema<Op, A> {
  return v.object({
    v: v.literal(SIDECAR_REQUEST_VERSION),
    op: v.literal(op),
    id: SidecarRequestIdSchema,
    args,
  });
}

/** One request to a session's hooks module. `id` is what the reply names;
 * `args` is the op's own object. */
export const SidecarRequestSchema = v.variant("op", [
  requestSchema("describe", SIDECAR_OPS.describe.args),
  requestSchema("prompt.send", SIDECAR_OPS["prompt.send"].args),
  requestSchema("session.facts", SIDECAR_OPS["session.facts"].args),
  requestSchema("agent.append", SIDECAR_OPS["agent.append"].args),
  requestSchema("agent.send", SIDECAR_OPS["agent.send"].args),
  requestSchema("agent.wake", SIDECAR_OPS["agent.wake"].args),
  requestSchema("notice.append", SIDECAR_OPS["notice.append"].args),
  requestSchema("request.override", SIDECAR_OPS["request.override"].args),
  requestSchema("turn.abort", SIDECAR_OPS["turn.abort"].args),
  requestSchema("session.rename", SIDECAR_OPS["session.rename"].args),
  requestSchema("fork.ask", SIDECAR_OPS["fork.ask"].args),
  requestSchema("fork.stop", SIDECAR_OPS["fork.stop"].args),
]);
export type SidecarRequest = Output<typeof SidecarRequestSchema>;
export type SidecarRequestOf<Op extends SidecarOp> = Extract<SidecarRequest, { op: Op }>;

// --- a request on the module's pipe ------------------------------------------

/** A request to a session's hooks module as the daemon writes it on the
 * module's pipe (DR-0071 §6 stage 4, Q2): the request (SidecarRequestSchema),
 * unchanged, inside a push of the wire, with the session it is to: the id
 * the run was named under on that pipe when the daemon wrote it. Only a run
 * whose name says it takes requests on its pipe (`module_hello`'s
 * `takes_requests`) is written to this way. The module answers it as any
 * request, with sidecar_reply, on the same pipe. */
export const MODULE_REQUEST_EVENT = "module_request";
export const ModuleRequestEventSchema = v.object({
  ev: v.literal(MODULE_REQUEST_EVENT),
  sid: v.string(),
  request: SidecarRequestSchema,
});
export type ModuleRequestEvent = Output<typeof ModuleRequestEventSchema>;

/** A `module_request` push as the module reads it first: the request is
 * read on its own (SidecarRequestSchema), so one the module does not run is
 * told apart from a line that is not a request at all. */
export const ModuleRequestEnvelopeSchema = v.object({
  ev: v.literal(MODULE_REQUEST_EVENT),
  sid: v.string(),
  request: v.unknown(),
});

// --- replies ---------------------------------------------------------------

/** Why a module could not finish an op, as opposed to an op that ran and
 * reports how it went inside its `result`: `internal`, the op started and
 * failed, and what it changed is unknown. */
export const SidecarErrorCodeSchema = v.picklist(["internal"]);
export type SidecarErrorCode = Output<typeof SidecarErrorCodeSchema>;

export const SidecarErrorSchema = v.object({
  code: SidecarErrorCodeSchema,
  message: v.string(),
});
export type SidecarError = Output<typeof SidecarErrorSchema>;

const FailedReplySchema = v.object({
  id: SidecarRequestIdSchema,
  ok: v.literal(false),
  error: SidecarErrorSchema,
});
export type FailedSidecarReply = Output<typeof FailedReplySchema>;

/** The schema of a reply whose result `R` reads. */
export type SidecarReplySchemaOf<R extends v.GenericSchema> = v.VariantSchema<
  "ok",
  [
    v.ObjectSchema<
      {
        readonly id: typeof SidecarRequestIdSchema;
        readonly ok: v.LiteralSchema<true, undefined>;
        readonly result: R;
      },
      undefined
    >,
    typeof FailedReplySchema,
  ],
  undefined
>;

/** A reply to one request of an op whose result is read by `result`. */
export function sidecarReplySchema<R extends v.GenericSchema>(result: R): SidecarReplySchemaOf<R> {
  return v.variant("ok", [
    v.object({ id: SidecarRequestIdSchema, ok: v.literal(true), result }),
    FailedReplySchema,
  ]);
}

/** A reply as it travels: from the module, on its pipe (DR-0071), or over
 * `POST /op` (DR-0046) from a module of an earlier build, to the daemon. Its
 * `result` is the op's, and which op a reply answers is known only to
 * whoever sent the request, so the result is read there, by the op's schema
 * (`SIDECAR_OPS[op].result`), and not on the way. That keeps a result
 * of a shape one side does not know (another ccmsg version) an answer the
 * asker can act on at once, rather than a reply refused in transit and waited
 * for in vain. */
export const SidecarReplySchema = sidecarReplySchema(v.unknown());
export type SidecarReply = Output<typeof SidecarReplySchema>;

/** The reply to a request of `Op`, with its result read. */
export type SidecarReplyOf<Op extends SidecarOp> =
  | { id: string; ok: true; result: SidecarResult<Op> }
  | FailedSidecarReply;

// --- reading a request line -------------------------------------------------

const SidecarRequestLineSchema = jsonText(SidecarRequestSchema);

/** Read one request line, once: a request of this version, of an op the
 * module runs, with that op's args. A line that is not one is a failure, and
 * nothing more is read from it: the module answers it with nothing, and the
 * daemon, getting no reply, takes the request as unconfirmed at its
 * deadline. */
export function readSidecarRequest(line: string): Parsed<SidecarRequest> {
  return parseWith(SidecarRequestLineSchema, line);
}
