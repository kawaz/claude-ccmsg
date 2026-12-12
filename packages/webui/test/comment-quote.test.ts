// A quote a comment is made on inside a Timeline bubble (DR-0062 §2, §3).
// 保証内容:
//   - 選択テキストは前後空白を除き、前後コンテキストは空白を畳んで最大 30 文字まで取る
//     (空白のみの選択は無効)
//   - 再探索は現在テキストから引用文字列と前後コンテキストで行う: 位置ずれや空白/改行差を吸収し、
//     同一文字列が複数ある場合は前後コンテキストで一意に絞る (絞れなければ不採用、1 か所なら採用)
import { describe, expect, test } from "bun:test";
import { choiceIn, findQuote } from "../src/client/comment-quote.ts";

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
