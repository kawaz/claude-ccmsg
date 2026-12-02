// What a comment form held when it closed (DR-0062 §3), by session and by
// what it is on: the form opened again on the same target goes on from it.
// Kept for the page's life only (a reload forgets it), as the FAB's sends in
// flight are (session-input-store.ts): the form and the screen that opens it
// come and go (another target, another session), the page stays.
//
// Whether a target has one is heard (subscribeFormDrafts / hasFormDraft, for
// useSyncExternalStore): the 返信 that opens a form left with something in it
// shows so while the form is closed.
import type { AttachmentBoxContent } from "../useAttachmentInput.ts";

const drafts = new Map<string, Map<string, AttachmentBoxContent>>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Hear when a target comes to have a draft or stops having one
 * (useSyncExternalStore's subscribe). */
export function subscribeFormDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether the form on `key` of session `sid` holds something kept
 * (useSyncExternalStore's snapshot). */
export function hasFormDraft(sid: string, key: string): boolean {
  return drafts.get(sid)?.has(key) === true;
}

/** What the form on `key` of session `sid` held, null when nothing. */
export function loadFormDraft(sid: string, key: string): AttachmentBoxContent | null {
  return drafts.get(sid)?.get(key) ?? null;
}

/** Keep what the form on `key` holds now. The attachments kept are the ones
 * uploaded (an upload not ended, or failed, is not: the form that started it
 * is gone when it ends). Nothing in it (no text, no attachment) keeps
 * nothing. */
export function saveFormDraft(sid: string, key: string, content: AttachmentBoxContent): void {
  const attachments = content.attachments.filter(
    (a) => a.status === "done" && a.path !== undefined,
  );
  if (content.text.trim() === "" && attachments.length === 0) {
    clearFormDraft(sid, key);
    return;
  }
  const session = drafts.get(sid) ?? new Map<string, AttachmentBoxContent>();
  const had = session.has(key);
  session.set(key, { text: content.text, attachments });
  drafts.set(sid, session);
  if (!had) notify();
}

/** Forget what the form on `key` held (its comment was kept). */
export function clearFormDraft(sid: string, key: string): void {
  const session = drafts.get(sid);
  if (session === undefined || !session.delete(key)) return;
  if (session.size === 0) drafts.delete(sid);
  notify();
}

/** For the tests: a new page. */
export function resetCommentFormDrafts(): void {
  drafts.clear();
  notify();
}
