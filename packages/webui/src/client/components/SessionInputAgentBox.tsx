/** @jsxImportSource preact */
// The agent tab of a session's input (DR-0039 §6, DR-0035 §1): a text for the
// subagent whose Timeline is on screen. It goes by `user_message`, and is
// added to the subagent's next request as 「ユーザから (ccmsg 経由)」. The text
// is cleared only when the daemon says it was added (`appended`); otherwise
// it stays and the box says what came of the send. What is written is kept
// in memory by the subagent (tab-drafts.ts), not in localStorage.
import { useCallback, useState } from "preact/hooks";
import { useApp } from "../context.ts";
import {
  AGENT_INPUT_NOTE,
  type AgentInputOutcome,
  classifyAgentInputReply,
} from "./agent-input.ts";
import { hasPendingUpload, substitutePlaceholders } from "./composer-attachments.ts";
import { shouldSendOnKeyDown } from "./composer-keydown.ts";
import { AttachFileButton, ComposerAttachments } from "./ComposerAttachments.tsx";
import { ComposeViewTabs, useComposeView } from "./ComposePreview.tsx";
import { PasteButton } from "./PasteButton.tsx";
import { SendSplitButton } from "./SendSplitButton.tsx";
import { InputTextareaFrame, type InputBoxProps } from "./SessionInputFrame.tsx";
import { agentDraftKey } from "./tab-drafts.ts";
import { useAttachmentInput } from "./useAttachmentInput.ts";
import { useTabDraftBox } from "./useTabDraftBox.ts";

export function SessionInputAgentBox({
  sid,
  agentId,
  panel,
  busy,
  onBusy,
  onDone,
}: InputBoxProps & {
  /** The subagent the text goes to. */
  agentId: string;
}) {
  const { ws } = useApp();
  const box = useTabDraftBox(sid, agentDraftKey(agentId), true);
  const { text, attachments, edit } = box;
  // What came of the last send, unless it was added.
  const [outcome, setOutcome] = useState<AgentInputOutcome | null>(null);
  const view = useComposeView();
  const attachLocked = useCallback(() => busy, [busy]);
  const attach = useAttachmentInput({
    textareaRef: panel.textareaRef,
    content: box.content,
    edit,
    locked: attachLocked,
    text,
  });
  const uploading = hasPendingUpload(attachments);
  async function submit() {
    const body = text.trim();
    if (busy || body === "" || uploading) return;
    // 送ったら書く側に戻す (送れなかった時も、文を直すのは source で)。
    view.reset();
    onBusy(true);
    setOutcome(null);
    let result: AgentInputOutcome;
    try {
      result = classifyAgentInputReply(
        await ws.userMessage(sid, agentId, substitutePlaceholders(body, attachments)),
      );
    } catch {
      result = { kind: "failed", text: "daemon に繋がっていないため送れなかった。" };
    }
    onBusy(false);
    if (result.kind === "appended") {
      edit({ text: "", attachments: [] });
      onDone();
      return;
    }
    setOutcome(result);
  }
  return (
    <>
      <InputTextareaFrame
        panel={panel}
        cacheRing={null}
        view={view}
        text={text}
        attachments={attachments}
      >
        <textarea
          ref={panel.textareaRef}
          class="session-input-textarea"
          aria-label="subagent への入力"
          placeholder="⌘+Enter で送信"
          value={text}
          onInput={(e) =>
            edit({ text: e.currentTarget.value, attachments: box.content.current.attachments })
          }
          onKeyDown={(e) => {
            if (!shouldSendOnKeyDown(e)) return;
            e.preventDefault();
            void submit();
          }}
          onPaste={attach.onPaste}
          onDragOver={attach.onDragOver}
          onDrop={attach.onDrop}
          readOnly={busy}
          rows={4}
        />
      </InputTextareaFrame>
      <ComposerAttachments
        attachments={attachments}
        onRemove={attach.removeAttachment}
        disabled={busy}
      />
      <p class="session-input-agent-note">{AGENT_INPUT_NOTE}</p>
      {outcome !== null && outcome.kind !== "appended" ? (
        <div
          class={`session-input-notice session-input-notice-${outcome.kind === "unconfirmed" ? "warn" : "danger"}`}
          role="alert"
        >
          <p class="session-input-notice-detail">{outcome.text}</p>
        </div>
      ) : null}
      <div class="session-input-actions">
        <AttachFileButton onFiles={attach.attachFiles} disabled={busy} />
        <PasteButton view={view} onFiles={attach.attachFiles} disabled={busy} />
        <ComposeViewTabs view={view} />
        {/* A send to a subagent carries no effort (`user_message` has none),
         * and is neither a btw nor put in the queue: 送る stands alone. */}
        <SendSplitButton
          chosen="now"
          offered={false}
          runnable={text.trim() !== "" && !uploading}
          busy={busy}
          onChoose={() => {}}
          onRun={() => void submit()}
          runNote={uploading ? "アップロード中..." : undefined}
        />
      </div>
    </>
  );
}
