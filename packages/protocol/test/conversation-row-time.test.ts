// When a transcript line shows the conversation moving (DR-0053 §3, DR-0054
// §4): its time for a row of the conversation, none for a row Claude Code
// writes beside it as a process stops or starts (the queue's records, a row
// kept in the transcript only, a SessionStart hook's record). The one rule
// the webui's mark at the end of the Timeline and the daemon's
// `last_activity_at` read rows by.
//
// 何を保証するか:
//   - 会話の行 (人の入力・応答・tool の結果・ターンの終わりの system の行・他の event の hook の記録) は timestamp を返す
//   - queue-operation の行、queueTranscriptOnly: true の行、hookEvent が SessionStart の attachment の行は返さない
//   - 見分ける欄が Claude Code の書く形で読めない行は会話の行として扱う (timestamp を返す)
//   - timestamp の無い行・JSON でない行は返さない
import { describe, expect, test } from "bun:test";
import { conversationRowTime, pushedConversationRow } from "../src/transcript-row.ts";
import {
  assistantRow,
  attachmentRow,
  line,
  metadataRow,
  queueOperationRow,
  systemRow,
  userContentRow,
} from "./transcript-rows.ts";

const AT = "2027-02-03T04:05:06.000Z";

function hook(event: string): string {
  return line(
    attachmentRow(
      {
        type: "hook_success",
        hookName: `${event}:resume`,
        hookEvent: event,
        toolUseID: "t",
        content: "",
        command: "hook.sh",
        exitCode: 0,
        durationMs: 5,
        stdout: "",
        stderr: "",
      },
      { timestamp: AT },
    ),
  );
}

describe("conversationRowTime", () => {
  test("a row of the conversation answers its time", () => {
    expect(conversationRowTime(line(userContentRow("a question", { timestamp: AT })))).toBe(AT);
    expect(conversationRowTime(line(assistantRow({ timestamp: AT })))).toBe(AT);
    expect(conversationRowTime(line(systemRow({ timestamp: AT })))).toBe(AT);
    expect(conversationRowTime(hook("PostToolUse"))).toBe(AT);
  });

  test("the queue's records, a row kept in the transcript only and a SessionStart hook's record answer none", () => {
    expect(conversationRowTime(line(queueOperationRow({ timestamp: AT })))).toBeUndefined();
    expect(
      conversationRowTime(line(queueOperationRow({ operation: "dequeue", timestamp: AT }))),
    ).toBeUndefined();
    expect(
      conversationRowTime(
        line(
          userContentRow("<task-notification>\n</task-notification>", {
            timestamp: AT,
            origin: { kind: "task-notification" },
            queueTranscriptOnly: true,
          }),
        ),
      ),
    ).toBeUndefined();
    expect(conversationRowTime(hook("SessionStart"))).toBeUndefined();
  });

  test("a row whose telling fields do not read counts as the conversation's", () => {
    expect(
      conversationRowTime(
        line(userContentRow("a question", { timestamp: AT, queueTranscriptOnly: "yes" })),
      ),
    ).toBe(AT);
    expect(
      conversationRowTime(line(attachmentRow({}, { timestamp: AT, attachment: "not an object" }))),
    ).toBe(AT);
  });

  test("a line without a time, or not a row, answers none", () => {
    expect(
      conversationRowTime(line(metadataRow("last-prompt", { lastPrompt: "x" }))),
    ).toBeUndefined();
    expect(conversationRowTime("not json")).toBeUndefined();
    expect(conversationRowTime("")).toBeUndefined();
  });
});

// A push known to be the conversation's before its line is read: the model's
// output, a tool's result, a person's prompt. The rest (a queue's record, a
// SessionStart hook's record, the engine's notices, a prompt whose maker is
// not said) is the line's to say.
describe("pushedConversationRow", () => {
  test("the model's output, a tool's result and a person's prompt", () => {
    expect(pushedConversationRow({ door: "response" })).toBe(true);
    expect(pushedConversationRow({ door: "tool-result" })).toBe(true);
    expect(pushedConversationRow({ door: "prompt", origin: { kind: "human" } })).toBe(true);
  });

  test("not the rows a restart pushes, nor a prompt of another maker or none", () => {
    expect(pushedConversationRow({ door: "queue", origin: { kind: "engine" } })).toBe(false);
    expect(pushedConversationRow({ door: "hook-context", origin: { kind: "hook" } })).toBe(false);
    expect(pushedConversationRow({ door: "prompt", origin: { kind: "task-notification" } })).toBe(
      false,
    );
    expect(pushedConversationRow({ door: "prompt" })).toBe(false);
    expect(pushedConversationRow({ door: "attachment", origin: { kind: "engine" } })).toBe(false);
  });
});
