// Where the 💬 filter's items stand, by thread (DR-0062 §13, P10).
// 保証内容:
//   - スレッド先頭項目は元の順序を保ち、返信 (エージェント返信・後続のユーザ返信) は返信先の直後に
//     時刻順で並ぶ (3 件まとめて送って 3 件返った場合は コメント 1 → 返信 1 → コメント 2 → …)
//   - 返信先が一覧にない返信やスレッドを持たない項目 (送信済み FAB 下書き・btw) は元の位置に残る
//   - 未送信項目 (未送信コメント・未送信返信・未送信 FAB 下書き) は時刻やスレッドに関係なく
//     末尾にまとめて作成時刻順に並べる (送信済みスレッドの並びには影響しない)
//   - 区切り線は表示中のスレッド間と未送信グループの直前にのみ引き (先頭要素が保持)、
//     スレッド内・未送信グループ内・一覧先頭・非表示スレッドには引かない
//   - エージェント返信は選択して開いたスレッド内のみ表示する (非表示中は区切り線を持たない)。
//     クリック選択できるのはユーザコメント項目のみ
//   - フィルタなし TL でエージェント返信と後続ユーザコメントの間に fold 以外の項目が挟まる場合のみ、
//     その返信に「↓続きへ↓」の遷移先を付与する
import { describe, expect, test } from "bun:test";
import type { AgentReply, CommentRecord, UserComment } from "@ccmsg/protocol";
import {
  continuationsApart,
  nextComment,
  resolveMovesFrom,
  resolveMovesNext,
  threadNumbers,
  threadPlaces,
  type DrawnUnit,
  type ListedItem,
} from "../src/client/comment-threads.ts";
import { COMMENT_SHOW_DEFAULT } from "../src/client/comment-view.ts";

const SID = "s1";
const at = (s: number) => `2030-01-01T00:00:${String(s).padStart(2, "0")}.000Z`;

function user(cid: string, s: number, patch: Partial<UserComment> = {}): UserComment {
  return {
    kind: "comment",
    author: "user",
    cid,
    session_id: SID,
    anchor: { kind: "message", uuid: "row-1", msg_start_with: "x" },
    body: cid,
    written: { at: at(s) },
    sent: { at: at(s) },
    updated_at: "v",
    btw: false,
    status: "delivered",
    ...patch,
  };
}

function reply(cid: string, to: string, s: number): AgentReply {
  return {
    kind: "comment",
    author: "agent",
    cid,
    session_id: SID,
    anchor: { kind: "comment", cid: to },
    written: { at: at(s) },
    updated_at: "v",
  };
}

const byCid = (records: CommentRecord[]) => new Map(records.map((r) => [r.cid, r] as const));

/** The items of `records` (by cid) and `others` (keys), in the order given. */
function listed(
  records: ReadonlyMap<string, CommentRecord>,
  keys: readonly string[],
): ListedItem[] {
  return keys.map((key) => {
    const record = records.get(key);
    if (record === undefined) {
      return {
        key,
        kind: key.startsWith("b") ? "btw" : "draft",
        unsent: key.startsWith("d"),
        resolved: false,
      };
    }
    return {
      key: `c:${key}`,
      cid: key,
      kind: "comment",
      unsent: record.author === "user" && record.status === "draft",
      resolved: false,
      agent: record.author === "agent",
    };
  });
}

/** The keys in the order placed, and the ones a line stands above. */
function placedOf(
  items: ListedItem[],
  records: ReadonlyMap<string, CommentRecord>,
  show = COMMENT_SHOW_DEFAULT,
  open: ReadonlySet<string> = new Set(),
) {
  const places = threadPlaces(items, records, show, open);
  const order = [...places.entries()]
    .sort((a, b) => a[1].order - b[1].order)
    .map(([key]) => key.replace(/^c:/, ""));
  const lines = [...places.entries()]
    .filter(([, p]) => p.sep)
    .map(([key]) => key.replace(/^c:/, ""));
  return { order, lines };
}

describe("by thread", () => {
  test("3 comments sent together and 3 replies: each reply right after its comment", () => {
    const records = byCid([
      user("c0001", 1),
      user("c0002", 1),
      user("c0003", 1),
      reply("c0011", "c0001", 5),
      reply("c0012", "c0002", 6),
      reply("c0013", "c0003", 7),
    ]);
    const items = listed(records, ["c0001", "c0002", "c0003", "c0011", "c0012", "c0013"]);
    expect(placedOf(items, records)).toEqual({
      order: ["c0001", "c0011", "c0002", "c0012", "c0003", "c0013"],
      lines: ["c0002", "c0003"],
    });
  });

  test("a reply to a reply follows the reply, before the next thread", () => {
    const records = byCid([
      user("c0001", 1),
      reply("c0011", "c0001", 2),
      user("c0005", 3),
      user("c0021", 4, { anchor: { kind: "comment", cid: "c0011" } }),
      reply("c0031", "c0021", 5),
    ]);
    const items = listed(records, ["c0001", "c0011", "c0005", "c0021", "c0031"]);
    expect(placedOf(items, records)).toEqual({
      order: ["c0001", "c0011", "c0021", "c0031", "c0005"],
      lines: ["c0005"],
    });
  });

  test("replies to one item by their time", () => {
    const records = byCid([
      user("c0001", 1),
      reply("c0011", "c0001", 2),
      user("c0005", 3),
      user("c0022", 6, { anchor: { kind: "comment", cid: "c0001" } }),
      user("c0021", 4, { anchor: { kind: "comment", cid: "c0001" } }),
    ]);
    const items = listed(records, ["c0001", "c0011", "c0022", "c0005", "c0021"]);
    expect(placedOf(items, records).order).toEqual(["c0001", "c0011", "c0021", "c0022", "c0005"]);
  });

  test("a reply whose reply-to is not listed, a draft sent and a btw stand at their own place", () => {
    const records = byCid([user("c0001", 1), reply("c0011", "c0099", 2), user("c0002", 3)]);
    // A FAB's draft sent (not known to have arrived) is not unsent.
    const items = listed(records, ["c0001", "b1", "c0011", "s1", "c0002"]);
    // Its thread open (its root is itself: what it answers is not a record).
    expect(placedOf(items, records, COMMENT_SHOW_DEFAULT, new Set(["c0011"]))).toEqual({
      order: ["c0001", "b1", "c0011", "s1", "c0002"],
      lines: ["b1", "c0011", "s1", "c0002"],
    });
    // None open: the agent's reply whose person's comment is not listed has
    // no other way to be seen, so it stands shown, with its line.
    expect(placedOf(items, records)).toEqual({
      order: ["c0001", "b1", "c0011", "s1", "c0002"],
      lines: ["b1", "c0011", "s1", "c0002"],
    });
    expect(threadPlaces(items, records, COMMENT_SHOW_DEFAULT).get("c:c0011")).toMatchObject({
      shown: true,
      agent: false,
    });
  });
});

describe("the unsent ones at the bottom", () => {
  // DR-0062 §13: 未送信項目 (未送信コメント・未送信返信・未送信 FAB 下書き) は時刻やスレッドに
  // 関係なく末尾にまとめて作成時刻順に並べる (送信済みスレッドの並びには影響しない)。
  // 区切り線は未送信グループの直前に 1 本だけ引き、グループ内には引かない。
  const records = byCid([
    user("c0001", 1),
    reply("c0011", "c0001", 2),
    // Unsent, written before everything after it: still at the bottom.
    user("c0003", 3, { status: "draft", sent: undefined }),
    user("c0021", 4, { anchor: { kind: "comment", cid: "c0011" } }),
    // An unsent reply to c0001's thread, written before c0021 was sent.
    user("c0022", 3, {
      anchor: { kind: "comment", cid: "c0011" },
      status: "draft",
      sent: undefined,
    }),
    user("c0002", 5),
    reply("c0012", "c0002", 6),
    // Sent once, back to unsent: its time written is the one that counts.
    user("c0004", 8, { status: "draft", written: { at: at(1) }, sent: { at: at(8) } }),
  ]);
  /** A FAB's draft written at second `s`. */
  const draft = (key: string, s: number, unsent = true): ListedItem => ({
    key,
    kind: "draft",
    unsent,
    resolved: false,
    written: at(s),
  });
  // d0 is written at the same moment as c0003 and c0022, and listed before
  // them: a comment comes first, as a send takes them (stockedItems).
  const items = [
    draft("d0", 3),
    ...listed(records, ["c0001", "c0011", "c0003", "c0022", "c0021", "c0002", "c0012", "c0004"]),
    draft("d1", 2),
    draft("d2", 7, false),
  ];

  test("whatever their time and thread, in the order written; the sent ones as they were", () => {
    expect(placedOf(items, records)).toEqual({
      order: [
        "c0001",
        "c0011",
        "c0021",
        "c0002",
        "c0012",
        "d2",
        // The unsent ones, by the time written.
        "c0004",
        "d1",
        "c0003",
        "c0022",
        "d0",
      ],
      lines: ["c0002", "d2", "c0004"],
    });
    // The sent ones stand as they stand with no unsent one listed.
    const sent = items.filter((item) => !item.unsent);
    expect(placedOf(sent, records).order).toEqual([
      "c0001",
      "c0011",
      "c0021",
      "c0002",
      "c0012",
      "d2",
    ]);
  });

  test("the unsent reply is of its thread still: open with it, selects itself", () => {
    const places = threadPlaces(items, records, COMMENT_SHOW_DEFAULT, new Set(["c0001"]));
    expect(places.get("c:c0022")).toMatchObject({ open: true, selects: "c0022" });
    expect(places.get("c:c0003")).toMatchObject({ open: false });
  });

  test("without sent, only the unsent ones, the first with no line", () => {
    expect(placedOf(items, records, { ...COMMENT_SHOW_DEFAULT, sent: false }).lines).toEqual([]);
  });
});

describe("the lines between threads", () => {
  const records = byCid([
    user("c0001", 1),
    reply("c0011", "c0001", 2),
    user("c0002", 3),
    user("c0021", 4, {
      anchor: { kind: "comment", cid: "c0002" },
      status: "draft",
      sent: undefined,
    }),
    user("c0003", 5),
  ]);
  const items = listed(records, ["c0001", "c0011", "c0002", "c0021", "c0003", "d1"]);

  test("without sent, a thread all sent has no line, and the first one shown none", () => {
    const show = { ...COMMENT_SHOW_DEFAULT, sent: false };
    // Shown: c0021 (unsent, of c0002's thread) and the draft, together at the
    // bottom with no line between.
    expect(placedOf(items, records, show).lines).toEqual([]);
  });

  test("a resolved thread hidden has no line; the next one shown takes it", () => {
    const resolved = items.map((item) =>
      item.cid === "c0001" || item.cid === "c0011" ? { ...item, resolved: true } : item,
    );
    expect(placedOf(resolved, records).lines).toEqual(["c0003", "c0021"]);
    expect(placedOf(resolved, records, { ...COMMENT_SHOW_DEFAULT, resolved: true }).lines).toEqual([
      "c0002",
      "c0003",
      "c0021",
    ]);
  });
});

describe("the agent's side and the thread open", () => {
  // エージェントの返信は選んだスレッド (open) でだけ見え、見えない返信は線を持たない。
  // 押して選ぶのは人のコメントの項目 (btw の質問を含む) だけ。
  const records = byCid([
    user("c0001", 1),
    reply("c0011", "c0001", 2),
    user("c0021", 3, { anchor: { kind: "comment", cid: "c0011" } }),
    reply("c0031", "c0021", 4),
    user("c0002", 5),
    reply("c0012", "c0002", 6),
  ]);
  const items = [
    ...listed(records, ["c0001", "c0011", "c0021", "c0031", "c0002", "c0012"]),
    { key: "b1", cid: "b1", kind: "btw" as const, unsent: false, resolved: false },
    { key: "d1", kind: "draft" as const, unsent: true, resolved: false },
  ];
  const openOf = (open: ReadonlySet<string>) =>
    [...threadPlaces(items, records, COMMENT_SHOW_DEFAULT, open).entries()]
      .filter(([, place]) => place.open)
      .map(([key]) => key.replace(/^c:/, ""));

  test("none open: the agent's replies are marked and none is open; the lines stay on the person's comments", () => {
    const places = threadPlaces(items, records, COMMENT_SHOW_DEFAULT);
    expect(
      [...places.entries()].filter(([, p]) => p.agent).map(([key]) => key.replace(/^c:/, "")),
    ).toEqual(["c0011", "c0031", "c0012"]);
    expect(openOf(new Set())).toEqual([]);
    expect(placedOf(items, records).lines).toEqual(["c0002", "b1", "d1"]);
  });

  test("one open: all of its thread is open (a reply to a reply too), the other not", () => {
    expect(openOf(new Set(["c0001"]))).toEqual(["c0001", "c0011", "c0021", "c0031"]);
    expect(openOf(new Set(["c0002"]))).toEqual(["c0002", "c0012"]);
  });

  test("a press selects the person's comment it is (a btw's question too); the agent's side and a draft none", () => {
    const places = threadPlaces(items, records, COMMENT_SHOW_DEFAULT);
    expect(
      [...places.entries()].map(([key, place]) => [key.replace(/^c:/, ""), place.selects]),
    ).toEqual([
      ["c0001", "c0001"],
      ["c0011", undefined],
      ["c0021", "c0021"],
      ["c0031", undefined],
      ["c0002", "c0002"],
      ["c0012", undefined],
      ["b1", "b1"],
      ["d1", undefined],
    ]);
  });
});

describe("a btw's item", () => {
  // btw の項目は質問と答えを描き、答えへの返信はその項目の直後に続く。
  test("a reply to a btw's answer follows the btw's item", () => {
    const question = user("c0001", 1, { btw: true, status: "sent", anchor: { kind: "timing" } });
    const answer: CommentRecord = {
      kind: "comment",
      author: "btw",
      cid: "c0002",
      session_id: SID,
      anchor: { kind: "comment", cid: "c0001" },
      body: "a",
      written: { at: at(1) },
      updated_at: "v",
      status: "done",
    };
    const toAnswer = user("c0003", 5, { anchor: { kind: "comment", cid: "c0002" } });
    const other = user("c0004", 3);
    const records = byCid([question, answer, toAnswer, other]);
    const items: ListedItem[] = [
      {
        key: "c:c0001",
        cid: "c0001",
        also: ["c0002"],
        kind: "btw",
        unsent: false,
        resolved: false,
      },
      { key: "c:c0004", cid: "c0004", kind: "comment", unsent: false, resolved: false },
      { key: "c:c0003", cid: "c0003", kind: "comment", unsent: false, resolved: false },
    ];
    const places = threadPlaces(items, records, COMMENT_SHOW_DEFAULT);
    expect(["c:c0001", "c:c0003", "c:c0004"].map((key) => places.get(key)?.order)).toEqual([
      1, 2, 3,
    ]);
  });
});

describe("the continuation apart (「↓続きへ↓」)", () => {
  // 何を保証するか (DR-0062 §12): エージェントの返信 (と btw の答え) の続きは、それに返信した
  // 送った人のコメントのうち一番古いもの。未送信と消したものは続きにしない。続きが TL の上で
  // すぐ下 (間に畳みしか無い) なら出さず、別の項目が挟まっている時だけ移る先の行を返す。
  const records = byCid([
    user("c0001", 1),
    reply("c0011", "c0001", 2),
    user("c0022", 6, { anchor: { kind: "comment", cid: "c0011" } }),
    user("c0021", 4, { anchor: { kind: "comment", cid: "c0011" } }),
    user("c0023", 3, {
      anchor: { kind: "comment", cid: "c0011" },
      status: "draft",
      sent: undefined,
    }),
    user("c0002", 5),
    reply("c0012", "c0002", 6),
  ]);
  const rowOf = (cid: string) => `row-${cid}`;
  const item = (...cids: string[]): DrawnUnit => ({ fold: false, cids });
  const fold: DrawnUnit = { fold: true };

  test("the next is the oldest sent reply to it; not one unsent; none without", () => {
    expect(nextComment(records, "c0011")).toBe("c0021");
    expect(nextComment(records, "c0012")).toBeUndefined();
    const deleted = byCid([
      ...records.values(),
      user("c0024", 0, { anchor: { kind: "comment", cid: "c0012" }, status: "deleted" }),
    ]);
    expect(nextComment(deleted, "c0012")).toBeUndefined();
  });

  test("another item between: the row of the next; only folds between: none", () => {
    expect([
      ...continuationsApart(
        [item("c0001"), item("c0011"), fold, item(), item("c0021")],
        records,
        rowOf,
      ),
    ]).toEqual([["c0011", "row-c0021"]]);
    expect([
      ...continuationsApart(
        [item("c0001"), item("c0011"), fold, fold, item("c0021")],
        records,
        rowOf,
      ),
    ]).toEqual([]);
    expect([...continuationsApart([item("c0011"), item("c0021")], records, rowOf)]).toEqual([]);
  });

  test("a reply with no next, and a next with no row to move to, have none", () => {
    expect([...continuationsApart([item("c0012"), item(), item("c0002")], records, rowOf)]).toEqual(
      [],
    );
    expect([
      ...continuationsApart([item("c0011"), item(), item("c0021")], records, () => undefined),
    ]).toEqual([]);
  });

  test("a btw answer's next: drawn in the btw's item, apart from it", () => {
    const question = user("c0031", 1, { btw: true, status: "sent", anchor: { kind: "timing" } });
    const answer: CommentRecord = {
      kind: "comment",
      author: "btw",
      cid: "c0032",
      session_id: SID,
      anchor: { kind: "comment", cid: "c0031" },
      body: "a",
      written: { at: at(1) },
      updated_at: "v",
      status: "done",
    };
    const toAnswer = user("c0033", 5, { anchor: { kind: "comment", cid: "c0032" } });
    const btw = byCid([question, answer, toAnswer]);
    expect([
      ...continuationsApart([item("c0031", "c0032"), item(), item("c0033")], btw, rowOf),
    ]).toEqual([["c0032", "row-c0033"]]);
    expect([...continuationsApart([item("c0031", "c0032"), item("c0033")], btw, rowOf)]).toEqual(
      [],
    );
  });
});

describe("the numbers in a thread (「1 / 3」)", () => {
  // DR-0062 §12, §13: ユーザコメントが 2 件以上あるスレッドでは各ユーザコメントに連番と総数を付与する
  // (未送信も含め、削除済みは除く。順序はスレッド内の順で、未送信も末尾移動前の位置で数える)。
  // 1 件のみのスレッドやエージェント返信には付与しない。
  const records = byCid([
    user("c0001", 1),
    reply("c0011", "c0001", 2),
    user("c0022", 6, { anchor: { kind: "comment", cid: "c0011" } }),
    user("c0021", 4, {
      anchor: { kind: "comment", cid: "c0011" },
      status: "draft",
      sent: undefined,
    }),
    user("c0023", 5, { anchor: { kind: "comment", cid: "c0011" }, status: "deleted" }),
    reply("c0031", "c0022", 7),
    user("c0002", 3),
    reply("c0012", "c0002", 4),
  ]);

  test("each of the person's comments of a thread of 3, in the thread's order; unsent counted, deleted not", () => {
    const numbers = threadNumbers(records);
    expect(
      ["c0001", "c0021", "c0022"].map((cid) => {
        const n = numbers.get(cid);
        return n === undefined ? null : `${String(n.at)} / ${String(n.of)}`;
      }),
    ).toEqual(["1 / 3", "2 / 3", "3 / 3"]);
    expect(numbers.has("c0023")).toBe(false);
    expect(numbers.has("c0011")).toBe(false);
    expect(numbers.has("c0031")).toBe(false);
    // In the 💬 filter the sent ones stand in the order of their numbers, the
    // unsent one (2 / 3) at the bottom.
    const order = placedOf(
      listed(records, ["c0001", "c0011", "c0021", "c0022", "c0031", "c0002", "c0012"]),
      records,
    ).order.filter((cid) => numbers.has(cid));
    expect(order).toEqual(["c0001", "c0022", "c0021"]);
  });

  test("a thread of one person's comment has none", () => {
    const numbers = threadNumbers(records);
    expect(numbers.has("c0002")).toBe(false);
    expect(numbers.has("c0012")).toBe(false);
  });
});

describe("what moves as threads are resolved (ResolveMoves)", () => {
  // DR-0062 §13: フィルタ入場時はアニメーションさせず、解決状態が変化したスレッドおよび
  // resolved トグル切替後の解決済み項目のみアニメーション対象にする。他トグルやスレッド開閉時は
  // 対象をクリアし、変化のない再描画では参照をそのまま返す。
  const records = byCid([
    user("c0001", 1),
    reply("c0011", "c0001", 2),
    user("c0002", 3),
    user("c0003", 4),
  ]);
  const items = listed(records, ["c0001", "c0011", "c0002", "c0003"]);
  const moving = (moves: Parameters<typeof threadPlaces>[4], resolvedCids: string[] = []) =>
    [
      ...threadPlaces(
        items.map((item) => ({ ...item, resolved: resolvedCids.includes(item.cid ?? "") })),
        records,
        COMMENT_SHOW_DEFAULT,
        new Set(),
        moves,
      ).entries(),
    ]
      .filter(([, place]) => place.motion)
      .map(([key]) => key.replace(/^c:/, ""));

  test("entered: none; a thread resolved and taken off stays moving; the same state, the same value", () => {
    const start = resolveMovesFrom(new Set(["c0003"]), false, "o");
    expect(moving(start, ["c0003"])).toEqual([]);
    expect(resolveMovesNext(start, new Set(["c0003"]), false, "o")).toBe(start);
    const resolved = resolveMovesNext(start, new Set(["c0003", "c0001"]), false, "o");
    expect(moving(resolved, ["c0003", "c0001", "c0011"])).toEqual(["c0001", "c0011"]);
    const back = resolveMovesNext(resolved, new Set(["c0003"]), false, "o");
    expect([...back.threads]).toEqual(["c0001"]);
    expect(back.box).toBe(false);
  });

  test("the others changed: nothing moves until the next change of resolution", () => {
    const moved = resolveMovesNext(
      resolveMovesFrom(new Set(), false, "o"),
      new Set(["c0001"]),
      true,
      "o",
    );
    expect([moved.threads.size, moved.box]).toEqual([1, true]);
    const others = resolveMovesNext(moved, new Set(["c0001"]), true, "o2");
    expect([others.threads.size, others.box]).toEqual([0, false]);
    // Changed together with the others: the resolution's change moves.
    const both = resolveMovesNext(others, new Set(["c0001", "c0002"]), true, "o3");
    expect([...both.threads]).toEqual(["c0002"]);
  });

  test("the resolved box turned: every resolved item moves", () => {
    const turned = resolveMovesNext(
      resolveMovesFrom(new Set(["c0003"]), false, "o"),
      new Set(["c0003"]),
      true,
      "o",
    );
    expect(turned.box).toBe(true);
    expect(moving(turned, ["c0003"])).toEqual(["c0003"]);
  });
});
