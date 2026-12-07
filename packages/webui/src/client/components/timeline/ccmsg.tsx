// ccmsg 経由のメッセージのバブル (本文の遅延取得を含む)。
import { useContext, useEffect, useState } from "preact/hooks";
import { type PeerInfo } from "@ccmsg/protocol";
import { type RoomState, ADMIN_ID } from "../../store.ts";
import { useApp } from "../../context.ts";
import { setBounded } from "../../bounded-map.ts";
import { Avatar, UserAvatar } from "../../avatar.tsx";
import { formatClockTime, memberLabel } from "../../utils.ts";
import { bubbleHue, filePathCtxForSender, MemberAvatar } from "../TimelineItem.tsx";
import {
  ccmsgUnitKey,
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

/** fold group 内で peer 発 ccmsg messages を描画する。
 * CcmsgBubble を再利用するため、boundary 側 (Timeline 直下) と同じ props を
 * 組み立て、共有状態は CcmsgRenderContext から受け取る。
 * 描画対象は分類フェーズの `ccmsgRenderTargets` で確定済みなので、ここでは
 * key の在否を読むだけにする (fold の開閉は Timeline 本体を再実行しないため、
 * render 中に dedup 状態を書き換えると 2 回目以降の pass で自身を消してしまう)。
 * u1 発は classifyBoundaryLine で boundary に格上げ済みだが、混じっても同じ
 * key 集合で dedup される。 */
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
              room={ctx.rooms.get(m.room)}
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
              room={ctx.rooms.get(m.room)}
              peers={ctx.peers}
            />
          </ItemRawToggle>
        );
      })}
    </>
  );
}

// DR-0027 §2 (Phase 1 lazy read cache): the daemon holds the canonical full
// message body in rooms/*.jsonl — transcript-model.ts's extraction only
// promises (room, mid, from, ts) + a best-effort recovered body (a truncated
// fragment's partial text, or the full text if it fit under the harness's
// notification size cap). CcmsgBubble looks the canonical body up with
// `ws.read(room, [mid])` on mount and swaps it in, so a "…(切り詰め)"
// fallback gets replaced by the real full text and a tool_result-detected
// send (Phase 2, from/msg initially empty) fills in from what the daemon
// actually stored.
//
// Cache lives at module scope rather than in store (DR-0027): this is a
// read-through of a daemon-owned canonical, not app state — reducers have nothing to touch. Values transition
// Promise<CcmsgReadBody | null> → CcmsgReadBody (success) or "failed" (room
// gone / daemon error / msg not found). A "failed" entry is retried on the
// next mount of a bubble for that key (the daemon might have come back) but
// still renders as a distinct failure state in between — a tool_result
// placeholder has no recovered body to fall back on, so the bubble must be
// able to say "couldn't fetch" instead of rendering blank. Keyed
// `${room}|m${mid}` (same shape as ccmsgDedupKey's canonical form) so the
// same key space is used for dedup and for look-up.
interface CcmsgReadBody {
  from: string;
  to?: readonly string[];
  msg: string;
  ts: string;
}
type CcmsgBodyCacheEntry = CcmsgReadBody | Promise<CcmsgReadBody | null> | "failed";
const CCMSG_BODY_CACHE = new Map<string, CcmsgBodyCacheEntry>();

/** 保持する (room, mid) 数の上限。1 セッションで開く transcript が増えるほど
 * 別々の key が積み上がり、値は msg 本文なので 1 件が小さいとも限らない。
 * 溢れた key は「まだ fetch していない」状態に戻るだけで、次にその bubble が
 * mount された時に read し直される (= "failed" と同じ復帰経路)。 */
const CCMSG_BODY_CACHE_MAX_ENTRIES = 256;

function setCcmsgBody(key: string, entry: CcmsgBodyCacheEntry): void {
  setBounded(CCMSG_BODY_CACHE, key, entry, CCMSG_BODY_CACHE_MAX_ENTRIES);
}

function ccmsgBodyCacheKey(room: string, mid: number): string {
  return `${room}|m${mid}`;
}

/** Kicks off a `ws.read(room, [mid])` on first mount for this (room, mid)
 * and returns the resolved body once available; `"failed"` once a read
 * settled without a body (room gone, daemon error, msg not stored) so
 * CcmsgBubble can render an explicit couldn't-fetch note for a tool_result
 * placeholder that has no recovered body of its own; undefined while
 * nothing has settled yet. A `"failed"` entry is retried on the next mount
 * (tab switch back, page section re-open — the daemon might have come
 * back) but not within the current one, so a dead room costs one read per
 * mount, not a render-loop of them. CcmsgBubble treats undefined as "use
 * the placeholder / recovered body from the extraction" so the bubble is
 * never blank — the swap is strictly an upgrade, never a downgrade. */
function useCcmsgBody(room: string, mid: number | undefined): CcmsgReadBody | "failed" | undefined {
  const { ws } = useApp();
  const [, force] = useState(0);
  useEffect(() => {
    if (mid === undefined) return;
    const key = ccmsgBodyCacheKey(room, mid);
    const cached = CCMSG_BODY_CACHE.get(key);
    // A resolved body never changes (daemon msgs are append-only), so it
    // needs no re-fetch. "failed" falls through to retry on this fresh mount.
    if (cached !== undefined && cached !== "failed" && !(cached instanceof Promise)) return;
    // If a Promise is already in flight for this key, subscribe to it —
    // multiple bubbles for the same (room, mid) (e.g. a tool_result send
    // + its subscribe teammate-message echo before dedup) share one read.
    let cancelled = false;
    const onSettle = () => {
      if (!cancelled) force((n) => n + 1);
    };
    if (cached instanceof Promise) {
      void cached.then(onSettle);
      return () => {
        cancelled = true;
      };
    }
    const p = ws
      .read(room, [mid])
      .then((resp) => {
        const m = resp.ok ? resp.msgs[0] : undefined;
        if (m === undefined) {
          setCcmsgBody(key, "failed");
          return null;
        }
        const body: CcmsgReadBody = {
          from: m.from,
          ...(m.to ? { to: m.to } : {}),
          msg: m.msg,
          ts: m.ts,
        };
        setCcmsgBody(key, body);
        return body;
      })
      .catch(() => {
        setCcmsgBody(key, "failed");
        return null;
      });
    setCcmsgBody(key, p);
    void p.then(onSettle);
    return () => {
      cancelled = true;
    };
  }, [room, mid, ws]);
  if (mid === undefined) return undefined;
  const c = CCMSG_BODY_CACHE.get(ccmsgBodyCacheKey(room, mid));
  return c !== undefined && !(c instanceof Promise) ? c : undefined;
}

// ccmsg メッセージ吹き出し。msg/raw 切替は thinking の言語タブと同じ UI 流儀
// で、raw には抽出元行の text segment 結合をそのまま出す (複数 msg が同じ行
// 由来の場合は共通の行全文を共有する — 各メッセージ個別の断片ではなく
// 「この行に何が書いてあったか」を確認するためのタブであるため、行単位で共通の全文が
// 適切)。
//
// from:u1 (ADMIN_ID) は RoomView TimelineItem の .msg-user と揃え、本物のユーザ
// 発話と同じ右寄せ・user 色で表示する。それ以外 (agent 発) は左寄せの peer 色。
export function CcmsgBubble({
  message,
  rawText,
  now,
  searchKey,
  searchCtx,
  room,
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
  /** ROOM チャットの MsgItem と同じ rich 表示 (identicon / memberLabel /
   * hue カラー / filepath-linker) をするための解決元。`message.room` の
   * RoomState は AppState.rooms 由来で、まだ届いていない (subscribe 前 /
   * 破棄済み) 場合は undefined — その時は id そのままの from 表記に
   * degrade する (アイコン非表示・memberLabel は id 返し・hue は from
   * id 自体を seed に fallback、これは ROOM 側 MsgItem と同じ挙動)。 */
  room: RoomState | undefined;
  peers: readonly PeerInfo[];
}) {
  const [tab, setTab] = useState<"msg" | "raw">("msg");
  // peer 側 bubble は thinking と同じ fold パターンに載せ、独立軸 "ccmsg"
  // (C トグル) で auto-open を制御する (defaultTimelineAutoOpen 参照)。
  const [foldOpen, setFoldOpen] = useCategoryOpen("ccmsg");
  // DR-0027 §2 Phase 1 lazy read: daemon-canonical body if known, otherwise
  // the placeholder / recovered body from the extraction. Fields fall back
  // individually (not all-or-nothing) so a tool_result-detected send (from
  // empty, ts = transcript ts) still shows the correct from as soon as read
  // resolves without waiting for msg. A settled-but-failed read (room gone /
  // msg not stored) keeps every recovered field and only replaces a body we
  // have nothing for with an explicit couldn't-fetch note — a bubble must
  // never render blank (DR-0027 §2.1's フォールバック requirement).
  const lookup = useCcmsgBody(message.room, message.mid);
  const body = lookup === "failed" ? undefined : lookup;
  const from = body?.from || message.from;
  const to = body?.to ?? message.to;
  const msgBody =
    body?.msg ||
    message.msg ||
    (lookup === "failed" ? `(本文を取得できません — #${message.room} は消えた可能性)` : "");
  const ts = body?.ts || message.ts;
  const isUser = from === ADMIN_ID;
  const direct = message.direct;
  // バルーン配色は ROOM 側 MsgItem と同じ bubbleHue (room 基準色 + room 内
  // member の等分割) で揃え、room 未解決時は無彩色にフォールバックする。
  const hue = isUser ? undefined : bubbleHue(room, from || message.from);
  // filePathCtxForSender は ROOM 側と同じ helper。room が未解決な場面では
  // undefined を返し LinkedMarkdownView が MarkdownView に degrade する
  // (プレーン表示、既存挙動と同じ)。
  const filePathCtx = room ? filePathCtxForSender(room, peers, from) : undefined;
  const isMatch = searchCtx !== undefined && searchCtx.words.length > 0;
  const innerBubble = (
    <div
      class={
        isUser
          ? "tl-bubble tl-bubble-right tl-bubble-ccmsg-user"
          : "tl-bubble tl-bubble-left tl-bubble-peer tl-bubble-ccmsg-peer"
      }
      style={hue !== undefined ? { "--member-hue": String(hue) } : undefined}
    >
      <div class="tl-bubble-body">
        <div class="tl-bubble-from">
          {isUser ? (
            <>
              <UserAvatar size={16} />
              {memberLabel(ADMIN_ID, room)}
            </>
          ) : direct ? (
            <DirectSenderLabel from={from} direct={direct} peers={peers} />
          ) : from ? (
            <>
              <MemberAvatar id={from} room={room} />
              {memberLabel(from, room)}
            </>
          ) : (
            "…"
          )}
          {(() => {
            // u1 (ADMIN_ID) は常時配信対象のため mention 表示から除外する (TimelineItem と同方針)。
            const shown = to?.filter((id) => id !== ADMIN_ID) ?? [];
            if (!shown.length) return null;
            return (
              <span class="msg-to">
                {" → "}
                {shown.map((id, i) => (
                  // ROOM 側 MsgItem と同構造の (avatar + name) ペア。id 重複が
                  // あっても衝突しないよう `${id}-${i}` を key に混ぜる。
                  <span key={`${id}-${i}`} class="msg-to-item">
                    {i > 0 ? ", " : null}
                    {direct ? (
                      <DirectSessionLabel sid={id} peers={peers} />
                    ) : (
                      <>
                        <MemberAvatar id={id} room={room} />
                        {memberLabel(id, room)}
                      </>
                    )}
                  </span>
                ))}
              </span>
            );
          })()}
          {direct ? (
            <span class="tl-ccmsg-direct-id">
              {direct.direction === "in"
                ? ` · ${direct.id}`
                : ` · ${direct.verb}${direct.replyTo ? ` ${direct.replyTo}` : ""}`}
            </span>
          ) : (
            <>
              {" · #"}
              {message.room}
              {message.mid === undefined ? null : `m${message.mid}`}
            </>
          )}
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
          <div class="tl-ccmsg-msg" data-comment-text="">
            <LinkedMarkdownView source={msgBody} ctx={filePathCtx} restricted={isUser} />
          </div>
        ) : (
          <CopyablePreText
            class="tl-fold-body"
            text={direct?.direction === "out" ? direct.command : rawText}
          />
        )}
        {direct?.direction === "out" && direct.status === "failed" ? (
          <p class="tl-say-error">送信失敗: {direct.error}</p>
        ) : null}
        {direct?.direction === "out" && direct.status === "unconfirmed" ? (
          <p class="tl-say-error">届いたか未確認: {direct.error}</p>
        ) : null}
        <CommentReplyRow />
      </div>
      <BubbleFooter ts={ts} now={now} />
    </div>
  );
  // u1 (自分の発話) は主役側なので従来通り右寄せ吹き出しをそのまま。
  // peer は thinking と同じ fold パターン (details + summary + tl-guided) で
  // 包み、閉時は identicon + 名前 + #room + preview の 1 行、開時は既存の
  // rich 表示 (hue / タブ / LinkedMarkdownView) を保つ。fold 自体の
  // 左インデント・フォントサイズは CSS 側 (.tl-ccmsg-fold / .tl-ccmsg-body)
  // で thinking と揃える。
  const bubble = isUser ? (
    innerBubble
  ) : (
    <details
      class="tl-fold tl-ccmsg-fold"
      open={foldOpen}
      onToggle={(e) => setFoldOpen(e.currentTarget.open)}
    >
      {/* 閉時は thinking/agent と揃えた控えめな 1 行サマリ、開時は装飾を落として
       * 時刻 + `ccmsg` ラベルのみにする (rich な hue バブルは本文側に出る)。
       * MemberAvatar / memberLabel が room 依存のため FoldSummary は使わず局所で組む。 */}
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
            {direct?.direction === "out" ? (
              <span class="tl-direction-badge tl-direction-outbound">→</span>
            ) : (
              <span class="tl-direction-badge tl-direction-inbound">←</span>
            )}
            {direct ? (
              <strong class="tl-ccmsg-summary-name">
                <DirectSenderLabel from={from} direct={direct} peers={peers} />
              </strong>
            ) : (
              <>
                {from ? <MemberAvatar id={from} room={room} /> : null}
                <strong class="tl-ccmsg-summary-name">
                  {from ? memberLabel(from, room) : "…"}
                </strong>
              </>
            )}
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
  if (sid === ADMIN_ID) return <>{memberLabel(ADMIN_ID, undefined)}</>;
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
  direct: NonNullable<CcmsgMessage["direct"]>;
  peers: readonly PeerInfo[];
}) {
  if (direct.direction === "out") return <>このセッション</>;
  return <DirectSessionLabel sid={from} peers={peers} />;
}
