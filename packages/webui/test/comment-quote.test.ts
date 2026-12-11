// A quote a comment is made on inside a Timeline bubble (DR-0062 §2, §3).
// 保証内容:
//   - 選択テキストは前後空白を除き、前後コンテキストは空白を畳んで最大 30 文字まで取る
//     (空白のみの選択は無効)
//   - 再探索は現在テキストから引用文字列と前後コンテキストで行う: 位置ずれや空白/改行差を吸収し、
//     同一文字列が複数ある場合は前後コンテキストで一意に絞る (絞れなければ不採用、1 か所なら採用)
//   - 範囲選択の 💬 ボタンは選択を終えた側の端に置く: 下へ終えたら終わりの行の下、上へ終えたら
//     始まりの行の上で、横は終えた端の点を真ん中にする。見えている所の端に近ければ内側に寄せ、
//     選択がどこも見えていなければ置かない
//   - 終えた側に浮いている物 (FAB・入力パネル・コメントフォーム等) があれば反対の端に置き、
//     両方とも覆われていれば置かない
import { describe, expect, test } from "bun:test";
import { choiceButtonPlace, choiceIn, findQuote } from "../src/client/comment-quote.ts";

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

/** A box whose fields are getters of its class, as a DOMRect's are. */
class RectLike {
  constructor(
    private readonly x: number,
    private readonly y: number,
    private readonly w: number,
    private readonly h: number,
  ) {}
  get left(): number {
    return this.x;
  }
  get right(): number {
    return this.x + this.w;
  }
  get top(): number {
    return this.y;
  }
  get bottom(): number {
    return this.y + this.h;
  }
}

describe("choiceButtonPlace", () => {
  const seen = { top: 100, bottom: 900, left: 0, right: 1000 };
  const size = 44;
  // A choice of two lines: it starts in the middle of the first and ends in
  // the second.
  const twoLines = [
    { top: 300, bottom: 320, left: 100, right: 600 },
    { top: 320, bottom: 340, left: 0, right: 200 },
  ];

  // 下へ選び終えたら、選択の終わりの行の下に、終わりの点を横の真ん中にして置く。
  test("finished going down: under the line of its end, its middle at the end's column", () => {
    expect(choiceButtonPlace({ choice: twoLines, finishedAt: "end", seen, size })).toEqual({
      left: 178,
      top: 344,
    });
  });

  // 上へ選び終えたら、選択の始まりの行の上に、始まりの点を横の真ん中にして置く。
  test("finished going up: above the line of its start, its middle at the start's column", () => {
    expect(choiceButtonPlace({ choice: twoLines, finishedAt: "start", seen, size })).toEqual({
      left: 78,
      top: 252,
    });
  });

  // 端の点が画面の右端・左端に近い時は、はみ出さないよう内側に寄せる (縦はそのまま)。
  test("an end near the right or left edge: kept inside what is seen", () => {
    const right = [{ top: 300, bottom: 320, left: 700, right: 990 }];
    expect(choiceButtonPlace({ choice: right, finishedAt: "end", seen, size })).toEqual({
      left: 952,
      top: 324,
    });
    const left = [{ top: 300, bottom: 320, left: 5, right: 300 }];
    expect(choiceButtonPlace({ choice: left, finishedAt: "start", seen, size })).toEqual({
      left: 4,
      top: 252,
    });
  });

  // 右端まで折り返した複数行の選択 (Files のプレビュー): 右端ではなく終わりの行の下、
  // 終わりの点の下に置き、選んだ文字に被らない。
  test("a choice of several lines wrapped to the right end: under its last line, not over it", () => {
    const wrapped = [
      { top: 300, bottom: 320, left: 400, right: 1000 },
      { top: 320, bottom: 340, left: 0, right: 1000 },
      { top: 340, bottom: 360, left: 0, right: 250 },
    ];
    expect(choiceButtonPlace({ choice: wrapped, finishedAt: "end", seen, size })).toEqual({
      left: 228,
      top: 364,
    });
    expect(choiceButtonPlace({ choice: wrapped, finishedAt: "start", seen, size })).toEqual({
      left: 378,
      top: 252,
    });
  });

  // 終わりの点が見えている所の下端・上端に近い時、見えている所の外に出さず内側に寄せる。
  // 終わりの点が見えている所の外 (長い選択) でも、選択の一部が見えていれば内側に置く。
  test("an end near or past the bottom or top of what is seen: kept inside it", () => {
    const low = [{ top: 860, bottom: 880, left: 0, right: 300 }];
    expect(choiceButtonPlace({ choice: low, finishedAt: "end", seen, size })).toEqual({
      left: 278,
      top: 852,
    });
    const high = [{ top: 110, bottom: 130, left: 300, right: 600 }];
    expect(choiceButtonPlace({ choice: high, finishedAt: "start", seen, size })).toEqual({
      left: 278,
      top: 104,
    });
    const tall = [
      { top: 500, bottom: 520, left: 0, right: 1000 },
      { top: 1480, bottom: 1500, left: 0, right: 400 },
    ];
    expect(choiceButtonPlace({ choice: tall, finishedAt: "end", seen, size })).toEqual({
      left: 378,
      top: 852,
    });
  });

  test("none of the choice seen, or no choice: nowhere", () => {
    const below = [{ top: 950, bottom: 980, left: 0, right: 300 }];
    expect(choiceButtonPlace({ choice: below, finishedAt: "end", seen, size })).toBeNull();
    expect(choiceButtonPlace({ choice: [], finishedAt: "end", seen, size })).toBeNull();
  });

  // 終わりの側に浮いている物 (FAB・入力のパネル・コメントのフォーム等) があれば、反対の端の外側に
  // 置く。両方とも覆われていれば置かない。DOMRect の欄はプロトタイプの getter (自身の欄でない)。
  test("what floats over the finishing end: the other end instead; both covered: nowhere", () => {
    const fab = new RectLike(150, 330, 56, 56);
    expect(
      choiceButtonPlace({ choice: twoLines, finishedAt: "end", seen, avoid: [fab], size }),
    ).toEqual({ left: 78, top: 252 });
    const panel = { top: 240, bottom: 400, left: 0, right: 1000 };
    expect(
      choiceButtonPlace({ choice: twoLines, finishedAt: "end", seen, avoid: [panel], size }),
    ).toBeNull();
    // Away from it: no matter.
    expect(
      choiceButtonPlace({
        choice: twoLines,
        finishedAt: "end",
        seen,
        avoid: [new RectLike(900, 800, 56, 56)],
        size,
      }),
    ).toEqual({ left: 178, top: 344 });
  });
});
