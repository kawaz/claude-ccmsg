// agy の応答の後の起床メッセージ (DR-0066 §7、K16): 応答は依頼した会話の loop に
// 行として追加され (agy.ts)、`user` 行はその loop の次の request を待機する。作業中の
// loop はその request を自身で送信する。停止した loop は本文の無い起床メッセージ
// (EMPTY_WAKE_TEXT) で開始させる: 本体は daemon がセッションの peer socket に書き込み
// (`agy_wake`)、subagent / teammate は `$.session.send` で送信する。起床メッセージを
// 送信するのは、応答を含む request を送信しないまま停止した loop のみ。
//
// request が応答を含んだかの確認。engine は request を組み立ててから、その request の
// turn.step を発火する: turn.step で追加した行はその次の request に含まれ (C10)、本体の
// turn.start で追加した行は turn.step の 1 ms 前に追加が完了しても、その request に
// 含まれないことがあった (findings 2026-11-26-idle-notification-events)。追加の後に
// 受け取った turn.step からは、その request が行を含むかは分からない。追加の後に
// module が受け取ったものの後に組み立てられた request は、行を含む:
//
// - その loop の tool 結果: それを返す request は、行の追加の後に組み立てられる。行は
//   この module の hook を通過して追加される
// - その loop の turn.step: その request は hook が通過させた後に送信され、loop の次の
//   request はその応答の後に組み立てられる
//
// その後の loop の turn.step が、その request のもの。同一 request の再送は index が
// 変化しないため、index で区別する。そのような turn.step の前に終了した turn は、全ての
// request が追加の前に組み立てられた可能性のある turn であり、その loop を起床させる。
// 過剰に送信するのは、turn の最後の tool 結果 (本体では turn.start) と、その後の
// turn.step の間に追加した応答。
//
// turn がユーザの中断 (Esc、kill などの abort。`reason` が `aborted`) で終了した場合は
// 起床させない: 起床メッセージは停止させた本体を再開し、kill された subagent を resume
// してしまう。追加済みの応答は会話に残り、次にユーザが入力した時の turn の最初の
// request に含まれる (C10)。
//
// 起床待ち: 起床メッセージを送信してから、その loop の turn.start を受け取るまでの間に
// 到達した応答では、追加の起床メッセージを送信しない。起床メッセージの送信より前に追加
// した応答は、起床で開始する turn の最初の request に含まれる (C10) ため、turn.start で
// 監視から外す。起床待ちの間に到達した応答は、subagent / teammate では最初の request
// に含まれる (最初の request は turn.start の hook を待機してから組み立てられる、K15)
// が、本体では turn.start の hook より前に最初の request が組み立てられることがある
// (C17) ため、turn の中の応答と同様に監視を継続し、含まれたと確認できないまま turn が
// 終了すれば起床させる (1 回過剰に送信することがある)。送信の失敗が分かった時点で
// 起床待ちを解除し、送信の後に到達した応答があれば 1 回のみ改めて送信する。
//
// 期限: 応答ごとに AGY_WAKE_DEADLINE_MS の期限を設定し、その loop へ起床メッセージを
// 送信した時点で設定し直す。期限の時点で、含まれたと確認できない応答の loop が turn の
// 間に無ければ (本体の turn.start / turn.complete、subagent / teammate の status)、その
// 応答を監視から外して起床させる。送信が失敗した場合と、送信しても turn が開始しな
// かった場合の再送となる。turn の間にある loop は、その turn.complete に任せる。
//
// 本体のセッションの id が変わった場合 (`/clear`、セッション内の `/resume`) は、module
// が読み込み直されず状態が残るため、本体の監視と起床待ちを解除する (findings
// 2026-10-15-mods-event-matrix-startup-resume-clear-compact)。応答は module の 1 回の
// 読み込みの間のみ保持する。
//
// ここでの「応答」は agy の応答に限らない: module が agy.ts の appendToConversation で
// 起こす足し方をした文 (DR-0077 §16 の watch の通知など) も、同じ監視と起床待ちで扱う。
import * as v from "valibot";
import { AgyWakeResponseTextSchema } from "@ccmsg/protocol/agy";
import { errorText, type Output, parseWith } from "@ccmsg/protocol/parse";
import { RefusalTextSchema } from "@ccmsg/protocol/peer-tools";
import { EMPTY_WAKE_TEXT } from "@ccmsg/protocol/sidecar";
import type { Engine } from "./engine.ts";
import { type PipeOpOutcome, type PipeState, pipeOp, whenNamed } from "./module-pipe.ts";
import type { TurnAbortState } from "./turn-abort.ts";

/** 含まれたと確認できない応答の loop が turn の間に無い場合に、追加からこの時間で
 * 起床させる (kawaz 2026-12-08: 5 分)。 */
export const AGY_WAKE_DEADLINE_MS = 5 * 60_000;

/** 起床メッセージの宛先: 応答を追加したセッションと、subagent / teammate の loop
 * (本体では無し)。 */
export interface WakeTo {
  /** 応答を追加したセッション: 起床メッセージはこのセッションにのみ送信する。 */
  sid: string;
  /** subagent / teammate の loop。本体では無し。 */
  agentId?: string;
}

/** loop に追加した (または K15 で保持した) 応答のうち、その loop の request に
 * 含まれたとまだ確認できないもの。 */
interface Unread extends WakeTo {
  /** 応答を含む request が、何の後に組み立てられるか。無し: 追加の後に loop の
   * ものをまだ受け取っていない。数値: 追加の後に受け取った turn.step の index
   * (その次の request)。`any`: 追加の後に loop の tool 結果を受け取った (それを返す
   * request)。`wake`: 起床メッセージの送信より前に追加した、または K15 で保持した
   * (起床で開始する loop の turn の最初の request)。 */
  builtAfter?: number | "any" | "wake";
  deadline: { cancel(): void };
}

export interface AgyWakeState {
  /** 含まれたとまだ確認できない応答。 */
  agyUnread: Unread[];
  /** subagent / teammate の loop が turn の間にあるか。turn.start で true、
   * turn.complete で false。この読み込みで turn を受け取っていない loop では無し。 */
  agyAgentTurns: Map<string, boolean>;
  /** 起床待ちの loop (キーは agentId、本体は undefined): 起床メッセージを送信し、
   * その loop の turn.start / turn.complete をまだ受け取っていない。値は送信ごとの
   * 識別で、送信の失敗はその送信の起床待ちのみを解除する。本体の起床待ちは、セッション
   * の id が変わった時にも解除する。 */
  agyWoken: Map<string | undefined, symbol>;
}

export function newAgyWakeState(): AgyWakeState {
  return { agyUnread: [], agyAgentTurns: new Map(), agyWoken: new Map() };
}

/** turn.start と行で読むもの: どの loop か (本体では無し)。 */
export const AgyLoopInputSchema = v.looseObject({ agentId: v.optional(v.string()) });
/** turn.complete で読むもの: どの loop か、turn の終了理由。終了理由は Claude Code の
 * 語彙 (`answer` / `aborted` / `refusal` / `error`) が増えても読めるよう文字列で読む。 */
export const AgyTurnEndInputSchema = v.looseObject({
  agentId: v.optional(v.string()),
  reason: v.optional(v.string()),
});
/** turn.step で読むもの: どの loop か、turn 内の request の index。 */
export const AgyStepInputSchema = v.looseObject({
  agentId: v.optional(v.string()),
  index: v.optional(v.number()),
});
/** 行で読むもの: 追加された経路 (door)、どの loop か。 */
export const AgyRowInputSchema = v.looseObject({
  door: v.string(),
  agentId: v.optional(v.string()),
});

/** ユーザの中断 (Esc、kill などの abort) で終了した turn の `reason`。 */
const ABORTED = "aborted";

type WakeHost = AgyWakeState & PipeState & TurnAbortState;

/** 応答を loop `to` に追加した (`appended`): turn の間に無い loop は起床させ、turn の
 * 間にある loop は応答を含む request を監視する。agent への追加が成功したことは、その
 * 時点で loop が実行中だった証拠: その後に turn.complete を受け取った loop (turn の
 * 終了と同時に追加された) は turn の間に無い。いずれの場合も応答を監視し、期限を
 * 設定する。 */
export function responseAppended($: Engine, state: WakeHost, to: WakeTo): void {
  const isBetweenTurns =
    to.agentId === undefined
      ? state.mainTurnId === undefined
      : state.agyAgentTurns.get(to.agentId) === false;
  if (isBetweenTurns) {
    wakeOrAwait($, state, to);
    return;
  }
  watch($, state, { ...to });
}

/** 待機中 teammate / 終了済み subagent への応答を、次の turn.start まで保持した
 * (K15): その loop を起床させる。 */
export function responseHeld($: Engine, state: WakeHost, to: WakeTo): void {
  wakeOrAwait($, state, to);
}

/** turn の間に無い loop に到達した応答: 監視に加え、起床待ちでなければ起床メッセージを
 * 送信する。起床待ちの loop には送信しない。その応答は、subagent / teammate では起床で
 * 開始する turn の最初の request に含まれる (agent の最初の request は turn.start の
 * hook を待機してから組み立てられる、K15)。本体では、起床で開始する turn の request
 * が既に組み立てられた後に追加された可能性がある (C17) ため、turn の中の応答と同様に
 * 監視する。 */
function wakeOrAwait($: Engine, state: WakeHost, to: WakeTo): void {
  if (!state.agyWoken.has(to.agentId)) {
    watch($, state, { ...to });
    void sendWake($, state, to, { retryOnFailure: true });
    return;
  }
  watch($, state, to.agentId === undefined ? { ...to } : { ...to, builtAfter: "wake" });
}

/** 応答を監視に加え、期限を設定する。 */
function watch($: Engine, state: WakeHost, unread: Omit<Unread, "deadline">): void {
  const watched: Unread = { ...unread, deadline: { cancel: () => {} } };
  arm($, state, watched);
  state.agyUnread.push(watched);
}

/** 応答の期限を、今から AGY_WAKE_DEADLINE_MS 後に設定し直す。 */
function arm($: Engine, state: WakeHost, unread: Unread): void {
  unread.deadline.cancel();
  unread.deadline = $.clock.after(AGY_WAKE_DEADLINE_MS, () => {
    void deadlinePassed($, state, unread);
  });
}

/** loop の turn.step: 追加の後に loop のものを受け取っていた応答はこの request に
 * 含まれる。それ以外は後の request に含まれる。 */
export function loopStepped(state: AgyWakeState, input: Output<typeof AgyStepInputSchema>): void {
  const { index } = input;
  state.agyUnread = state.agyUnread.filter((unread) => {
    if (unread.agentId !== input.agentId) return true;
    const after = unread.builtAfter;
    const carried =
      after === "any" || (typeof after === "number" && index !== undefined && index > after);
    if (carried) {
      unread.deadline.cancel();
      return false;
    }
    // 起床で開始する turn を待つ応答で turn.start を受け取らないまま turn.step を
    // 受け取った: その turn がいつ開始したかは分からないため、追加の後に何も受け取って
    // いない応答と同様に扱う。
    if ((after === undefined || after === "wake") && index !== undefined) {
      unread.builtAfter = index;
    }
    return true;
  });
}

/** loop の tool 結果を追加する: それを返す request は、先に追加した loop の応答を
 * 含む。 */
export function toolResultHeard(
  state: AgyWakeState,
  input: Output<typeof AgyRowInputSchema>,
): void {
  for (const unread of state.agyUnread) {
    if (unread.agentId === input.agentId) unread.builtAfter = "any";
  }
}

/** loop が turn を開始した: 起床待ちを解除する。起床メッセージの送信より前に追加した
 * 応答 (`wake`) は、この turn の最初の request に含まれるため監視から外す。それ以外の
 * 応答は監視を継続する。 */
export function loopTurnStarted(
  state: AgyWakeState,
  input: Output<typeof AgyLoopInputSchema>,
): void {
  const { agentId } = input;
  if (agentId !== undefined) state.agyAgentTurns.set(agentId, true);
  state.agyWoken.delete(agentId);
  state.agyUnread = state.agyUnread.filter((unread) => {
    if (unread.agentId !== agentId || unread.builtAfter !== "wake") return true;
    unread.deadline.cancel();
    return false;
  });
}

/** loop の turn が終了した: 含まれたと確認できない応答があれば、それらをまとめて
 * 1 回起床させ、起床で開始する turn まで監視を継続する。ユーザの中断で終了した場合は
 * 起床させず、監視から外して期限も取り消す。 */
export function loopTurnEnded(
  $: Engine,
  state: WakeHost,
  input: Output<typeof AgyTurnEndInputSchema>,
): void {
  const { agentId } = input;
  if (agentId !== undefined) state.agyAgentTurns.set(agentId, false);
  state.agyWoken.delete(agentId);
  const ended = state.agyUnread.filter((unread) => unread.agentId === agentId);
  if (ended.length === 0) return;
  // 停止させたのはユーザ: 追加済みの応答は会話に残り、次にユーザが入力した時の turn の
  // 最初の request に含まれる。
  if (input.reason === ABORTED) {
    state.agyUnread = state.agyUnread.filter((unread) => unread.agentId !== agentId);
    for (const unread of ended) unread.deadline.cancel();
    return;
  }
  for (const sid of new Set(ended.map((unread) => unread.sid))) {
    void sendWake(
      $,
      state,
      { sid, ...(agentId !== undefined ? { agentId } : {}) },
      { retryOnFailure: true },
    );
  }
}

/** 本体のセッションの id が変わった (`/clear`、セッション内の `/resume`): module は
 * 読み込み直されず状態が残るが、旧 id の会話に追加した応答は新しい会話に含まれず、
 * 旧 id への起床メッセージも送信できない。本体の監視と起床待ちを解除し、新しい id への
 * 応答の起床を妨げない。 */
export function mainSessionLeft(state: AgyWakeState): void {
  state.agyWoken.delete(undefined);
  state.agyUnread = state.agyUnread.filter((unread) => {
    if (unread.agentId !== undefined) return true;
    unread.deadline.cancel();
    return false;
  });
}

/** 応答の期限: まだ含まれたと確認できず、loop が turn の間に無ければ、その応答を監視
 * から外して起床させる。起床待ちの loop にも送信する (起床で turn が開始しなかった場合
 * の再送)。期限による送信は応答ごとに 1 回のみ。 */
async function deadlinePassed($: Engine, state: WakeHost, unread: Unread): Promise<void> {
  if (!state.agyUnread.includes(unread)) return;
  if (await isInTurn($, state, unread.agentId)) return;
  if (!state.agyUnread.includes(unread)) return;
  state.agyUnread = state.agyUnread.filter((u) => u !== unread);
  await sendWake($, state, unread, { retryOnFailure: true });
}

/** loop が今 turn の間にあるか: 本体は turn.start から turn.complete まで。agent は
 * status で、turn を実行中か、turn の中で待機中 (`waiting`: background の処理や自身の
 * Agent 呼び出し)。 */
async function isInTurn($: Engine, state: TurnAbortState, agentId?: string): Promise<boolean> {
  if (agentId === undefined) return state.mainTurnId !== undefined;
  try {
    return (await $.agent.list()).some(
      (agent) => agent.id === agentId && (agent.status === "running" || agent.status === "waiting"),
    );
  } catch (e) {
    $.ui.log(`ccmsg: agy wake: agents not read: ${errorText(e)}`, { to: "debug" });
    return false;
  }
}

/** loop `to` (セッション `to.sid` の会話) に起床メッセージを送信し、その loop を起床待ちに
 * する。送信の時点で監視中のその loop の応答は、起床で開始する turn の最初の request に
 * 含まれる (`wake`) ものとし、期限を送信の時点から設定し直す (送信が失敗した場合と、
 * turn が開始しなかった場合は期限の時点で再送する)。送信の失敗が分かった場合は、この
 * 送信の起床待ちを解除し、送信の後に到達した応答があれば 1 回のみ改めて送信する。 */
async function sendWake(
  $: Engine,
  state: WakeHost,
  to: WakeTo,
  options: { retryOnFailure: boolean },
): Promise<void> {
  const sent = Symbol("agy wake");
  state.agyWoken.set(to.agentId, sent);
  const covered = state.agyUnread.filter(
    (unread) => unread.agentId === to.agentId && unread.sid === to.sid,
  );
  for (const unread of covered) {
    unread.builtAfter = "wake";
    arm($, state, unread);
  }
  const isSent = await wakeLoop($, state, to);
  if (isSent || state.agyWoken.get(to.agentId) !== sent) return;
  state.agyWoken.delete(to.agentId);
  const arrived = state.agyUnread.some(
    (unread) => unread.agentId === to.agentId && unread.sid === to.sid && !covered.includes(unread),
  );
  if (arrived && options.retryOnFailure) await sendWake($, state, to, { retryOnFailure: false });
}

/** 本文の無い起床メッセージで loop `to` を開始させる (K17): 本体は daemon が、
 * セッション `to.sid` としてのみ送信し、daemon が受け付けなかった場合は pipe の
 * 名乗り直しの時に再度リクエストする。agent は `$.session.send` で送信し、待機中の
 * teammate は起床し、終了済みの subagent は resume する。送信したかを返す。reject
 * しない: 送信できなかった場合は記録する。 */
async function wakeLoop($: Engine, state: PipeState, to: WakeTo): Promise<boolean> {
  if (to.agentId !== undefined) {
    try {
      const sent = await $.session.send({ to: { agentId: to.agentId }, text: EMPTY_WAKE_TEXT });
      if (sent.isDelivered) return true;
      $.ui.log(`ccmsg: agy wake of ${to.agentId} not delivered: ${sent.reason}`, {
        to: "debug",
      });
    } catch (e) {
      $.ui.log(`ccmsg: agy wake of ${to.agentId} not delivered: ${errorText(e)}`, {
        to: "debug",
      });
    }
    return false;
  }
  const asked = await pipeOp($, state, { op: "agy_wake" }, { asSession: to.sid });
  // daemon が受け付けなかった (pipe の接続し直し中、daemon の入れ替わり中): pipe と
  // 共に起床メッセージを失わないよう、run が名乗り直した時に 1 回のみ再度リクエスト
  // する。セッションの id はその時に改めて確認される。
  const again =
    asked.kind === "no_daemon" || asked.kind === "unanswered"
      ? await whenNamed(state).then(() =>
          pipeOp($, state, { op: "agy_wake" }, { asSession: to.sid }),
        )
      : asked;
  const why = mainWakeFailure(again);
  if (why === undefined) return true;
  $.ui.log(`ccmsg: agy wake of ${to.sid} failed: ${why}`, { to: "debug" });
  return false;
}

/** daemon が本体を起床させなかった理由。起床させた場合は undefined。 */
function mainWakeFailure(asked: PipeOpOutcome): string | undefined {
  switch (asked.kind) {
    case "no_daemon":
    case "unanswered":
      return asked.reason;
    case "outdated":
      return "the daemon is older than this plugin";
    case "answered": {
      const read = parseWith(AgyWakeResponseTextSchema, asked.text);
      if (read.ok) return read.value.woken ? undefined : "no run of the session took it";
      const refusal = parseWith(RefusalTextSchema, asked.text);
      return refusal.ok
        ? `${refusal.value.error.code}: ${refusal.value.error.msg}`
        : `the daemon answered ${asked.text}`;
    }
  }
}
