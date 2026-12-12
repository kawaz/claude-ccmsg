// The Status fold's items of the tool watch's notices (DR-0077 §12, WT-Q11):
// the texts the module adds go into the transcript as a plugin's note, which
// the fold reads as it reads every other item.
//
// 保証内容:
//   - plugin の note (`plugin_note`) の文が watch の通知 (1 行目の JSON の type が出力・失敗・復旧・
//     終わり) なら、登録の id ごとの項目にし、数と最後の通知 (行の時刻・種類・文) を持つ。終わりの
//     文が来たら ended にその理由を持つ
//   - 同じ note の 2 行 (足した時の held と、送った時の sent。rowUuid が同じ) は 1 回と数える
//   - 他の plugin の note (agy の応答)、daemon の owner "cwd" の文、subagent の行は項目にしない
//   - 最後に通知した登録が先頭に並び、項目は MAX_WATCH_NOTICE_ITEMS 個まで (古いものから落とす)
//   - 文は WATCH_NOTICE_TEXT_MAX 文字で切り、切ったことを truncated で示す (サロゲートの途中で
//     切らない)
//   - 行の前置きの文字列の絞り込みを通る
import { describe, expect, test } from "bun:test";
import {
  type JsonObject,
  MAX_WATCH_NOTICE_ITEMS,
  WATCH_NOTICE_TEXT_MAX,
  watchCwdListText,
  watchEndText,
  watchFailureText,
  watchOutputText,
} from "@ccmsg/protocol";
import { attachmentRow, line } from "../../protocol/test/transcript-rows.ts";
import {
  createSessionStatusState,
  foldLine,
  isSessionStatusCandidate,
  type SessionStatusState,
  snapshot,
} from "../src/session-status.ts";

const T0 = Date.parse("2026-12-11T00:00:00Z");
const run = { startedAt: T0 };

function output(id: string, body: string): string {
  return watchOutputText(id, [
    [{ piece: { at: T0, bytes: body.length, body: { text: body } }, run }],
  ]);
}

/** A plugin's note row: held (its text in `heldContent`) or sent (in
 * `content`), naming the sent row by `rowUuid`. */
function noteRow(
  text: string,
  options: { note: string; sent?: boolean; at?: string; extra?: JsonObject },
): string {
  const attachment: JsonObject =
    options.sent === true
      ? { type: "plugin_note", rowUuid: options.note, content: [text] }
      : { type: "plugin_note", rowUuid: options.note, content: [], heldContent: [text] };
  return line(
    attachmentRow(attachment, {
      uuid: options.sent === true ? options.note : `${options.note}-held`,
      timestamp: options.at ?? "2026-12-11T00:00:01.000Z",
      ...options.extra,
    }),
  );
}

function fold(state: SessionStatusState, row: string): boolean {
  expect(isSessionStatusCandidate(row)).toBe(true);
  return foldLine(state, row);
}

describe("watch notices in the Status fold", () => {
  test("each registration's notices are one item, by its id, the last kept", async () => {
    const state = createSessionStatusState();
    expect(fold(state, noteRow(output("w1", "pending"), { note: "n1" }))).toBe(true);
    // The same note sent: the same notice, not another.
    expect(fold(state, noteRow(output("w1", "pending"), { note: "n1", sent: true }))).toBe(false);
    expect(
      fold(
        state,
        noteRow(watchFailureText("w1", 3, { ...run, code: 2 }, "boom"), {
          note: "n2",
          at: "2026-12-11T00:00:02.000Z",
        }),
      ),
    ).toBe(true);
    expect(
      fold(state, noteRow(output("w2", "ok"), { note: "n3", at: "2026-12-11T00:00:03.000Z" })),
    ).toBe(true);
    expect((await snapshot(state)).watch_notices).toEqual([
      {
        id: "w2",
        count: 1,
        last: {
          at: "2026-12-11T00:00:03.000Z",
          kind: "cmd_output",
          text: output("w2", "ok"),
        },
      },
      {
        id: "w1",
        count: 2,
        last: {
          at: "2026-12-11T00:00:02.000Z",
          kind: "failure",
          text: watchFailureText("w1", 3, { ...run, code: 2 }, "boom"),
        },
      },
    ]);

    // Its end: the item says why, and comes first as the one noticed last.
    expect(fold(state, noteRow(watchEndText("w1", "user_abort"), { note: "n4", sent: true }))).toBe(
      true,
    );
    const [first] = (await snapshot(state)).watch_notices ?? [];
    expect(first).toMatchObject({ id: "w1", count: 3, ended: "user_abort", last: { kind: "end" } });
  });

  test("another plugin's note, the daemon's texts of a cwd's registrations and a subagent's row are no item", async () => {
    const state = createSessionStatusState();
    expect(foldLine(state, noteRow("agyid:c1 から:\n{}", { note: "a1" }))).toBe(false);
    expect(
      foldLine(
        state,
        noteRow(
          watchCwdListText("/w", [
            {
              record: {
                id: "w1",
                spec: { description: "d", cmd: "c", restart: "never", owner: "cwd" },
                registered_at: T0,
                cwd: "/w",
                dir: "/s",
                session_id: "s1",
                runs: 0,
                failures: 0,
                fail_noticed: 0,
              },
            },
          ]),
          { note: "a2" },
        ),
      ),
    ).toBe(false);
    expect(
      foldLine(state, noteRow(output("w1", "x"), { note: "a3", extra: { isSidechain: true } })),
    ).toBe(false);
    expect((await snapshot(state)).watch_notices).toBeUndefined();
  });

  test("the items are the newest MAX_WATCH_NOTICE_ITEMS, and a long text is cut", async () => {
    const state = createSessionStatusState();
    for (let i = 0; i <= MAX_WATCH_NOTICE_ITEMS; i += 1) {
      fold(state, noteRow(output(`w${String(i)}`, "x"), { note: `n${String(i)}` }));
    }
    const items = (await snapshot(state)).watch_notices ?? [];
    expect(items).toHaveLength(MAX_WATCH_NOTICE_ITEMS);
    expect(items[0]?.id).toBe(`w${String(MAX_WATCH_NOTICE_ITEMS)}`);
    expect(items.some((item) => item.id === "w0")).toBe(false);

    // Cut where a character written as two would be split: before it.
    // The body goes in its line's JSON before its last `"}`.
    const before = output("long", "").length - '"}'.length;
    const body = `${"a".repeat(WATCH_NOTICE_TEXT_MAX - before - 1)}😀tail`;
    fold(state, noteRow(output("long", body), { note: "long" }));
    const [long] = (await snapshot(state)).watch_notices ?? [];
    expect(long?.last.truncated).toBe(true);
    expect(long?.last.text).toBe(output("long", body).slice(0, WATCH_NOTICE_TEXT_MAX - 1));
  });
});
