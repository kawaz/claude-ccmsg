// A quote a comment is made on inside a Timeline bubble (DR-0062 §2, §3).
// 保証内容:
//   - 選択テキストは前後空白を除き、前後コンテキストは空白を畳んで最大 30 文字まで取る
//     (空白のみの選択は無効)
//   - 再探索は現在テキストから引用文字列と前後コンテキストで行う: 位置ずれや空白/改行差を吸収し、
//     同一文字列が複数ある場合は前後コンテキストで一意に絞る (絞れなければ不採用、1 か所なら採用)
//   - 範囲選択の 💬 ボタンは選択の両方の端に 1 つずつ置く: 始まりの端は最初の行の上で横は始まりの点を
//     真ん中に、終わりの端は最後の行の下で横は終わりの点を真ん中にする。見えている所の端に近ければ
//     内側に寄せる。行が見えていない端には置かず (両方の端の行とも見えず途中だけ見えていれば両方を
//     内側に寄せて置く)、選択がどこも見えていなければどちらも置かない
//   - 浮いている物 (FAB・入力パネル・コメントフォーム等) と重なる端には置かず、もう片方だけ置く
import { describe, expect, test } from "bun:test";
import { choiceButtonPlaces, choiceIn, findQuote, type Box } from "../src/client/comment-quote.ts";

const DRAWN = "起動手順を終えました。\n次は状態ファイルを書き直すことです。";

describe("choiceIn", () => {
  test("the text chosen, and up to 30 characters around it with spaces folded", () => {
    const start = DRAWN.indexOf("状態");
    expect(choiceIn(DRAWN, start, start + 6)).toEqual({
      text: "状態ファイル",
      before: "起動手順を終えました。 次は",
      after: "を書き直すことです。",
      start,
      end: start + 6,
    });
    const long = `${"前".repeat(40)}選ぶ${"後".repeat(40)}`;
    const chosen = choiceIn(long, 40, 42);
    expect(chosen?.before).toBe("前".repeat(30));
    expect(chosen?.after).toBe("後".repeat(30));
  });

  test("spaces at its ends are left out; spaces alone choose nothing", () => {
    const text = "あ  いう  え";
    expect(choiceIn(text, 1, 7)).toMatchObject({ text: "いう", start: 3, end: 5 });
    expect(choiceIn(text, 1, 3)).toBeNull();
    // The ends of what is drawn are no characters around it.
    expect(choiceIn("\n選ぶ\n", 1, 3)).toMatchObject({ before: "", after: "" });
  });
});

describe("findQuote", () => {
  const chosen = choiceIn(DRAWN, DRAWN.indexOf("状態"), DRAWN.indexOf("状態") + 6);
  if (chosen === null) throw new Error("expected a choice");

  test("the same place when the text moves", () => {
    const moved = `前に足された段落。\n\n${DRAWN}`;
    const at = findQuote(moved, chosen);
    expect(at === null ? null : moved.slice(at.start, at.end)).toBe("状態ファイル");
    expect(at?.start).toBe(moved.indexOf("状態"));
  });

  test("nowhere when the text chosen is gone", () => {
    expect(findQuote("起動手順を終えました。次は設定を書き直すことです。", chosen)).toBeNull();
  });

  test("of the same text in two places, the one its characters around stand by", () => {
    const twice = "状態ファイルは古い。起動手順を終えました。次は状態ファイルを書き直すことです。";
    const at = findQuote(twice, chosen);
    expect(at?.start).toBe(twice.lastIndexOf("状態"));
    // Without those around it, two places are none.
    expect(
      findQuote(twice, { text: "状態ファイル", before: "別の前", after: "別の後" }),
    ).toBeNull();
    // One place is found whatever is around it.
    expect(
      findQuote("ここだけに状態ファイルがある", { text: "状態ファイル", before: "x", after: "y" }),
    ).toEqual({ start: 5, end: 11 });
  });

  test("spaces and line breaks do not count", () => {
    const rewrapped = "起動手順を 終えました。次は状態\nファイル を書き直す\n\nことです。";
    const at = findQuote(rewrapped, chosen);
    expect(at === null ? null : rewrapped.slice(at.start, at.end)).toBe("状態\nファイル");
  });

  test("of several places with the same characters around, the nearest to where it was", () => {
    const same = "AB選ぶCD / AB選ぶCD / AB選ぶCD";
    const quote = { text: "選ぶ", before: "AB", after: "CD" };
    expect(findQuote(same, { ...quote, start: 14 })?.start).toBe(11);
    expect(findQuote(same, quote)?.start).toBe(2);
  });
});

describe("choiceButtonPlaces", () => {
  const seen = { top: 100, bottom: 900, left: 0, right: 1000 };
  const size = 44;
  const places = (choice: readonly Box[]) => choiceButtonPlaces({ choice, seen, size });
  // A choice of two lines: it starts in the middle of the first and ends in
  // the second.
  const twoLines = [
    { top: 300, bottom: 320, left: 100, right: 600 },
    { top: 320, bottom: 340, left: 0, right: 200 },
  ];

  // 1 行の選択: 始まりの端は行の上で始まりの点の左に、終わりの端は行の下で終わりの点の右に、
  // どちらも点から 22px 空けて置く (点にある選択のハンドルを指で掴める 44px を空ける)。
  test("a choice of one line: above it left of its start's point, under it right of its end's point, clear of the handles", () => {
    const one = [{ top: 300, bottom: 320, left: 100, right: 300 }];
    expect(places(one)).toEqual({
      start: { left: 34, top: 252 },
      end: { left: 322, top: 324 },
    });
  });

  // 複数行の選択: 始まりの端は最初の行の上、終わりの端は最後の行の下。
  test("a choice of several lines: above its first line, under its last line", () => {
    expect(places(twoLines)).toEqual({
      start: { left: 34, top: 252 },
      end: { left: 222, top: 344 },
    });
  });

  // 端の点が画面の右端・左端に近い時は、はみ出さないよう内側に寄せる (縦はそのまま)。寄せると
  // ハンドルに被る時は点の反対側 (始まりは右、終わりは左) に置く。
  test("an end near the right or left edge: kept inside what is seen, on the point's other side when that is over the handle", () => {
    const right = [{ top: 300, bottom: 320, left: 700, right: 990 }];
    expect(places(right)).toEqual({
      start: { left: 634, top: 252 },
      end: { left: 924, top: 324 },
    });
    const left = [{ top: 300, bottom: 320, left: 5, right: 300 }];
    expect(places(left)).toEqual({
      start: { left: 27, top: 252 },
      end: { left: 322, top: 324 },
    });
    // Near the edge with room for its own side: it stays there.
    const nearRight = [{ top: 300, bottom: 320, left: 700, right: 886 }];
    expect(places(nearRight)?.end).toEqual({ left: 908, top: 324 });
    const nearLeft = [{ top: 300, bottom: 320, left: 70, right: 300 }];
    expect(places(nearLeft)?.start).toEqual({ left: 4, top: 252 });
  });

  // 右端まで折り返した複数行の選択 (Files のプレビュー): 右端ではなく最初の行の上・最後の行の下の
  // 端の点の横に置き、選んだ文字に被らない。
  test("a choice of several lines wrapped to the right end: above its first line and under its last, not over it", () => {
    const wrapped = [
      { top: 300, bottom: 320, left: 400, right: 1000 },
      { top: 320, bottom: 340, left: 0, right: 1000 },
      { top: 340, bottom: 360, left: 0, right: 250 },
    ];
    expect(places(wrapped)).toEqual({
      start: { left: 334, top: 252 },
      end: { left: 272, top: 364 },
    });
  });

  // 縦は寄せない: 端の行が見えている所の上端・下端に近くても、その外にあっても (長い選択、選択ごと
  // 画面の外)、💬 は常に両方を端の行に付けて置き、見えている所の外にあってよい (スクロールで見える)。
  // 横だけ内側に寄せる。
  test("up and down, each stays by its line, seen or not: both always, kept inside across only", () => {
    const low = [{ top: 860, bottom: 880, left: 0, right: 300 }];
    expect(places(low)).toEqual({
      start: { left: 22, top: 812 },
      end: { left: 322, top: 884 },
    });
    const high = [{ top: 110, bottom: 130, left: 300, right: 600 }];
    expect(places(high)).toEqual({
      start: { left: 234, top: 62 },
      end: { left: 622, top: 134 },
    });
    const middleOnly = [
      { top: -500, bottom: -480, left: 300, right: 1000 },
      { top: 500, bottom: 520, left: 0, right: 1000 },
      { top: 1480, bottom: 1500, left: 0, right: 990 },
    ];
    expect(places(middleOnly)).toEqual({
      start: { left: 234, top: -548 },
      end: { left: 924, top: 1504 },
    });
    const below = [{ top: 950, bottom: 980, left: 0, right: 300 }];
    expect(places(below)).toEqual({
      start: { left: 22, top: 902 },
      end: { left: 322, top: 984 },
    });
  });

  test("no choice: nowhere", () => {
    expect(places([])).toBeNull();
  });
});
