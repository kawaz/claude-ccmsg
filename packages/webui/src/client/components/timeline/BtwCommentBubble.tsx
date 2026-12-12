/** @jsxImportSource preact */
// A btw comment in the session's Timeline (DR-0062 §12, §14): what the person
// asked, drawn as their comment, and what the session's fork answered, below
// it in the bubble of an agent's reply, each with the btw badge, since
// neither is in the session's conversation. Drawn from the comment records
// the daemon pushes; it holds no position, bookmark or row of its own.
import type { ErrorResponse, ForkUsage } from "@ccmsg/protocol";
import { useState } from "preact/hooks";
import type { PlacedBtw } from "../../btw-slots.ts";
import { commentErrorText, NOT_CONNECTED_TEXT } from "../../comment-view.ts";
import { useApp } from "../../context.ts";
import { MarkdownView } from "../../markdown-view.tsx";
import { CopyablePreText } from "../CodeCopyFrame.tsx";
import { useSecondTick } from "../../useSecondTick.ts";
import { formatDuration } from "../../utils.ts";
import { BodyViewTabs } from "./bubbles.tsx";
import { BubbleFooter } from "./BubbleFooter.tsx";
import { useQuotableMark } from "./comment-quotes.tsx";
import {
  BtwBadge,
  CommentBubble,
  CommentReplyRow,
  CommentTargetScope,
  ThreadNumberMark,
  ThreadResolveRow,
} from "./comments.tsx";

/** What a fork cost, for the footer: the input read from the session's
 * prompt cache first (whether the fork kept the cache), then the rest. */
export function btwUsageText(usage: ForkUsage | undefined): string | null {
  if (usage === undefined) return null;
  const n = (count: number): string => count.toLocaleString("en-US");
  return (
    `cache read ${n(usage.cache_read_input_tokens)} / write ${n(usage.cache_creation_input_tokens)}` +
    ` / in ${n(usage.input_tokens)} / out ${n(usage.output_tokens)}`
  );
}

/** The answer's text drawn as markdown: what a quote is chosen in once the
 * answer takes a reply (its bubble provides the target then). */
function BtwAnswerText({ text }: { text: string }) {
  const quotable = useQuotableMark(true);
  return (
    <div class={`tl-btw-answer-text${quotable.mark}`} {...quotable.attributes}>
      <MarkdownView source={text} />
    </div>
  );
}

/** The line under a running btw: how long it has run, and 取り消し. Its own
 * second tick, mounted only while the btw runs. */
function BtwRunning({
  since,
  pending,
  onCancel,
}: {
  since: string;
  pending: boolean;
  onCancel: () => void;
}) {
  const now = useSecondTick();
  return (
    <div class="tl-btw-running" role="status">
      <span class="tl-turn-responding-dot" aria-hidden="true" />
      <span>btw 応答中…{formatDuration(now - Date.parse(since))}</span>
      <button
        type="button"
        class="tl-turn-abort"
        title="この btw を取り消す"
        disabled={pending}
        onClick={onCancel}
      >
        取り消し
      </button>
    </div>
  );
}

/** A btw comment in the session's Timeline (DR-0062 §12, §14): its question
 * drawn as the person's comment is (what it is on, the text chosen, its
 * text; 編集 while not sent; the btw badge in its head), and
 * below it the fork's answer in the bubble of an agent's reply
 * (CommentReplyBubble's frame, ground and spacing), the btw badge at its
 * head, since neither is in the session's conversation. An answer that ended
 * takes a reply (返信, and a choice in it); one that failed or was canceled is
 * asked again (もう一度聞く), the attempts before the last folded to their
 * reason (P30). The question and the answer each carry the thread's ✔️ / ✅
 * at the right end of the body's bottom row (P14). The answer's text has the
 * md | source tabs of a reply's bubble at its foot. Drawn from the records
 * the daemon pushes. */
export function BtwCommentBubble({ btw, now }: { btw: PlacedBtw; now: number }) {
  const { ws } = useApp();
  const { question, answers } = btw;
  const sid = question.session_id;
  const last = answers.at(-1);
  const earlier = answers.slice(0, -1);
  // A press of 取り消し / もう一度聞く, this tab's only: the records say the rest.
  const [press, setPress] = useState<{ pending: boolean; failure: string | null }>({
    pending: false,
    failure: null,
  });
  const [source, setSource] = useState(false);
  // A cancel that went keeps its button off until the answer ends; a retry
  // that went brings a new answer with its own.
  async function run(
    action: () => Promise<{ ok: true } | ErrorResponse>,
    op: "send" | "settle",
    keep: boolean,
  ) {
    setPress({ pending: true, failure: null });
    let failure: string | null = null;
    try {
      const reply = await action();
      if (!reply.ok) failure = commentErrorText(op, reply.error);
    } catch {
      failure = NOT_CONNECTED_TEXT;
    }
    setPress({ pending: failure === null && keep, failure });
  }
  const answerText = last?.body ?? "";
  const running = last?.status === "running";
  const ended = last !== undefined && (last.status === "failed" || last.status === "canceled");
  // Sent and no answer recorded yet.
  const waiting = question.status === "sending" && !running;
  const runsAs = [last?.model, last?.effort].filter((part) => part !== undefined).join(" / ");
  const usage = btwUsageText(last?.usage);
  const askedAt = question.sent?.at ?? question.written.at;
  const took =
    last?.ended_at !== undefined
      ? formatDuration(Date.parse(last.ended_at) - Date.parse(last.written.at))
      : null;
  return (
    <div
      class="tl-btw"
      role="group"
      aria-label="btw"
      data-comment-kind="btw"
      data-unsent={question.status === "draft" ? "" : undefined}
      data-btw-status={last?.status}
      data-comment-cid={question.cid}
    >
      <CommentBubble cid={question.cid} ts={askedAt} now={now} />
      {earlier.map((answer) => (
        <p key={answer.cid} class="tl-btw-attempt">
          {answer.error ?? answer.status}
        </p>
      ))}
      {last !== undefined || waiting ? (
        <CommentTargetScope
          target={
            last !== undefined && last.status === "done"
              ? { key: `c:${last.cid}`, anchor: { kind: "comment", cid: last.cid } }
              : undefined
          }
        >
          <div
            class="tl-bubble tl-bubble-left tl-bubble-assistant tl-bubble-comment-reply tl-btw-answer"
            data-comment-cid={last?.cid}
          >
            <div class="tl-bubble-body">
              <div class="tl-comment-on tl-comment-reply-head">
                <BtwBadge />
                <ThreadNumberMark cid={question.cid} />
              </div>
              {answerText === "" ? null : source ? (
                <CopyablePreText class="tl-bubble-source" text={answerText} />
              ) : (
                <BtwAnswerText text={answerText} />
              )}
              {waiting ? (
                <div class="tl-btw-running" role="status">
                  <span class="tl-turn-responding-dot" aria-hidden="true" />
                </div>
              ) : null}
              {running ? (
                <BtwRunning
                  since={last.written.at}
                  pending={press.pending}
                  onCancel={() => {
                    void run(() => ws.commentBtwCancel(sid, last.cid), "settle", true);
                  }}
                />
              ) : null}
              {ended ? (
                <div class="tl-btw-ended">
                  {last.error !== undefined ? (
                    <p class="tl-btw-error" role="alert">
                      {last.error}
                    </p>
                  ) : null}
                  <button
                    type="button"
                    class="tl-btw-retry"
                    disabled={press.pending}
                    onClick={() => {
                      void run(() => ws.commentBtwRetry(sid, question.cid), "send", false);
                    }}
                  >
                    もう一度聞く
                  </button>
                </div>
              ) : null}
              {press.failure !== null ? (
                <p class="tl-btw-error" role="alert">
                  {press.failure}
                </p>
              ) : null}
              {last === undefined ? null : last.status === "done" ? (
                <CommentReplyRow resolve={last.cid} />
              ) : (
                <ThreadResolveRow cid={last.cid} />
              )}
            </div>
            {answerText === "" ? null : (
              <BubbleFooter>
                <BodyViewTabs
                  source={source}
                  onSelect={setSource}
                  mdTitle="markdown として表示"
                  sourceTitle="markdown の原文を表示 (コピペ用)"
                />
              </BubbleFooter>
            )}
          </div>
        </CommentTargetScope>
      ) : null}
      {runsAs !== "" || took !== null || usage !== null ? (
        <div class="tl-btw-footer">
          {runsAs !== "" ? <span>{runsAs}</span> : null}
          {took !== null ? <span>{took}</span> : null}
          {usage !== null ? <span>{usage}</span> : null}
        </div>
      ) : null}
    </div>
  );
}
