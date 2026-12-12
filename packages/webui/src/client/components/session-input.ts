// セッションへの人の入力 (DR-0035 §1, §5) の送信結果を、入力欄が取るべき
// 振る舞いと人に見せる文言に落とす pure な層。SessionInputComposer はこの
// 結果だけを見て「文を消す / 残す」と表示を決める。JSX を通さず bun test から
// 直接叩けるよう .ts に切り出している (composer-keydown.ts と同じ流儀)。
import type {
  ErrorResponse,
  PeerInfo,
  SessionStatusSnapshot,
  SessionInputReadiness,
  UserPromptReason,
  UserPromptResponse,
} from "@ccmsg/protocol";

/** The id of the session's input panel (SessionInputComposer): a control that
 * opens the panel names it by this (`aria-controls`), so a press of it while
 * the panel is open is not a press outside it (useFabPopup). */
export function sessionInputPanelId(sid: string): string {
  return `session-input-panel-${sid}`;
}

/** 1 回の送信がどう終わったか。
 *
 * - `accepted`: セッションが人の入力として受け取った。文を消してよい唯一の結果
 * - `not_delivered`: 届かなかった (`reason`)。別の経路には落ちていない
 * - `unconfirmed`: 届いたかどうか分からない。daemon の待ちが切れたか、依頼を
 *   書いた後に返事を失った (接続が切れた、webui 側の期限までに返事が来なかった)。
 *   届いていれば Timeline に人の発言として出る。`receivedAt` は daemon が依頼を
 *   受けた時刻 (daemon の時計)。返事を失った時は無い
 * - `failed`: 依頼がセッションまで行っていない (daemon に繋がっていない、daemon が
 *   依頼を受け付けなかった)。セッションには何も入っていない */
export type SessionInputOutcome =
  | { kind: "accepted" }
  | { kind: "not_delivered"; reason: UserPromptReason }
  | { kind: "unconfirmed"; receivedAt?: string }
  | { kind: "failed"; message: string };

/** セッションに何も入っていないことが分かっている結果。 */
export type UnsentOutcome = Extract<SessionInputOutcome, { kind: "not_delivered" | "failed" }>;

/** ws.ts が「依頼を書いた後、返事を受け取れなかった」時に返すエラーコード。
 * `connection_closed` は返事の前に接続が切れた、`request_timeout` は接続は
 * 生きているが期限までに返事が来なかった。どちらも daemon は依頼を受け取って
 * セッションに渡したかもしれない。 */
const REPLY_LOST_CODES = new Set(["connection_closed", "request_timeout"]);

/** daemon の返事を結果に分類する。
 *
 * 依頼を書いた後に返事を失ったものは、届いた可能性を消せないので
 * `unconfirmed` に入れる (DR-0035 §5 の「成功も失敗も返らない時」)。それ以外の
 * エラーは daemon が依頼を拒んだもので、セッションには何も届いていない。 */
export function classifySessionInputReply(
  reply: UserPromptResponse | ErrorResponse,
): SessionInputOutcome {
  if (!reply.ok) {
    if (REPLY_LOST_CODES.has(reply.error.code)) return { kind: "unconfirmed" };
    return { kind: "failed", message: `daemon が受け付けませんでした: ${reply.error.msg}` };
  }
  switch (reply.outcome) {
    case "accepted":
      return { kind: "accepted" };
    case "not_delivered":
      return { kind: "not_delivered", reason: reply.reason };
    case "unconfirmed":
      return { kind: "unconfirmed", receivedAt: reply.received_at };
  }
}

/** ws.ts の send が reject した時の結果。reject は依頼を socket に書く前
 * (未接続 / 接続待ちの間に切れた) にしか起きないので、何も送られていない。 */
export function sessionInputSendFailure(): UnsentOutcome {
  return {
    kind: "failed",
    message: "daemon に繋がっていないため送れませんでした。再接続してから送り直してください。",
  };
}

/** 入力欄の文と保存済みの下書きを消してよいか。DR-0035 §5: 成功の確認が取れた
 * 時だけ消す。 */
export function shouldClearAfter(outcome: SessionInputOutcome): boolean {
  return outcome.kind === "accepted";
}

/** 送る前から分かる理由 (daemon の input_readiness) と、送った後に返る同じ
 * 理由 (user_prompt の reason) で共有する文言。入力欄の近くに先に出す 1 行と、
 * 届かなかった時の注記が同じ言葉で同じ対処を示す。 */
const NO_MODULE_DETAIL =
  "このセッションは入力の受け口 (ccmsg plugin の module) を持っていません。plugin を更新してセッションを起動し直してください。";
const NO_TERMINAL_DETAIL =
  "hyoui run 経由で起動されていないため、入力を確定 (Enter) できません。hyoui run 経由で起動し直してください。";
const ENDED_DETAIL = "セッションは終了しています。";
const SESSION_CHANGED_DETAIL =
  "セッションが切り替わっています (/clear や /resume)。切り替わった先のセッションを開いて送ってください。";

/** セッションの input_readiness。daemon は peers の行とセッションの status の
 * 両方に載せる。peers の行は status を購読していないセッション (transcript の
 * 無い起動直後、Terminal タブだけを開いている時) にもあるのでそれを先に見て、
 * 行の無いセッション (終了済み) は status の方を見る。 */
export function sessionInputReadiness(
  peer: PeerInfo | undefined,
  status: SessionStatusSnapshot | undefined,
): SessionInputReadiness | undefined {
  return peer?.input_readiness ?? status?.input_readiness;
}

/** 送る前から分かっている、人の入力が届かない理由と次の行動 (DR-0035 §5)。
 * 受け取れる (`ready`) 時と、daemon が判定を載せていない時は出すものが無い。
 * 入力欄は無効化しない: 判定は送る瞬間の状態とずれうるので、送信は止めず、
 * 送った結果は届かなかった理由として返る。 */
export function inputReadinessNotice(readiness: SessionInputReadiness | undefined): string | null {
  switch (readiness?.kind) {
    case undefined:
    case "ready":
      return null;
    case "no_module":
      return NO_MODULE_DETAIL;
    case "no_terminal":
      return NO_TERMINAL_DETAIL;
    case "session_changed":
      return SESSION_CHANGED_DETAIL;
    case "ended":
      return ENDED_DETAIL;
  }
}

/** Terminal タブの iframe の場所に出す、端末が無い理由と次の行動。端末が
 * あるかもしれない時 (`ready` など、判定が端末の無さを言っていない時) は null で、
 * iframe を出す。iframe が黒いままだと再描画待ちか端末が無いのか見分けが
 * つかないので、無いと分かっている時は iframe を出さずにこれを出す。端末は
 * セッションの module が名乗るもの (DR-0035 §3) なので、module の無い
 * セッション (`no_module`) は端末が分からず、入力欄と同じ対処を言う。 */
export function terminalAbsenceNotice(readiness: SessionInputReadiness | undefined): string | null {
  switch (readiness?.kind) {
    case "no_terminal":
      return "hyoui run 経由で起動されていないため端末がありません。hyoui run 経由で起動し直してください。";
    case "no_module":
      return "ccmsg plugin の module が無いため端末が分かりません。plugin を更新してセッションを起動し直してください。";
    case "ended":
      return ENDED_DETAIL;
    default:
      return null;
  }
}

/** 届かなかった理由ごとの、何が起きたかと次の行動。人がその場で直せるもの
 * (ダイアログを閉じる等) は先にそれを書き、環境の対処が要るもの (plugin の
 * 更新、起動のし直し) はその具体的な手順を書く。 */
export const REASON_DETAIL: Record<UserPromptReason, string> = {
  dialog:
    "セッションで選択や確認のダイアログが開いていたため、入力できませんでした。セッションの画面 (Terminal タブなど) でダイアログを閉じてから送り直してください。",
  no_composer:
    "このセッションは入力欄の無い起動 (-p など) のため、人の入力を受け付けません。対話モードで起動したセッションに送ってください。",
  refused:
    "セッション側で入力が拒否されました。セッションの画面で入力できる状態か確かめてから送り直してください。続く場合は、セッションに入っている他の plugin を確認してください (入力欄への書き込みを止める hook があります)。",
  no_terminal: NO_TERMINAL_DETAIL,
  not_submitted:
    "入力した文が送信されませんでした (セッションの入力欄は元に戻してあります)。セッションの画面を確かめてから送り直してください。",
  enter_failed:
    "セッションの端末に送信の操作を届けられませんでした (入力欄は元に戻してあります)。セッションの端末 (Terminal タブなど) が動いているか確かめてから送り直してください。",
  session_changed: SESSION_CHANGED_DETAIL,
  no_module: NO_MODULE_DETAIL,
};

/** 届かなかった理由 `reason` の、何が起きたかと次の行動 (コメントの送信の
 * 結果にも同じ文を使う、DR-0062 §11)。 */
export function userPromptReasonDetail(reason: UserPromptReason): string {
  return REASON_DETAIL[reason];
}

export interface SessionInputNotice {
  /** `danger` は届いていないことが確定している時、`warn` は届いたか分からない時。 */
  tone: "danger" | "warn";
  title: string;
  detail: string;
}

/** 結果を入力欄の下に出す文言にする。`accepted` は出すものが無い (文が消え、
 * 送った文が Timeline に人の発言として現れる)。 */
export function sessionInputNotice(outcome: SessionInputOutcome): SessionInputNotice | null {
  switch (outcome.kind) {
    case "accepted":
      return null;
    case "not_delivered":
      return {
        tone: "danger",
        title: "届きませんでした",
        detail: REASON_DETAIL[outcome.reason],
      };
    case "unconfirmed":
      return {
        tone: "warn",
        title: "届いたか確認できませんでした",
        detail:
          "送信済みかもしれません。届いていれば Timeline に人の発言として出て、この注記も消えます。出ていない時だけ送り直してください。",
      };
    case "failed":
      return { tone: "danger", title: "送れませんでした", detail: outcome.message };
  }
}

/** 時刻を注記に出す形 (同じ日なら時:分、日を跨いだら月/日 時:分)。 */
export function formatSentAt(iso: string, now: number = Date.now()): string {
  const at = new Date(iso);
  const hm = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return new Date(now).toDateString() === at.toDateString()
    ? hm
    : `${at.getMonth() + 1}/${at.getDate()} ${hm}`;
}

const EXCERPT_MAX = 40;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** 送った文を注記の中で見分けるための冒頭 (最初の行、長ければ省略)。文字数は
 * 書記素で数え、絵文字などを途中で切らない。 */
export function sendExcerpt(text: string): string {
  const firstLine = text.trim().split("\n", 1)[0] ?? "";
  const chars = Array.from(graphemes.segment(firstLine), (s) => s.segment);
  const more = chars.length > EXCERPT_MAX || text.trim().includes("\n");
  return chars.slice(0, EXCERPT_MAX).join("") + (more ? "…" : "");
}
