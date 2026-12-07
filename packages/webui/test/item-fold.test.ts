// Which items of the Timeline fold to their bubble cut to one line, and the
// label on the folded bubble's frame (DR-0062 §12「解決済みのスレッドの吹き出しの
// 畳み」, P36, P37; the one pure function DR-0068 §5 asks for).
// 保証内容:
//   - 解決済みスレッドの項目はフィルタなし TL で畳み、枠ラベルは「✅解決済み」
//   - どのフィルタ (🔔 🔐 ⭐ 👤 🔍 💬) 内でも畳まず、展開状態も記憶したまま保持する
//     (フィルタ解除時に展開していた項目は展開状態を維持)
//   - 未解決スレッドの項目は畳まず、展開状態も忘れる (再解決時は折り畳み状態から始まる、§12)
//   - 開閉キーは cid で一意に決まり、状態に依らず不変 (DR-0068 §5 の表)
//   - 既読応答・既読 say・既読許可依頼 (DR-0068 §5) も同じ規則で畳み、枠ラベルは「✅既読」。
//     開閉キーは応答が uuid、say と許可依頼が tool_use id で種別間衝突しない
//   - 本文テキストは加工しない (畳んでも元のバブルをそのまま描画、P37)
import { describe, expect, test } from "bun:test";
import type { TimelineFilter } from "../src/client/locator.ts";
import {
  commentFoldKey,
  itemFoldOf,
  responseFoldKey,
  toolFoldKey,
  type FoldSubject,
} from "../src/client/item-fold.ts";

const FILTERS: readonly TimelineFilter[] = [
  "say",
  "permit",
  "bookmark",
  "prompt",
  "comment",
  "search",
];

function thread(patch: Partial<Extract<FoldSubject, { kind: "comment-thread" }>>): FoldSubject {
  return { kind: "comment-thread", cid: "c0001", resolved: true, ...patch };
}

describe("an item of a comment thread (DR-0062 §12)", () => {
  test("resolved, on the Timeline without a filter: folded, labelled 「✅解決済み」", () => {
    expect(itemFoldOf(thread({}), null)).toEqual({
      state: "folded",
      key: commentFoldKey("c0001"),
      label: "✅解決済み",
    });
  });

  test("resolved, under any filter: not folded, and what opened it is kept (P36)", () => {
    for (const filter of FILTERS) {
      expect(itemFoldOf(thread({}), filter)).toEqual({
        state: "filtered",
        key: commentFoldKey("c0001"),
      });
    }
  });

  test("not resolved: not folded, with or without a filter, and what opened it is forgotten", () => {
    for (const filter of [null, ...FILTERS]) {
      expect(itemFoldOf(thread({ resolved: false }), filter)).toEqual({
        state: "none",
        key: commentFoldKey("c0001"),
      });
    }
  });

  test("the key is the cid's, whatever the state", () => {
    expect(commentFoldKey("c0001")).not.toBe(commentFoldKey("c0002"));
    const keys = [
      itemFoldOf(thread({}), null).key,
      itemFoldOf(thread({}), "comment").key,
      itemFoldOf(thread({ resolved: false }), null).key,
    ];
    expect(new Set(keys)).toEqual(new Set([commentFoldKey("c0001")]));
  });
});

describe("a response read, a say and a request not unread (DR-0068 §5)", () => {
  const subjects: ReadonlyArray<[Exclude<FoldSubject, { kind: "comment-thread" }>, string]> = [
    [{ kind: "response", uuid: "u-1", read: true }, responseFoldKey("u-1")],
    [{ kind: "say", toolUseId: "toolu_s1", read: true }, toolFoldKey("toolu_s1")],
    [{ kind: "permit", toolUseId: "toolu_p1", read: true }, toolFoldKey("toolu_p1")],
  ];

  test("read, on the Timeline without a filter: folded, labelled 「✅既読」", () => {
    for (const [subject, key] of subjects) {
      expect(itemFoldOf(subject, null)).toEqual({ state: "folded", key, label: "✅既読" });
    }
  });

  test("read, under any filter: not folded, what opened it kept; not read: not folded, forgotten", () => {
    for (const [subject, key] of subjects) {
      for (const filter of FILTERS) {
        expect(itemFoldOf(subject, filter)).toEqual({ state: "filtered", key });
      }
      for (const filter of [null, ...FILTERS]) {
        expect(itemFoldOf({ ...subject, read: false }, filter)).toEqual({ state: "none", key });
      }
    }
  });

  test("the keys of items of different kinds do not meet", () => {
    const keys = [commentFoldKey("x"), responseFoldKey("x"), toolFoldKey("x")];
    expect(new Set(keys).size).toBe(3);
  });
});
