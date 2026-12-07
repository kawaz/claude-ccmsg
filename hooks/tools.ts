// An agent uses ccmsg through six tools the module registers at
// session.start (DR-0039 §3): `send` (to other sessions, named by any of
// their id, directory, name and process, in any config home), `say` (to the
// person, by voice and in the webui), `peers` (who `send` can reach),
// `launch` (start a session through ccmsg's launch command, DR-0018 §3.7),
// `permit` (ask the person for permission after the auto mode classifier
// stopped an action, DR-0040) and `comment_reply` (answer a comment of the
// person's, DR-0062 §5). Each is answered here without `next`: `send`,
// `peers`, `launch` and `comment_reply` by asking the daemon on the module's
// pipe as the session (module-pipe.ts, DR-0071 §6 stage 3), `permit` through
// `ccmsg sidecar permit`, the result always a text the model reads. `say`
// is the daemon's to speak: it finds the call in the rows the module pushes
// (DR-0045 §6), so the tool only reads the input. SendMessage is left to the
// harness.
import * as v from "valibot";
import {
  CommentReplyResponseTextSchema,
  CommentReplyToolInputSchema,
  commentReplyRecordedText,
} from "@ccmsg/protocol/comment-reply";
import {
  LaunchInputSchema,
  LaunchFieldsSchema,
  LaunchToolResponseTextSchema,
  launchErrorText,
} from "@ccmsg/protocol/launch";
import { errorText, parseWith } from "@ccmsg/protocol/parse";
import {
  PeerListResponseTextSchema,
  PeersToolInputSchema,
  RefusalTextSchema,
  SayToolInputSchema,
  SendMessageResponseTextSchema,
  SendToolInputSchema,
} from "@ccmsg/protocol/peer-tools";
import { peersText, sendResultText, UNCONFIRMED_ADVICE } from "@ccmsg/protocol/peer-tools-text";
import {
  PERMIT_REQUESTED_TEXT,
  PERMIT_VOICE_REQUIRED,
  PERMIT_VOICE_TOO_LONG,
  PermitRequestResponseTextSchema,
  PermitToolInputSchema,
} from "@ccmsg/protocol/permit-request";
import { type AgyToolState, agyTool, registerAgyTool } from "./agy.ts";
import type { Engine, On } from "./engine.ts";
import { type ForkState, isBtwFork } from "./fork-ask.ts";
import {
  type PipeOpOutcome,
  type PipeRequest,
  type PipeState,
  pipeOp,
  whenNamed,
} from "./module-pipe.ts";
import type { LifecycleState } from "./session-lifecycle.ts";
import {
  COMMENT_REPLY_DESCRIPTION,
  LAUNCH_DESCRIPTION,
  PEERS_DESCRIPTION,
  PERMIT_DESCRIPTION,
  SAY_DESCRIPTION,
  SEND_DESCRIPTION,
} from "./tool-descriptions.ts";
import { toolInputSchemas } from "./tool-input-schemas.ts" with { type: "macro" };

/** `permit` budget: the process, a daemon it may have to start (its connect
 * retries, about 10 s), and the daemon reading the attachments. */
export const PERMIT_TIMEOUT_MS = 30_000;

/** The tools' input schemas for the model, derived from the schemas their
 * handlers read the inputs with when the module is bundled (a macro). */
const TOOL_INPUT_SCHEMAS = toolInputSchemas();

/** Register the tools. Deferred, each with its use in its description
 * (tool-descriptions.ts): an agent reads it once it loads the tool with
 * ToolSearch, and none of it is in the context of one that does not (DR-0039
 * §3, "mods の tool の作り方"). Subagents and teammates see them too. A
 * registration that fails is logged; the session goes on without that tool. */
async function registerTools($: Engine, state: AgyToolState & PipeState): Promise<void> {
  const registered = await Promise.allSettled([
    $.tool.register({
      name: "send",
      description: SEND_DESCRIPTION,
      inputSchema: TOOL_INPUT_SCHEMAS.send,
      isDeferred: true,
    }),
    $.tool.register({
      name: "say",
      description: SAY_DESCRIPTION,
      inputSchema: TOOL_INPUT_SCHEMAS.say,
      isDeferred: true,
    }),
    $.tool.register({
      name: "peers",
      description: PEERS_DESCRIPTION,
      inputSchema: TOOL_INPUT_SCHEMAS.peers,
      isDeferred: true,
    }),
    $.tool.register({
      name: "launch",
      description: LAUNCH_DESCRIPTION,
      inputSchema: TOOL_INPUT_SCHEMAS.launch,
      isDeferred: true,
    }),
    $.tool.register({
      name: "permit",
      description: PERMIT_DESCRIPTION,
      inputSchema: TOOL_INPUT_SCHEMAS.permit,
      isDeferred: true,
    }),
    $.tool.register({
      name: "comment_reply",
      description: COMMENT_REPLY_DESCRIPTION,
      inputSchema: TOOL_INPUT_SCHEMAS.comment_reply,
      isDeferred: true,
    }),
  ]);
  for (const outcome of registered) {
    if (outcome.status === "rejected") {
      $.ui.log(`ccmsg: a tool was not registered: ${errorText(outcome.reason)}`, { to: "debug" });
    }
  }
  // Answered at tool.run, after permission (DR-0066 §3, K12); its choices
  // are the daemon's list of agy's models, asked once the run is named on
  // the module's pipe, which comes after the session's start (DR-0071).
  void whenNamed(state).then(() => registerAgyTool($, state, TOOL_INPUT_SCHEMAS.agy));
}

/** `ccmsg sidecar permit` for session `sid`. The input goes on standard
 * input: a request's commands may be long, and an argument is bounded in size
 * and shown to every user by `ps`. */
export function toolArgv(root: string, sid: string): string[] {
  return [`${root}/bin/ccmsg`, "sidecar", "permit", "--sid", sid];
}

/** What a tool says when its input is not the tool's. */
function notTheInput(tool: string, summary: string): string {
  return `${tool} の入力が形に合わないので何もしていない: ${summary}`;
}

/** What to do about no daemon running (`no_daemon` with no daemon's
 * socket): a tool starts none (DR-0046 §6). */
const START_DAEMON = "daemon を起こす (`ccmsg daemon start`)";
/** What to do about a daemon the module has not reached yet (`no_daemon`
 * with the daemon's socket there): the pipe is being opened, or the run
 * named, again (DR-0071 Q5, Q6). */
const WAIT_FOR_DAEMON =
  "少し待ってから呼び直す (daemon の起動・再起動の直後は数秒かかる。続くなら daemon を起こす: `ccmsg daemon start`)";
/** What to do about a daemon from before the way the module asks it
 * (`outdated`). */
const UPDATE_DAEMON = "daemon を更新する (`ccmsg daemon restart`)";

/** Ask the daemon `request` on the module's pipe as the session's id now:
 * the sender of a tool's request is the session whose tool was called. */
async function askAsSession(
  $: Engine,
  state: PipeState,
  request: PipeRequest,
): Promise<PipeOpOutcome> {
  return pipeOp($, state, request, { asSession: await $.session.id() });
}

/** The `send` tool: send the text to the sessions the input names, and say
 * what came of it for each. Never rejects.
 *
 * The daemon answers when every run's write (2 s) and refusal window
 * (0.25 s) are over, the runs in parallel: about 5 s at worst. */
async function sendTool<E>($: Engine, state: PipeState, e: E): Promise<string> {
  const read = parseWith(SendToolInputSchema, e);
  if (!read.ok) return notTheInput("send", read.failure.summary);
  const { text, agent_id, ...to } = read.value;
  const asked = await askAsSession($, state, {
    op: "send_message",
    to,
    ...(agent_id !== undefined ? { agent_id } : {}),
    text,
  });
  switch (asked.kind) {
    case "no_daemon":
      return asked.daemonSocket
        ? `ccmsg の daemon にまだ繋がっていないので、送っていない。${WAIT_FOR_DAEMON}`
        : `ccmsg の daemon が居ないので、送っていない。${START_DAEMON}`;
    case "outdated":
      return `ccmsg の daemon がこの plugin より古いので、送っていない。${UPDATE_DAEMON}`;
    case "unanswered":
      $.ui.log(`ccmsg: send unanswered: ${asked.reason}`, { to: "debug" });
      return `ccmsg の daemon から返事が無く、届いたか確かめられなかった: ${asked.reason}。${UNCONFIRMED_ADVICE}`;
    case "answered":
      break;
  }
  const answered = parseWith(SendMessageResponseTextSchema, asked.text);
  if (answered.ok) return sendResultText(answered.value.results);
  // The daemon refuses a send before it writes to any session; only an op
  // that threw (`internal`) may have stopped part way.
  const refusal = parseWith(RefusalTextSchema, asked.text);
  if (refusal.ok && refusal.value.error.code !== "internal") {
    return `ccmsg の daemon が送信を断ったので、送っていない: ${refusal.value.error.msg}`;
  }
  $.ui.log(`ccmsg: send answered what is not its reply: ${asked.text}`, { to: "debug" });
  const why = refusal.ok ? `: ${refusal.value.error.msg}` : "";
  return `ccmsg が送信の結果を返さず、届いたか確かめられなかった${why}。${UNCONFIRMED_ADVICE}`;
}

/** The first line a ccmsg command wrote to standard error. */
function firstStderrLine(stderr: string): string {
  return stderr.trim().split("\n")[0] ?? "";
}

/** A ccmsg command's reason for failing, in words: the daemon's `msg` when
 * the command printed its refusal, the command's own first line otherwise. */
function failureText(stderr: string): string {
  const said = firstStderrLine(stderr);
  const refusal = parseWith(RefusalTextSchema, said);
  return refusal.ok ? refusal.value.error.msg : said;
}

/** The `say` tool: the daemon speaks the text and shows it in the webui (🔔)
 * when the call's row reaches it, so this only reads the input. Whether the
 * speech went is not known here. */
function sayTool<E>(e: E): string {
  const read = parseWith(SayToolInputSchema, e);
  if (!read.ok) return notTheInput("say", read.failure.summary);
  return "読み上げを依頼した (daemon が読み上げ、webui に 🔔 で出る)";
}

/** The `peers` tool: the sessions `send` can reach, spelled as it takes them.
 * Never rejects. */
async function peersTool<E>($: Engine, state: PipeState, e: E): Promise<string> {
  const read = parseWith(PeersToolInputSchema, e);
  if (!read.ok) return notTheInput("peers", read.failure.summary);
  const asked = await askAsSession($, state, { op: "peer_list", ...read.value });
  switch (asked.kind) {
    case "no_daemon":
      return asked.daemonSocket
        ? `一覧を返せなかった: ccmsg の daemon にまだ繋がっていない。${WAIT_FOR_DAEMON}`
        : `一覧を返せなかった: ccmsg の daemon が居ない。${START_DAEMON}`;
    case "outdated":
      return `一覧を返せなかった: ccmsg の daemon がこの plugin より古い。${UPDATE_DAEMON}`;
    case "unanswered":
      return `一覧を返せなかった: ${asked.reason}`;
    case "answered":
      break;
  }
  const answered = parseWith(PeerListResponseTextSchema, asked.text);
  if (answered.ok) return peersText(answered.value.peers);
  const refusal = parseWith(RefusalTextSchema, asked.text);
  return `一覧を返せなかった: ${refusal.ok ? refusal.value.error.msg : asked.text}`;
}

/** A `tool.call` of `launch`, read for the tool's fields alone. The engine
 * puts its own fields beside the input (the tool's name, the call's id, on a
 * subagent's call its agent id, and whatever it adds later); a non-strict
 * object of the tool's fields leaves every other field out.
 *
 * Design rationale: the input is picked out by the tool's fields rather than
 * the engine's fields taken off by name, so a field the engine adds does not
 * make every call unreadable. A field the model wrote outside the tool's
 * fields is dropped with them: the schema it is shown lists the fields, and
 * says nothing more (DR-0039 §3). */
const LaunchToolCallSchema = v.object(LaunchFieldsSchema.entries);

const LAUNCH_UNCONFIRMED = "起動したか確かめられなかった。`peers` で確かめる";

/** The engine's field a subagent's call carries: the subagent's id. */
const CallerSchema = v.object({ agentId: v.optional(v.string()) });

/** The `launch` tool: ask the daemon to run its launch command
 * (`launch_tool`, DR-0018 §3.7), and answer what the command did as JSON, or,
 * for a launch still running when the daemon answers, that its result comes
 * later into this conversation (a subagent's own, for a subagent's call).
 * Never rejects. */
async function launchTool<E>($: Engine, state: PipeState, e: E): Promise<string> {
  const call = parseWith(LaunchToolCallSchema, e);
  if (!call.ok) return notTheInput("launch", call.failure.summary);
  // The combinations claude refuses are LaunchInputSchema's checks.
  const read = parseWith(LaunchInputSchema, call.value);
  if (!read.ok) return notTheInput("launch", read.failure.summary);
  const caller = parseWith(CallerSchema, e);
  const agentId = caller.ok ? caller.value.agentId : undefined;
  const asked = await askAsSession($, state, {
    op: "launch_tool",
    launch: read.value,
    ...(agentId !== undefined ? { agent_id: agentId } : {}),
  });
  switch (asked.kind) {
    case "no_daemon":
      return asked.daemonSocket
        ? `ccmsg の daemon にまだ繋がっていないので、起動していない。${WAIT_FOR_DAEMON}`
        : `ccmsg の daemon が居ないので、起動していない。${START_DAEMON}`;
    case "outdated":
      return `ccmsg の daemon がこの plugin より古いので、起動していない。${UPDATE_DAEMON}`;
    case "unanswered":
      $.ui.log(`ccmsg: launch unanswered: ${asked.reason}`, { to: "debug" });
      return `ccmsg の daemon から返事が無かった: ${asked.reason}。${LAUNCH_UNCONFIRMED}`;
    case "answered":
      break;
  }
  const answered = parseWith(LaunchToolResponseTextSchema, asked.text);
  if (answered.ok) {
    if (answered.value.outcome === "running") {
      return "起動コマンドがまだ終わっていない。結果は終わった時に ccmsg からこの会話に届く";
    }
    const { ok: _ok, outcome: _outcome, ...result } = answered.value;
    return JSON.stringify(result);
  }
  const refusal = parseWith(RefusalTextSchema, asked.text);
  if (refusal.ok) {
    const failed = launchErrorText(refusal.value.error);
    return failed.started === "no" ? failed.text : `${failed.text}。\`peers\` で確かめる`;
  }
  $.ui.log(`ccmsg: launch answered what is not its reply: ${asked.text}`, { to: "debug" });
  return `ccmsg が起動の結果を返さなかった。${LAUNCH_UNCONFIRMED}`;
}

/** The `permit` tool: ask the person for permission through `ccmsg sidecar
 * permit`, which hands the request to the daemon. The request is the call's
 * row, which the daemon speaks of as it is pushed (DR-0040 §6) and the
 * session's Timeline draws once this answers that the request went out
 * (§4). Never rejects.
 *
 * Design rationale: a subagent's call is refused rather than shown. The
 * person's permission reaches the main thread (the person writes to the
 * session), and the classifier lets only the conversation the permission is
 * written into run the action again, so a subagent hands what was stopped to
 * whoever delegated to it, which runs it, and asks when stopped itself. */
async function permitTool<E>($: Engine, e: E): Promise<string> {
  const caller = parseWith(CallerSchema, e);
  if (caller.ok && caller.value.agentId !== undefined) {
    return "permit は subagent からは使えない。止められた操作は委譲元に報告して止まる (委譲元が自分で実行し、止められたら委譲元が permit で許可を求める)";
  }
  const read = parseWith(PermitToolInputSchema, e);
  if (!read.ok) {
    // A missing `voice` is valibot's own "Invalid key" text; the model is told
    // what to write instead.
    const reasons = read.failure.issues.map((issue) =>
      issue.path === "voice" && issue.message !== PERMIT_VOICE_TOO_LONG
        ? PERMIT_VOICE_REQUIRED
        : issue.path === ""
          ? issue.message
          : `${issue.path}: ${issue.message}`,
    );
    return notTheInput("permit", reasons.join("; "));
  }
  let run: { exitCode: number; stdout: string; stderr: string };
  try {
    run = await $.process.run(toolArgv($.plugin.root, await $.session.id()), {
      stdin: JSON.stringify(read.value),
      timeoutMs: PERMIT_TIMEOUT_MS,
    });
  } catch (error) {
    $.ui.log(`ccmsg: permit failed: ${errorText(error)}`, { to: "debug" });
    return `ccmsg sidecar permit が ${String(PERMIT_TIMEOUT_MS / 1000)} 秒以内に終わらなかったか起動できず、許可依頼が出たか確かめられなかった: ${errorText(error)}`;
  }
  const answered = parseWith(PermitRequestResponseTextSchema, run.stdout);
  // The Timeline draws the call as the request on this result alone.
  if (answered.ok) return PERMIT_REQUESTED_TEXT;
  $.ui.log(`ccmsg: permit exited ${String(run.exitCode)}: ${run.stderr.trim()}`, { to: "debug" });
  // 3: no daemon could be had, so nothing was shown.
  if (run.exitCode === 3) {
    return `ccmsg の daemon に繋がらず、許可依頼を出していない: ${firstStderrLine(run.stderr)}`;
  }
  return `許可依頼を出せなかった: ${failureText(run.stderr)}`;
}

/** The engine's field every call carries: the call's tool_use id. */
const CallIdSchema = v.object({ tool_use_id: v.pipe(v.string(), v.nonEmpty()) });

const COMMENT_REPLY_UNCONFIRMED =
  "記録されていれば webui のコメントのスレッドに出る。同じ返信で呼び直さない (二重に残る)";

/** The `comment_reply` tool: ask the daemon to keep the reply to the comment
 * `cid` (op `comment_reply`, DR-0062 §5), with the call's tool_use id so a
 * call asked twice is kept once, and say the reply's own cid. The reply's
 * text is the call's row in the transcript, which the Timeline draws; the
 * daemon keeps where it stands. Never rejects.
 *
 * Design rationale: a subagent's call is refused. A comment goes to the
 * session's main conversation, and a subagent has no way to be given one's
 * cid (DR-0062 P6, as permit refuses one, DR-0040 §9). A btw's fork has the
 * main conversation's cids, and its answer is its own text (DR-0062 §14):
 * it is told so. */
async function commentReplyTool<E>($: Engine, state: ForkState & PipeState, e: E): Promise<string> {
  const caller = parseWith(CallerSchema, e);
  if (caller.ok && caller.value.agentId !== undefined) {
    if (await isBtwFork($, state, caller.value.agentId)) {
      return "この btw の横道からは comment_reply を使えない。何も記録していない。答えは応答の本文に書く (本文がそのまま btw の答えになる)";
    }
    return "comment_reply は subagent / teammate からは使えない (コメントは本体のセッションに届く)。何も記録していない";
  }
  const read = parseWith(CommentReplyToolInputSchema, e);
  if (!read.ok) return notTheInput("comment_reply", read.failure.summary);
  const call = parseWith(CallIdSchema, e);
  if (!call.ok) {
    $.ui.log(`ccmsg: comment_reply has no tool_use id: ${call.failure.summary}`, { to: "debug" });
    return "comment_reply の呼び出しの id が読めず、記録していない";
  }
  const { cid, body } = read.value;
  const asked = await askAsSession($, state, {
    op: "comment_reply",
    cid,
    body,
    tool_use_id: call.value.tool_use_id,
  });
  switch (asked.kind) {
    case "no_daemon":
      return asked.daemonSocket
        ? `ccmsg の daemon にまだ繋がっていないので、返信を記録していない。${WAIT_FOR_DAEMON}`
        : `ccmsg の daemon が居ないので、返信を記録していない。${START_DAEMON}`;
    case "outdated":
      return `ccmsg の daemon がこの plugin より古いので、返信を記録していない。${UPDATE_DAEMON}`;
    case "unanswered":
      $.ui.log(`ccmsg: comment_reply unanswered: ${asked.reason}`, { to: "debug" });
      return `ccmsg の daemon から返事が無く、返信を記録したか確かめられなかった: ${asked.reason}。${COMMENT_REPLY_UNCONFIRMED}`;
    case "answered":
      break;
  }
  const answered = parseWith(CommentReplyResponseTextSchema, asked.text);
  if (answered.ok) return commentReplyRecordedText(cid, answered.value.quote, answered.value.cid);
  const refusal = parseWith(RefusalTextSchema, asked.text);
  if (refusal.ok && refusal.value.error.code === "not_found") {
    return `cid ${cid} はこのセッションの本体に届いたコメントに無いので記録していない。届いたコメントの "comment" の cid を確かめて書き直す`;
  }
  if (refusal.ok && refusal.value.error.code !== "internal") {
    return `ccmsg の daemon が返信の記録を断ったので、記録していない: ${refusal.value.error.msg}`;
  }
  $.ui.log(`ccmsg: comment_reply answered what is not its reply: ${asked.text}`, { to: "debug" });
  const why = refusal.ok ? `: ${refusal.value.error.msg}` : "";
  return `ccmsg が返信の記録の結果を返さず、記録したか確かめられなかった${why}。${COMMENT_REPLY_UNCONFIRMED}`;
}

/** At session.start: register the tools, awaited so they are listed by the
 * first turn (agy once the run is named, registerTools). `-p` and the SDK get none: talking with other sessions from
 * there is not a use ccmsg serves (DR-0039 §3). Registrations outlive /clear
 * and /resume, so this is the one place. */
export async function toolsAtStart(
  $: Engine,
  state: Pick<LifecycleState, "interactive"> & AgyToolState & PipeState,
): Promise<void> {
  if (state.interactive) await registerTools($, state);
}

/** At a main turn's start: the tool `agy` registered again when the
 * daemon's list of agy's models changed, or first when there was none at
 * session.start (DR-0066 §3). */
export async function agyToolAtTurn(
  $: Engine,
  state: Pick<LifecycleState, "interactive"> & AgyToolState & PipeState,
): Promise<void> {
  if (state.interactive) await registerAgyTool($, state, TOOL_INPUT_SCHEMAS.agy);
}

/** The tools' calls, each by its tool's name; `state` holds the module's pipe
 * the requests go on, and tells a btw's fork's call of comment_reply. */
export function registerToolCalls(on: On, state: ForkState & PipeState): void {
  // The tools answer without `next`, which would only reach core's "no
  // tool.call hook answered". A handler settles every failure as a text; the
  // `.catch` answers one that overran its budget the same way.
  on("tool.call", { tool: "mcp__ccmsg-v1__send" }, async ($, e) => ({
    result: await sendTool($, state, e),
  })).catch(async () => ({
    result: `ccmsg の send が途中で止まり、届いたか確かめられなかった。${UNCONFIRMED_ADVICE}`,
  }));
  on("tool.call", { tool: "mcp__ccmsg-v1__say" }, async (_$, e) => ({ result: sayTool(e) }));
  on("tool.call", { tool: "mcp__ccmsg-v1__peers" }, async ($, e) => ({
    result: await peersTool($, state, e),
  })).catch(async () => ({ result: "ccmsg の peers が途中で止まり、一覧を返せなかった" }));
  on("tool.call", { tool: "mcp__ccmsg-v1__launch" }, async ($, e) => ({
    result: await launchTool($, state, e),
  })).catch(async () => ({ result: `ccmsg の launch が途中で止まった。${LAUNCH_UNCONFIRMED}` }));
  on("tool.call", { tool: "mcp__ccmsg-v1__permit" }, async ($, e) => ({
    result: await permitTool($, e),
  })).catch(async () => ({
    result: "ccmsg の permit が途中で止まり、許可依頼が出たか確かめられなかった",
  }));
  on("tool.call", { tool: "mcp__ccmsg-v1__comment_reply" }, async ($, e) => ({
    result: await commentReplyTool($, state, e),
  })).catch(async () => ({
    result: `ccmsg の comment_reply が途中で止まり、返信を記録したか確かめられなかった。${COMMENT_REPLY_UNCONFIRMED}`,
  }));
  // agy is answered once the call went through permission (DR-0066 §11,
  // K12), unlike the tools above, which permission never sees (C1).
  on("tool.run", { tool: "mcp__ccmsg-v1__agy" }, async ($, e) => ({
    result: await agyTool($, state, e),
  })).catch(async () => ({
    result:
      "ccmsg の agy が途中で止まり、受け付けたか確かめられなかった。同じ依頼を投げ直さず、status で確かめる",
  }));
}
