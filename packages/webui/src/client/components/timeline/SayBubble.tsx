// The 🔔 bubble of a `say` / PushNotification call in the session's Timeline.
import type { ComponentChildren } from "preact";
import type { SayReadState } from "../../say-read.ts";
import { formatMsgTime } from "../../utils.ts";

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

/** The 🔔 bubble itself, shared by the transcript's `say` call and the
 * transcript's PushNotification call. `acked` turns the bell into 🔕 for a say that is not unread; the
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
      {/* 時刻は本文の下: TL の吹き出し (.tl-bubble-footer) が「発言のあとに
          時刻」のため、say だけ右上に置くと浮く。既読操作も同じ足元の行に
          まとめる。 */}
      <div class="say-footer">
        <span class="say-time">{formatMsgTime(ts, now)}</span>
        {read}
      </div>
    </div>
  );
}
