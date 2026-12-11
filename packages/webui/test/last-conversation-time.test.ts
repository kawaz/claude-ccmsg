// When the conversation last moved, for the mark of the time since the last
// turn at the end of the Timeline (DR-0054 §4): the last row of the loaded
// window that is the conversation's, not one Claude Code writes as a process
// stops or starts (the queue's records, a row kept in the transcript only, a
// SessionStart hook's record). A row that cannot be told apart from the
// conversation's counts as the conversation's.
import { describe, expect, test } from "bun:test";
import {
  assistantContentRow,
  attachmentRow,
  line,
  metadataRow,
  queueOperationRow,
  systemRow,
  textBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import { lastConversationTime } from "../src/client/last-conversation-time.ts";

const ANSWERED = "2027-03-04T05:06:07.000Z";
const TURN_ENDED = "2027-03-04T05:06:07.050Z";
const STOPPED = "2027-03-04T19:41:10.000Z";
const STARTED = "2027-03-04T19:41:12.000Z";
const PROMPTED = "2027-03-04T19:45:00.000Z";

/** The rows of a turn that ended at TURN_ENDED. */
const TURN = [
  line(userContentRow("a question", { timestamp: "2027-03-04T05:05:00.000Z" })),
  line(assistantContentRow([textBlock("an answer")], { timestamp: ANSWERED })),
  line(systemRow({ timestamp: TURN_ENDED })),
];

/** A notice of background tasks, as Claude Code writes one. */
function taskNotice(status: string): string {
  return `<task-notification>\n<task-id>b0000001</task-id>\n<status>${status}</status>\n<summary>a task</summary>\n</task-notification>`;
}

/** What the process that stops writes: the notices of the tasks it kills,
 * queued and taken out without a turn. */
const STOP_ROWS = [
  line(
    queueOperationRow({ operation: "enqueue", content: taskNotice("killed"), timestamp: STOPPED }),
  ),
  line(queueOperationRow({ operation: "dequeue", timestamp: STOPPED })),
];

/** A SessionStart hook's record (`hook_success`, or the context it adds). */
function sessionStartHook(at: string, type = "hook_success"): string {
  return line(
    attachmentRow(
      type === "hook_success"
        ? {
            type,
            hookName: "SessionStart:resume",
            hookEvent: "SessionStart",
            toolUseID: "t",
            content: "",
            command: "hook.sh",
            exitCode: 0,
            durationMs: 5,
            stdout: "",
            stderr: "",
          }
        : {
            type,
            hookName: "SessionStart",
            hookEvent: "SessionStart",
            toolUseID: "t",
            content: ["a note"],
          },
      { timestamp: at },
    ),
  );
}

/** The metadata rows Claude Code appends at the end (no timestamp). */
const TAIL_METADATA = [
  line(metadataRow("last-prompt", { lastPrompt: "a question" })),
  line(metadataRow("custom-title", { customTitle: "a title" })),
];

describe("lastConversationTime", () => {
  test("the last row of a turn, past the metadata rows without a time", () => {
    expect(lastConversationTime([...TURN, ...TAIL_METADATA])).toBe(Date.parse(TURN_ENDED));
  });

  // A restart, by a person or by the daemon: the stopping process queues the
  // notices of the tasks it kills, and the new one runs its SessionStart
  // hooks and keeps the notice of the tasks it found stopped in the
  // transcript only. None of it is the conversation's.
  test("after a restart, the last row of the conversation, not the rows of the stop and the start", () => {
    const lines = [
      ...TURN,
      ...STOP_ROWS,
      line(
        queueOperationRow({
          operation: "enqueue",
          content: taskNotice("stopped"),
          timestamp: STARTED,
        }),
      ),
      sessionStartHook(STARTED),
      line(queueOperationRow({ operation: "dequeue", timestamp: STARTED })),
      line(
        userContentRow(taskNotice("stopped"), {
          timestamp: STARTED,
          origin: { kind: "task-notification" },
          promptSource: "system",
          queueTranscriptOnly: true,
          rowSource: "harness",
        }),
      ),
      ...TAIL_METADATA,
    ];
    expect(lastConversationTime(lines)).toBe(Date.parse(TURN_ENDED));
  });

  // The daemon's restart of a stale session resumes without a prompt
  // (DR-0079): the new process writes its SessionStart hooks' records and no
  // turn.
  test("after a resume without a prompt, the last row of the conversation", () => {
    const lines = [
      ...TURN,
      sessionStartHook(STARTED),
      sessionStartHook(STARTED, "hook_additional_context"),
      ...TAIL_METADATA,
    ];
    expect(lastConversationTime(lines)).toBe(Date.parse(TURN_ENDED));
  });

  test("a row of the conversation after the start counts from there", () => {
    const lines = [
      ...TURN,
      ...STOP_ROWS,
      sessionStartHook(STARTED),
      line(userContentRow("a new question", { timestamp: PROMPTED, origin: { kind: "human" } })),
      ...TAIL_METADATA,
    ];
    expect(lastConversationTime(lines)).toBe(Date.parse(PROMPTED));
  });

  // A notice the queue delivered is a user row of its own, and that row is
  // the conversation's; the queue's record of it is not.
  test("a delivered notice counts at its delivery, not at the queue's records", () => {
    const lines = [
      ...TURN,
      line(
        queueOperationRow({
          operation: "enqueue",
          content: taskNotice("completed"),
          timestamp: STOPPED,
        }),
      ),
      line(queueOperationRow({ operation: "dequeue", timestamp: STOPPED })),
      line(
        userContentRow(taskNotice("completed"), {
          timestamp: PROMPTED,
          origin: { kind: "task-notification" },
          promptSource: "system",
        }),
      ),
    ];
    expect(lastConversationTime(lines)).toBe(Date.parse(PROMPTED));
  });

  // Hooks of other events run in a turn: their records are the turn's.
  test("a hook's record of another event counts", () => {
    const lines = [
      ...TURN,
      line(
        attachmentRow(
          {
            type: "hook_additional_context",
            hookName: "UserPromptSubmit",
            hookEvent: "UserPromptSubmit",
            toolUseID: "t",
            content: ["a note"],
          },
          { timestamp: PROMPTED },
        ),
      ),
    ];
    expect(lastConversationTime(lines)).toBe(Date.parse(PROMPTED));
  });

  // What cannot be told apart counts as the conversation's: a row whose
  // fields that would tell it apart are not of the shape Claude Code writes.
  test("a row whose telling fields do not read counts as the conversation's", () => {
    const lines = [
      ...TURN,
      line(userContentRow("a question", { timestamp: PROMPTED, queueTranscriptOnly: "yes" })),
    ];
    expect(lastConversationTime(lines)).toBe(Date.parse(PROMPTED));
    const hook = [
      ...TURN,
      line(attachmentRow({}, { timestamp: PROMPTED, attachment: "not an object" })),
    ];
    expect(lastConversationTime(hook)).toBe(Date.parse(PROMPTED));
  });

  test("lines that are not rows, and times that do not read, are passed over", () => {
    const lines = [
      ...TURN,
      "not json",
      line(assistantContentRow([textBlock("x")], { timestamp: "not a time" })),
      "",
    ];
    expect(lastConversationTime(lines)).toBe(Date.parse(TURN_ENDED));
  });

  test("null when no row of the conversation carries a time", () => {
    expect(lastConversationTime([])).toBeNull();
    expect(
      lastConversationTime([...STOP_ROWS, sessionStartHook(STARTED), ...TAIL_METADATA]),
    ).toBeNull();
  });
});
