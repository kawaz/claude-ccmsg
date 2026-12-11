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
import { conversationRowTime, pushedPersonInput } from "../src/transcript-row.ts";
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

// A person's input, told by the push alone (the values observed of
// session.append, docs/findings/2026-10-28-session-append-vs-jsonl.md §5 and
// the event samples): a prompt the composer made (typed in the terminal, or
// filled in by the webui), by `prompt`, or by `delivery` when it went in
// while a tool ran. Not the prompts of other makers, nor the model's output
// or a tool's result (pushed again with no new line after `/compact`).
describe("pushedPersonInput", () => {
  test("a prompt the composer made, by prompt or by delivery", () => {
    expect(pushedPersonInput({ door: "prompt", origin: { kind: "composer" } })).toBe(true);
    expect(pushedPersonInput({ door: "delivery", origin: { kind: "composer" } })).toBe(true);
  });

  test("not a prompt of another maker or of none, nor any other door", () => {
    for (const kind of ["peer", "task-notification", "coordinator", "engine", "unclassified"]) {
      expect(pushedPersonInput({ door: "prompt", origin: { kind } })).toBe(false);
      expect(pushedPersonInput({ door: "delivery", origin: { kind } })).toBe(false);
    }
    expect(pushedPersonInput({ door: "prompt" })).toBe(false);
    expect(pushedPersonInput({ door: "queue", origin: { kind: "engine" } })).toBe(false);
    expect(pushedPersonInput({ door: "hook-context", origin: { kind: "hook" } })).toBe(false);
    expect(pushedPersonInput({ door: "response", origin: { kind: "model" } })).toBe(false);
    expect(pushedPersonInput({ door: "tool-result", origin: { kind: "tool" } })).toBe(false);
  });
});
