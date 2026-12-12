// ccmsg 経由のメッセージのバブル。
import { useContext, useState } from "preact/hooks";
import { type PeerInfo } from "@ccmsg/protocol";
import { Avatar, UserAvatar } from "../../avatar.tsx";
import { formatClockTime } from "../../utils.ts";
import {
  ccmsgUnitKey,
  isFromPerson,
  type CcmsgMessage,
  type Segment,
  type TurnLine,
} from "../../transcript-model.ts";
import { LinkedMarkdownView } from "../../filepath-linker.tsx";
import { Tabs } from "../Tabs.tsx";
import { CopyablePreText } from "../CodeCopyFrame.tsx";
import { type TLSearchCtx } from "./useInViewSearch.ts";
import { CcmsgRenderContext, useCategoryOpen } from "./context.ts";
import { ItemRawToggle } from "./raw.tsx";
import { FoldGuide } from "./folds.tsx";
import { BubbleFooter } from "./BubbleFooter.tsx";
import { peerWorkspaceLabel } from "../../peer-location.ts";
import { commentOnOfCcmsg } from "../../comment-view.ts";
import { CommentReplyRow, itemCommentTarget } from "./comments.tsx";
import { useQuotableMark } from "./comment-quotes.tsx";

/** fold group 内でセッション発の ccmsg messages を描画する。
 * CcmsgBubble を再利用するため、boundary 側 (Timeline 直下) と同じ props を
 * 組み立て、共有状態は CcmsgRenderContext から受け取る。
 * 描画対象は分類フェーズの `ccmsgRenderTargets` で確定済みなので、ここでは
 * key の在否を読むだけにする (fold の開閉は Timeline 本体を再実行しないため、
 * render 中に dedup 状態を書き換えると 2 回目以降の pass で自身を消してしまう)。
 * 人からのメッセージは classifyBoundaryLine で boundary に格上げ済みだが、
 * 混じっても同じ key 集合で dedup される。 */
export function PeerCcmsgLineView({
  line,
  offset,
  messages,
  searchCtx,
  bare = false,
}: {
  line: TurnLine;
  offset: number;
  messages: CcmsgMessage[];
  searchCtx: TLSearchCtx | undefined;
  /** The bubbles alone, without each item's wrapper (LineView's `bare`). */
  bare?: boolean;
}) {
  const ctx = useContext(CcmsgRenderContext);
  if (ctx === null) {
    // 供給元 (Timeline) の Provider 外で呼ばれた場合の防御 — 実運用では
    // ここに来ない (Timeline は常に Provider を張るため)。
    return null;
  }
  // raw タブ用: boundary 側と同ロジック (text segment 結合)。
  const rawText = line.segments
    .filter((s): s is Extract<Segment, { kind: "text" }> => s.kind === "text")
    .map((s) => s.text)
    .join("\n");
  return (
    <>
      {messages.map((m, j) => {
        if (!bare && !ctx.visibleCcmsgKeys.has(ccmsgUnitKey(offset, j))) return null;
        if (bare) {
          return (
            <CcmsgBubble
              key={`${offset}-${j}`}
              message={m}
              rawText={rawText}
              now={ctx.now}
              searchKey={ccmsgUnitKey(offset, j)}
              searchCtx={undefined}
              peers={ctx.peers}
            />
          );
        }
        return (
          // 1 行から複数バブルが出るケース: どのバブルの jsonl トグルも同じ
          // 行を指す (itemRawSourceOffsets の doc comment 参照)。
          <ItemRawToggle
            key={`${offset}-${j}`}
            offset={offset}
            uuid={line.uuid}
            {...(line.uuid !== undefined
              ? { commentTarget: itemCommentTarget(line.uuid, commentOnOfCcmsg(m)) }
              : {})}
          >
            <CcmsgBubble
              message={m}
              rawText={rawText}
              now={ctx.now}
              searchKey={ccmsgUnitKey(offset, j)}
              searchCtx={searchCtx}
              peers={ctx.peers}
            />
          </ItemRawToggle>
        );
      })}
    </>
  );
}

// ccmsg メッセージ吹き出し。msg/raw 切替は thinking の言語タブと同じ UI 流儀
// で、raw には抽出元行の text segment 結合をそのまま出す (複数 msg が同じ行
// 由来の場合は共通の行全文を共有する — 各メッセージ個別の断片ではなく
// 「この行に何が書いてあったか」を確認するためのタブであるため、行単位で共通の全文が
// 適切)。
//
// 人 (Web UI) からのメッセージは本物のユーザ発話と同じ右寄せ・user 色で表示する。
// それ以外 (セッション発) は左寄せの peer 色。
export function CcmsgBubble({
  message,
  rawText,
  now,
  searchKey,
  searchCtx,
  peers,
}: {
  message: CcmsgMessage;
  rawText: string;
  now: number;
  // In-view search (DR-0022 §3, 💬 target toggle): undefined whenever the ccmsg
  // target toggle is off, mirroring SegmentView's searchCtx={undefined} convention for out-of-scope units —
  // only message.msg (the "msg" tab) is searchable, the raw fallback tab
  // stays unhighlighted like every other raw fallback in the Timeline.
  searchKey: string;
  searchCtx: TLSearchCtx | undefined;
  peers: readonly PeerInfo[];
}) {
  const [tab, setTab] = useState<"msg" | "raw">("msg");
  // The msg tab's text is what a quote is chosen in (DR-0062 §2).
  const quotable = useQuotableMark(true);
  // peer 側 bubble は thinking と同じ fold パターンに載せ、独立軸 "ccmsg"
  // (C トグル) で auto-open を制御する (defaultTimelineAutoOpen 参照)。
  const [foldOpen, setFoldOpen] = useCategoryOpen("ccmsg");
  const { from, to, msg: msgBody, ts, direct } = message;
  const isUser = isFromPerson(message);
  const isMatch = searchCtx !== undefined && searchCtx.words.length > 0;
  const innerBubble = (
    <div
      class={
        isUser
          ? "tl-bubble tl-bubble-right tl-bubble-ccmsg-user"
          : "tl-bubble tl-bubble-left tl-bubble-peer tl-bubble-ccmsg-peer"
      }
    >
      <div class="tl-bubble-body">
        <div class="tl-bubble-from">
          {isUser ? (
            <>
              <UserAvatar size={16} />
              User
            </>
          ) : (
            <DirectSenderLabel from={from} direct={direct} peers={peers} />
          )}
          {to !== undefined && to.length > 0 ? (
            <span class="msg-to">
              {" → "}
              {to.map((id, i) => (
                // id 重複があっても衝突しないよう `${id}-${i}` を key に混ぜる。
                <span key={`${id}-${i}`} class="msg-to-item">
                  {i > 0 ? ", " : null}
                  <DirectSessionLabel sid={id} peers={peers} />
                </span>
              ))}
            </span>
          ) : null}
          <span class="tl-ccmsg-direct-id">
            {direct.direction === "in"
              ? ` · ${direct.id}`
              : ` · ${direct.verb}${direct.replyTo ? ` ${direct.replyTo}` : ""}`}
          </span>
        </div>
        <Tabs
          class="tl-thinking-tabs"
          tabClass="tl-thinking-tab"
          label="ccmsg メッセージの表示"
          selected={tab}
          onSelect={setTab}
          items={[
            { id: "msg", label: "msg" },
            { id: "raw", label: "raw" },
          ]}
        />
        {tab === "msg" ? (
          // tl-ccmsg-msg: chat 様式の本文なので CSS の white-space: pre-wrap で
          // 単一改行を行分けとして見せる (markdown AST の段落内 "\n" は素の <p>
          // だと空白に潰れる)。文書様式の assistant markdown には波及させない。
          <div class={`tl-ccmsg-msg${quotable.mark}`} {...quotable.attributes}>
            <LinkedMarkdownView source={msgBody} ctx={undefined} restricted={isUser} />
          </div>
        ) : (
          <CopyablePreText
            class="tl-fold-body"
            text={direct.direction === "out" ? direct.command : rawText}
          />
        )}
        {direct.direction === "out" && direct.status === "failed" ? (
          <p class="tl-say-error">送信失敗: {direct.error}</p>
        ) : null}
        {direct.direction === "out" && direct.status === "unconfirmed" ? (
          <p class="tl-say-error">届いたか未確認: {direct.error}</p>
        ) : null}
        <CommentReplyRow />
      </div>
      <BubbleFooter ts={ts} now={now} />
    </div>
  );
  // 人からのメッセージは主役側なので右寄せ吹き出しをそのまま。
  // セッション発は thinking と同じ fold パターン (details + summary +
  // tl-guided) で包み、閉時は identicon + 名前の 1 行、開時はバブル (タブ /
  // LinkedMarkdownView) を見せる。fold 自体の左インデント・フォントサイズは
  // CSS 側 (.tl-ccmsg-fold / .tl-ccmsg-body) で thinking と揃える。
  const bubble = isUser ? (
    innerBubble
  ) : (
    <details
      class="tl-fold tl-ccmsg-fold"
      open={foldOpen}
      onToggle={(e) => setFoldOpen(e.currentTarget.open)}
    >
      {/* 閉時は thinking/agent と揃えた控えめな 1 行サマリ、開時は装飾を落として
       * 時刻 + `ccmsg` ラベルのみにする (バブルは本文側に出る)。送信者の
       * ラベルを組むため FoldSummary は使わず局所で組む。 */}
      {foldOpen ? (
        <summary>
          {ts ? <span class="tl-time">{formatClockTime(ts)}</span> : null}
          <span class="tl-fold-label">ccmsg</span>
        </summary>
      ) : (
        <summary class="tl-decorated-summary tl-ccmsg-summary">
          {ts ? <span class="tl-time">{formatClockTime(ts)}</span> : null}
          {/* agent decoration (`peer-message ← name`) と同じ寸法感の 1 行
           * (`ccmsg ← <avatar> <name>`)。詳細は展開後のバブル本体に任せる。 */}
          <span class="tl-fold-label tl-summary-decoration tl-ccmsg-summary-body">
            <span>ccmsg</span>
            {direct.direction === "out" ? (
              <span class="tl-direction-badge tl-direction-outbound">→</span>
            ) : (
              <span class="tl-direction-badge tl-direction-inbound">←</span>
            )}
            <strong class="tl-ccmsg-summary-name">
              <DirectSenderLabel from={from} direct={direct} peers={peers} />
            </strong>
          </span>
        </summary>
      )}
      <div class="tl-guided">
        <FoldGuide />
        <div class="tl-ccmsg-body">{innerBubble}</div>
      </div>
    </details>
  );
  if (!isMatch || !searchCtx) return bubble;
  return (
    <div
      class="tl-search-unit"
      data-search-key={searchKey}
      ref={(el) => searchCtx.registerRef(searchKey, el)}
    >
      {bubble}
    </div>
  );
}

/** A session named by its sid in a standalone-ccmsg bubble: the connected
 * peer's repo/ws label when the web UI knows it, the short sid otherwise. */
function DirectSessionLabel({ sid, peers }: { sid: string; peers: readonly PeerInfo[] }) {
  const peer = peers.find((p) => p.sid === sid);
  const repo = peer?.repository?.name;
  const ws = peer ? peerWorkspaceLabel(peer) : "";
  return (
    <>
      <Avatar seed={sid} size={16} />
      {repo ? (ws ? `${repo}/${ws}` : repo) : sid.slice(0, 8)}
    </>
  );
}

/** Sender half of a standalone-ccmsg bubble header: this session for its own
 * sends, the delivering session (or the person) for received ones. */
function DirectSenderLabel({
  from,
  direct,
  peers,
}: {
  from: string;
  direct: CcmsgMessage["direct"];
  peers: readonly PeerInfo[];
}) {
  if (direct.direction === "out") return <>このセッション</>;
  return <DirectSessionLabel sid={from} peers={peers} />;
}
