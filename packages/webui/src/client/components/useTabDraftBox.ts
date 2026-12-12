// The text and attachments of a tab of a session's input that keeps what is
// written in memory (the comment tab, the agent tab): see tab-drafts.ts.
import { useCallback, useLayoutEffect, useRef } from "preact/hooks";
import { loadTabDraft, saveTabDraft } from "./tab-drafts.ts";
import { useAttachmentBox, type AttachmentBoxContent } from "./useAttachmentInput.ts";

/** A tab's box for `key` of session `sid`: it starts from `start` when given
 * (an unsent comment being changed starts from the comment), else from what
 * was written for `key` before, and while `kept` each edit is kept as
 * `key`'s draft. An upload that ends after the box is gone is not kept (the
 * draft is what the box showed). */
export function useTabDraftBox(
  sid: string,
  key: string,
  kept: boolean,
  start?: AttachmentBoxContent,
): ReturnType<typeof useAttachmentBox> {
  const box = useAttachmentBox(
    () => start ?? loadTabDraft(sid, key) ?? { text: "", attachments: [] },
  );
  const live = useRef(true);
  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const boxEdit = box.edit;
  const edit = useCallback(
    (next: AttachmentBoxContent) => {
      boxEdit(next);
      if (live.current && kept) saveTabDraft(sid, key, next);
    },
    [boxEdit, kept, sid, key],
  );
  return { text: box.text, attachments: box.attachments, content: box.content, edit };
}
