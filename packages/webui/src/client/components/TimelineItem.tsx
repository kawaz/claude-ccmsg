import type { MsgEvent, PeerInfo, StorageEvent } from "@ccmsg/protocol";
import type { SayReadState } from "../say-read.ts";
import type { ComponentChildren } from "preact";
import { ADMIN_ID } from "../store.ts";
import type { RoomState } from "../store.ts";
import { anchorId, messageHref, roomHref } from "../locator.ts";
import { formatDuration, formatMsgTime, memberLabel } from "../utils.ts";
import { useSecondTick } from "../useSecondTick.ts";
import { Avatar, UserAvatar, hueForSeed } from "../avatar.tsx";
import { shouldRenderAsMarkdown } from "./timeline-item-markdown.ts";
import type { FilePathResolveCtx } from "../filepath-ref.ts";
import { LinkedMarkdownView } from "../filepath-linker.tsx";

/** A member's avatar shown next to its label in msg-meta. Used both for the
 * message sender (`from`) and for each mention target in `to`, so the
 * `→ X, Y, Z` mention list reads symmetrically with the sender.
 * `room.membersById` keeps a member's row after they leave (`left: true`, see
 * store.ts's foldRoomLog "leave" case — the row is flipped, never deleted),
 * so this resolves a sid for messages / mentions involving members who have
 * since left the room, not just currently-active ones. ADMIN_ID gets the fixed
 * UserAvatar (seed-independent, same convention as MemberChip); an unknown id
 * (member row somehow absent — shouldn't happen but the log is the source of
 * truth, not membersById) renders no icon rather than guessing a seed. */
export function MemberAvatar({ id, room }: { id: string; room: RoomState | undefined }) {
  if (id === ADMIN_ID) return <UserAvatar size={16} />;
  const sid = room?.membersById.get(id)?.sid;
  if (!sid) return null;
  return <Avatar seed={sid} size={16} />;
}

/** バルーン配色の hue: **アイコンの色は使わない**。
 * room id (`rN`) をシードに room ごとの基準色 cR を決め、そこから room 内の
 * member index で等分割する:
 *
 *   `cN = hue(cR) + 360 * N / A`  (N = member id `aN` の N、A = room の
 *   非 admin member 数)
 *
 * アイコン由来 hue と第 2 アクセント hue を混ぜると色が増えすぎて視認性が
 * 落ちるため色数を抑えている。room 内で必ず等間隔に分離し、room が違えば
 * 基準色から違う。u1 (admin) は A から除外。room / member 未解決や id が
 * `aN` 形式でない場合は基準色 cR をそのまま返す。 */
export function bubbleHue(room: RoomState | undefined, fromId: string): number | undefined {
  if (!room) return undefined;
  const base = hueForSeed(room.id);
  if (fromId === ADMIN_ID) return base;
  // N = member id `aN` の N、A = room の非 admin member 数。alive かどうかは
  // 見ない — active 数を分母にすると、room を離れたエージェントの過去発言が
  // 色を失ったり残った member と衝突したりするため。id 由来の N は離脱後も
  // 不変なので過去ログの色が保たれる。
  const match = /^a(\d+)$/.exec(fromId);
  if (!match) return base;
  let a = 0;
  for (const m of room.membersById.values()) {
    if (m.role !== "admin") a++;
  }
  if (a === 0) return base;
  return (base + (360 * Number(match[1])) / a) % 360;
}

/** The repository a user-authored (u1) message in this room refers to when it
 * writes `#N`: the room's session members share it in the common case (a room
 * is a conversation about one repo), so take the first member that announced
 * one. `undefined` when no member did — `#N` then stays plain text, same as
 * for an agent message from a repo-less session. */
export function issueRepoForRoom(room: RoomState): string | undefined {
  for (const member of room.membersById.values()) {
    if (member.repo) return member.repo;
  }
  return undefined;
}

/** Resolve the sender-scoped `FilePathResolveCtx` used to linkify
 * `filepath[:LINE[:COL]]` code spans in the message body. Returns `undefined`
 * when we can't attribute the message to a session with a known cwd —
 * MarkdownView then renders inline code plainly. Kept as a pure function on
 * top of `MemberInfo` + `PeerInfo[]` so it's trivially testable in isolation. */

export function filePathCtxForSender(
  room: RoomState,
  peers: readonly PeerInfo[],
  from: string,
): FilePathResolveCtx | undefined {
  if (from === ADMIN_ID) return undefined;
  const member = room.membersById.get(from);
  if (!member) return undefined;
  // MemberEvent already carries cwd — that's enough for a resolver context
  // even if the peer disconnected (state.peers row would be gone) since we
  // only need repo_root beyond that, and its absence just means "no
  // repo-root rebase, cwd is the tree base".
  const peer = peers.find((p) => p.sid === member.sid);
  return { sid: member.sid, cwd: member.cwd, repoRoot: peer?.repo_root, repo: member.repo };
}

/** The `msg` event's rendering — hoisted into its own component so the
 * filepath-linkifier hooks (used inside `LinkedMarkdownView`) have a stable
 * call-order across renders. Every other event type stays inline in
 * TimelineItem because it doesn't need hooks. */
function MsgItem({
  event,
  room,
  peers,
  now,
}: {
  event: MsgEvent;
  room: RoomState;
  peers: readonly PeerInfo[];
  now: number;
}) {
  const isUser = event.from === ADMIN_ID;
  // バルーン配色は room 基準色 + member index 等分割 (アイコン色は参照しない、
  // 詳細は bubbleHue 参照)。u1 (msg-user) は --user-bubble-bg で区別する。
  const hue = isUser ? undefined : bubbleHue(room, event.from);

  const filePathCtx = filePathCtxForSender(room, peers, event.from);
  const renderAsMarkdown = shouldRenderAsMarkdown(event.from);

  return (
    <div
      class={"msg" + (isUser ? " msg-user" : "")}
      id={anchorId(room.id, event.mid)}
      style={hue !== undefined ? { "--member-hue": String(hue) } : undefined}
    >
      <div class="msg-meta">
        <MemberAvatar id={event.from} room={room} />
        <span class="msg-from">{memberLabel(event.from, room)}</span>
        {(() => {
          // u1 (ADMIN_ID) は常に全配信を受けるため、agent 同士の会話に "→ u1" を
          // 毎回出すのはノイズになる。表示上は除外し、除外後が空 (u1 単独宛) なら
          // → 表記自体を省略する。
          const displayTo = event.to?.filter((id) => id !== ADMIN_ID) ?? [];
          return displayTo.length ? (
            <span class="msg-to">
              →{" "}
              {displayTo.map((id, i) => (
                // ": " 区切りテキストとアイコン+名前ペアを混ぜる。key は id 単体だと
                // 同一 id が to に重複した時に衝突するので `${id}-${i}` にする
                // (protocol 的には重複しない想定だが、防御的に i を混ぜる)。
                <span key={`${id}-${i}`} class="msg-to-item">
                  {i > 0 ? ", " : null}
                  <MemberAvatar id={id} room={room} />
                  {memberLabel(id, room)}
                </span>
              ))}
            </span>
          ) : null;
        })()}
        {/* 年月日 + 時刻 + 相対時間: 時刻だけだと日を跨いだ msg の古さが読めない。
         * now は RoomView の useNow (3 分おきの雑更新)。 */}
        <span class="msg-time">{formatMsgTime(event.ts, now)}</span>
        <a class="msg-anchor" href={messageHref(room.id, event.mid)}>
          #{room.id}-m{event.mid}
        </a>
      </div>
      <div class="msg-body">
        {renderAsMarkdown ? (
          // Only agent-authored markdown messages carry file-path links; user
          // (u1) messages fall through to restricted mode below, which keeps
          // `#N` issue links but no file-path linker.
          <LinkedMarkdownView source={event.msg} ctx={filePathCtx} />
        ) : (
          // User-authored msgs get restricted markdown — only inline code /
          // fenced blocks / blockquotes render as markdown; everything else
          // (headings, lists, emphasis, autolinks, HTML) stays verbatim so
          // `#123` doesn't become an H1 and `<R G B>` keeps its brackets.
          <LinkedMarkdownView
            source={event.msg}
            ctx={undefined}
            restricted
            issueRepo={issueRepoForRoom(room)}
          />
        )}
      </div>
    </div>
  );
}

/** A `say` call's bubble in its session's Timeline (DR-0045 §7). Reads as a
 * message rather than as a thin status line because it carries what the
 * machine actually said, as the model wrote it. A say outside read tracking
 * shows a muted bell with no control. The 既読 button is the only way the
 * unread 🔔 in the Sessions list goes away, so it stays visible until read and
 * then reports the read rather than vanishing (a disappearing control leaves
 * the reader unsure whether the click landed). The button marks this say
 * alone; every unread say at once is the 🔔 filter's 全て既読 (DR-0050 §4). */
export function SayCallBubble({
  text,
  ts,
  now,
  read,
  sender,
}: {
  text: string;
  ts: string;
  now: number;
  read: SayReadState;
  /** See SayBubble's `sender`. */
  sender?: string;
}) {
  return (
    <SayBubble
      label="say"
      text={text}
      ts={ts}
      now={now}
      {...(sender !== undefined ? { sender } : {})}
      acked={read.kind !== "unread"}
      read={
        read.kind === "unread" ? (
          <button type="button" class="say-read-btn" onClick={read.onRead}>
            既読
          </button>
        ) : read.kind === "read" ? (
          <span class="say-read-done">既読</span>
        ) : undefined
      }
    />
  );
}

/** The 🔔 bubble itself, shared by the transcript's `say` call, the `say`
 * row an existing 1on1 room holds, and the transcript's PushNotification
 * call. `acked` turns the bell into 🔕 for a say that is not unread; the
 * bubble looks the same either way. `read` is the footer's read control; a
 * bubble outside read tracking passes neither. */
export function SayBubble({
  label,
  text,
  ts,
  now,
  acked = false,
  read,
  sender,
}: {
  label: string;
  text: string;
  ts: string;
  now: number;
  acked?: boolean;
  read?: ComponentChildren;
  /** Who said it when not the main thread: a subagent or teammate
   * (`🤖 <name> (model/effort)`, DR-0050 §10). In the label's row, so the
   * bubble gains no row for it. */
  sender?: string;
}) {
  return (
    <div class="say">
      <div class="say-meta">
        <span class="say-icon" aria-hidden="true">
          {acked ? "🔕" : "🔔"}
        </span>
        {/* The sender sits inside the label's span: .say-meta lays its
            children straight onto the bubble's grid, so a sibling would be a
            row of its own. */}
        <span class="say-from">
          {label}
          {sender !== undefined ? <span class="say-sender">{sender}</span> : null}
        </span>
      </div>
      {/* Rendered as plain text: this is the literal text handed to the
          speech / notification, so markdown-ish characters in it are literal,
          not formatting. */}
      <div class="say-body">{text}</div>
      {/* 時刻は本文の下: TL の吹き出し (.tl-bubble-footer) も ROOM 側の慣習も
          「発言のあとに時刻」のため、say だけ右上に置くと浮く。既読操作も
          同じ足元の行にまとめる。 */}
      <div class="say-footer">
        <span class="say-time">{formatMsgTime(ts, now)}</span>
        {read}
      </div>
    </div>
  );
}

/** The session's main thread is answering a turn now, as its hooks module
 * said the moment the turn started (DR-0035 §3). It sits at the end of the
 * Timeline, where the answer will land: the transcript writes an answer's row
 * only once the answer is done, so without this nothing there would show the
 * turn running. `abort` is the 中断 button beside it that stops the turn
 * (DR-0044 §4), absent where there is none to offer. */
export function TurnRespondingRow({
  since,
  abort,
}: {
  since: string;
  abort?: { disabled: boolean; onPress: () => void };
}) {
  const now = useSecondTick();
  const elapsed = formatDuration(now - new Date(since).getTime());
  return (
    <div class="tl-turn-responding" role="status" title={`応答中 …${elapsed}`}>
      <span class="tl-turn-responding-dot" aria-hidden="true" />
      <span>応答中</span>
      <span class="tl-turn-responding-since">…{elapsed}</span>
      {abort !== undefined ? (
        <button
          type="button"
          class="tl-turn-abort"
          title="応答を中断"
          disabled={abort.disabled}
          onClick={abort.onPress}
        >
          中断
        </button>
      ) : null}
    </div>
  );
}

export function TimelineItem({
  event,
  room,
  peers,
  now,
}: {
  event: StorageEvent;
  room: RoomState;
  peers: readonly PeerInfo[];
  now: number;
}) {
  switch (event.type) {
    case "msg":
      return <MsgItem event={event} room={room} peers={peers} now={now} />;
    case "say":
      // An existing 1on1 room's say, read-only like the room (DR-0035 §2):
      // no read control, since unread tracking is the daemon's, by the
      // transcript's say calls.
      return <SayBubble label="say" text={event.text} ts={event.ts} now={now} />;
    case "member":
      return <div class="event event-member">+ {memberLabel(event.id, room)} が参加</div>;
    case "leave":
      return <div class="event event-leave">− {memberLabel(event.id, room)} が退出</div>;
    case "title":
      return <div class="event event-title">title: {event.title}</div>;
    case "archive":
      return (
        <div class="event event-archive">
          {event.archived ? "📥 アーカイブされました" : "アーカイブ解除されました"}
        </div>
      );
    case "next":
      return (
        <div class="event event-link">
          <a href={roomHref(event.room)}>→ 次スレ {event.room}</a>
        </div>
      );
    case "prev":
      return (
        <div class="event event-link">
          <a href={roomHref(event.room)}>← 前スレ {event.room}</a>
        </div>
      );
    default:
      return <div class="event">{JSON.stringify(event)}</div>;
  }
}
