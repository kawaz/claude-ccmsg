// What the comment tab and the agent tab of a session's input hold while
// not sent (DR-0062 §3, DR-0035 §1), by session and by what is written on: a
// comment's target, or the subagent written to. The tab chosen again on the
// same one goes on from it. Kept in memory for the page's life only (a
// reload forgets it), not in localStorage as the main tab's draft is
// (session-input-store.ts): one would stay there for every comment target
// and every subagent ever written to.
//
// Whether a comment's target has one is heard (subscribeTabDrafts /
// hasTabDraft, for useSyncExternalStore): the 返信 of a bubble left with
// something written on it shows so.
import type { AttachmentBoxContent } from "./useAttachmentInput.ts";

const drafts = new Map<string, Map<string, AttachmentBoxContent>>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** The key of what is written to the subagent `agentId` (a comment's target
 * has its own key, CommentWriting's). */
export function agentDraftKey(agentId: string): string {
  return `agent:${agentId}`;
}

/** Hear when a key comes to have a draft or stops having one
 * (useSyncExternalStore's subscribe). */
export function subscribeTabDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether something is kept for `key` of session `sid`
 * (useSyncExternalStore's snapshot). */
export function hasTabDraft(sid: string, key: string): boolean {
  return drafts.get(sid)?.has(key) === true;
}

/** What was written for `key` of session `sid`, null when nothing. */
export function loadTabDraft(sid: string, key: string): AttachmentBoxContent | null {
  return drafts.get(sid)?.get(key) ?? null;
}

/** Keep what the tab holds for `key` now. The attachments kept are the ones
 * uploaded (an upload not ended, or failed, is not: the box that started it
 * may be gone when it ends). Nothing in it (no text, no attachment) keeps
 * nothing. */
export function saveTabDraft(sid: string, key: string, content: AttachmentBoxContent): void {
  const attachments = content.attachments.filter(
    (a) => a.status === "done" && a.path !== undefined,
  );
  if (content.text.trim() === "" && attachments.length === 0) {
    clearTabDraft(sid, key);
    return;
  }
  const session = drafts.get(sid) ?? new Map<string, AttachmentBoxContent>();
  const had = session.has(key);
  session.set(key, { text: content.text, attachments });
  drafts.set(sid, session);
  if (!had) notify();
}

/** Forget what was written for `key` (it was sent, or kept as a comment). */
export function clearTabDraft(sid: string, key: string): void {
  const session = drafts.get(sid);
  if (session === undefined || !session.delete(key)) return;
  if (session.size === 0) drafts.delete(sid);
  notify();
}

/** For the tests: a new page. */
export function resetTabDrafts(): void {
  drafts.clear();
  notify();
}
