// Transcript rows of a session's conversation with agy (DR-0066), in the shape
// a real main-thread transcript holds them (measured 2026-11-29 on 4 notes of
// agy responses): the `agy` tool's run call and its answer, the response's
// `plugin_note` attachment written held and then sent, and the wake that
// follows. Ids and texts are made up.
import type { JsonObject } from "@ccmsg/protocol";
import {
  assistantContentRow,
  attachmentRow,
  line,
  toolResultBlock,
  toolUseBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";

export const AGYID = "0f1e2d3c-4b5a-4968-8776-655443322110";

/** The `agy` tool's call, as the assistant row that makes it. */
export function agyCallRow(input: JsonObject, id = "tu_agy", uuid?: string): string {
  return line(
    assistantContentRow(
      [toolUseBlock("mcp__ccmsg-v1__agy", input, id)],
      uuid === undefined ? {} : { uuid },
    ),
  );
}

/** The tool's answer to call `id`, as the user row that carries it. */
export function agyAnswerRow(id: string, text: string): string {
  return line(userContentRow([toolResultBlock(text, { tool_use_id: id })]));
}

/** The answer of a run the daemon took. */
export function agyTakenText(agyid: string, seq: number): string {
  return JSON.stringify({ agyid, seq, ahead: 0 });
}

/** The text of a response's note: the mark, then the result as JSON. */
export function agyNoteText(agyid: string, result: JsonObject): string {
  return `agyid:${agyid} から:\n${JSON.stringify(result)}`;
}

/** A response's two `plugin_note` rows: held when it was appended, sent when
 * a request carried it (its `rowUuid` its own uuid). */
export function agyNoteRows(text: string, sentUuid: string, heldUuid: string): [string, string] {
  return [
    line(
      attachmentRow(
        {
          type: "plugin_note",
          plugin: "ccmsg-v1",
          rowUuid: sentUuid,
          content: [],
          heldContent: [text],
        },
        { uuid: heldUuid },
      ),
    ),
    line(
      attachmentRow(
        {
          type: "plugin_note",
          plugin: "ccmsg-v1",
          rowUuid: sentUuid,
          content: [text],
          sentAs: "beside",
        },
        { uuid: sentUuid },
      ),
    ),
  ];
}

/** The wake the daemon sends a main thread after appending a response
 * (K17), as the harness frames a peer's message. */
export function agyWakeRow(): string {
  return line(
    userContentRow(
      "Another Claude session sent a message:\n.\n\nThis came from another Claude session — not typed by your user, but very likely working on their behalf.",
      { isMeta: true, promptSource: "system", origin: { kind: "peer", from: "unknown" } },
    ),
  );
}
