// How app.css draws an item folded to one line (DR-0062 §12, P37; DR-0068 §5).
// 保証内容:
//   - 畳まれた項目は元のバブルを維持したまま (display: none にしない) 枠 (.tl-bubble-body) の
//     高さを 1 行分 (--tl-item-fold-height) に縮める。本文コンテナは 1 行で切り詰めて省略記号を
//     付け (-webkit-line-clamp: 1)、ヘッダ行 (.tl-comment-on) と内部ボタン行 (.tl-comment-reply-row)
//     は非表示、フッタ行 (.tl-bubble-footer) は高さ 0 で隠す。右上の jsonl ☆ は残す
//   - 枠ラベルは CSS 変数 (--tl-item-fold-label) で描画し、代替テキストを空にして選択・コピー・
//     読み上げ対象から外す。枠の上辺に重ねて配置し、折り畳み中はラベルが切れないよう枠をクリップ
//     しない (縮小アニメーション中のクリップ間はラベルを出さない)
//   - 展開ボタン (.tl-item-fold) は視覚的に隠す (visually-hidden)
//   - 展開中の項目はクリップも減光もしない
//   - 開閉アニメーション (transition) は interpolate-size 対応かつ prefers-reduced-motion: no-preference
//     の環境でのみ有効とし、それ以外では即時切り替える。高さ補間は auto との間
//     (interpolate-size: allow-keywords) で行い、opacity 変化は付けない
// ※ 1 行折り畳みの実寸・ラベル配置・アニメーション途中状態は happy-dom で計測できないため
// e2e/read-fold.e2e.ts と e2e/resolved-fold.e2e.ts で検証する。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { withDom } from "./dom.ts";
import { instanceOf } from "./helpers.ts";

withDom();

const CSS_URL = new URL("../src/public/app.css", import.meta.url);
let sheet: HTMLStyleElement | null = null;
beforeAll(async () => {
  sheet = document.createElement("style");
  sheet.textContent = await Bun.file(CSS_URL).text();
  document.head.append(sheet);
});
afterAll(() => {
  sheet?.remove();
  sheet = null;
});

/** A Timeline's list of one item of a resolved thread, folded or not. */
function mount(folded: boolean) {
  const root = document.createElement("div");
  root.innerHTML = `<div class="tl-lines">
    <div class="tl-item"${folded ? ' data-folded style="--tl-item-fold-label: &quot;✅解決済み&quot;"' : ""} tabindex="-1">
      <button type="button" class="tl-item-raw-toggle">jsonl</button>
      ${folded ? '<button type="button" class="tl-item-fold" aria-expanded="false" aria-label="✅解決済み"></button>' : ""}
      <div class="tl-bubble tl-bubble-right tl-bubble-comment" data-comment-kind="comment" data-resolved="">
        <div class="tl-bubble-body">
          <div class="tl-comment-on"><span class="tl-comment-label">💬 コメント</span></div>
          <blockquote class="tl-comment-selection">選んだ字</blockquote>
          <div class="tl-comment-body"><div class="md"><p>済んだ話</p><p>二段落目</p></div></div>
          <div class="tl-comment-reply-row"><button type="button" class="tl-comment-resolve">✅解決済み</button></div>
        </div>
        <div class="tl-bubble-footer"><span class="tl-bubble-time">00:00</span></div>
      </div>
      <button type="button" class="tl-item-star">☆</button>
    </div>
  </div>`;
  document.body.append(root);
  const item = instanceOf(root.querySelector(".tl-item"), HTMLElement, "the item");
  const part = (selector: string) =>
    instanceOf(item.querySelector(selector), HTMLElement, selector);
  return { item, part, remove: () => root.remove() };
}

describe("an item, folded", () => {
  test("its bubble is drawn, its frame cut to one line's height", () => {
    const { item, part, remove } = mount(true);
    expect(getComputedStyle(part(".tl-bubble")).display).not.toBe("none");
    const frame = getComputedStyle(part(".tl-bubble-body"));
    expect(frame.display).not.toBe("none");
    // Its height (a calc of its line, which happy-dom does not compute) is
    // read from the rule below; here, that it may be that low, and does not
    // cut (its text box cuts itself; the label on its edge is not cut).
    expect(frame.overflow).toBe("visible");
    expect(frame.position).toBe("relative");
    expect(frame.minHeight).toBe("0");
    for (const pair of item.querySelectorAll(".tl-item-raw-toggle, .tl-item-star")) {
      expect(getComputedStyle(pair).display).not.toBe("none");
    }
    remove();
  });

  test("its text box is cut at its first line; its head and buttons are not shown; the row under it has no height", () => {
    const { part, remove } = mount(true);
    // Its line clamp (which happy-dom does not compute) is read from the rule
    // below; here, that it cuts.
    expect(getComputedStyle(part(".tl-comment-body")).overflow).toBe("clip");
    expect(getComputedStyle(part(".tl-comment-on")).display).toBe("none");
    // The selected text a comment quotes is before its text: the one line is
    // the comment's own, not the quote's (kawaz 2026-11-30).
    expect(getComputedStyle(part(".tl-comment-selection")).display).toBe("none");
    expect(getComputedStyle(part(".tl-comment-reply-row")).display).toBe("none");
    const footer = getComputedStyle(part(".tl-bubble-footer"));
    expect(footer.height).toBe("0px");
    expect(footer.visibility).toBe("hidden");
    // Its text is as written: nothing put before it.
    expect(part(".tl-comment-body").textContent).toBe("済んだ話二段落目");
    remove();
  });

  test("its open button has no look of its own", () => {
    const { part, remove } = mount(true);
    const button = getComputedStyle(part(".tl-item-fold"));
    expect(button.position).toBe("absolute");
    expect(button.width).toBe("1px");
    expect(button.height).toBe("1px");
    remove();
  });

  test("opened (not folded), nothing is cut, and it is not dimmed", () => {
    const { part, remove } = mount(false);
    const frame = getComputedStyle(part(".tl-bubble-body"));
    expect(frame.height).not.toBe("var(--tl-item-fold-height)");
    expect(getComputedStyle(part(".tl-comment-on")).display).not.toBe("none");
    expect(getComputedStyle(part(".tl-comment-selection")).display).not.toBe("none");
    expect(getComputedStyle(part(".tl-comment-reply-row")).display).not.toBe("none");
    expect(getComputedStyle(part(".tl-bubble-footer")).visibility).not.toBe("hidden");
    // No rule gives it an opacity: happy-dom says so with "" (not the
    // initial "1" a browser computes).
    expect(["", "1"]).toContain(getComputedStyle(part(".tl-bubble")).opacity);
    remove();
  });
});

/** Each rule of `css`: its prelude and the preludes of the blocks around it. */
function rules(css: string): { prelude: string; within: string[]; body: string }[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: { prelude: string; within: string[]; body: string }[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{") {
      stack.push(text.slice(start, i).trim());
      start = i + 1;
    } else if (c === "}") {
      const prelude = stack.pop() ?? "";
      const body = text.slice(start, i);
      if (!body.includes("{")) out.push({ prelude, within: [...stack], body });
      start = i + 1;
    }
  }
  return out;
}

describe("the frame, the label and the motion", () => {
  test("the frame's height is one line's, and its text box is cut at its first line with an ellipsis", async () => {
    const found = rules(await Bun.file(CSS_URL).text()).filter((rule) =>
      /\.tl-item\[data-folded\] > \.tl-bubble > \.tl-bubble-body,/.test(rule.prelude),
    );
    expect(found.map((rule) => rule.body).join("")).toMatch(
      /height:\s*var\(--tl-item-fold-height\)/,
    );
    const clamped = rules(await Bun.file(CSS_URL).text()).filter(
      (rule) => /data-folded/.test(rule.prelude) && /\.tl-comment-body/.test(rule.prelude),
    );
    expect(clamped.some((rule) => /-webkit-line-clamp:\s*1;/.test(rule.body))).toBe(true);
  });

  test("the label is CSS's words with no alternative text, put on the frame's top edge; not seen while it shrinks", async () => {
    const all = rules(await Bun.file(CSS_URL).text());
    const found = all.filter(
      (rule) => /data-folded/.test(rule.prelude) && /::before/.test(rule.prelude),
    );
    expect(found.length).toBe(1);
    const body = found[0]?.body ?? "";
    expect(body).toMatch(/content:\s*var\(--tl-item-fold-label\)\s*\/\s*""/);
    expect(body).toMatch(/position:\s*absolute/);
    expect(body).toMatch(/translate:\s*0 -50%/);
    // While it shrinks its frame cuts what is in it: the label waits.
    const closing = all.filter(
      (rule) => /data-fold-motion="close"/.test(rule.prelude) && /::before/.test(rule.prelude),
    );
    expect(closing.length).toBe(1);
    expect(closing[0]?.body).toMatch(/visibility:\s*hidden/);
    expect(closing[0]?.within.slice(0, 2)).toEqual([
      "@supports (interpolate-size: allow-keywords)",
      "@media (prefers-reduced-motion: no-preference)",
    ]);
  });

  test("every transition of the fold is under interpolate-size and no-preference", async () => {
    const found = rules(await Bun.file(CSS_URL).text()).filter(
      (rule) =>
        /data-fold-motion/.test(rule.prelude) && /transition|height|animation/.test(rule.body),
    );
    expect(found.length).toBeGreaterThanOrEqual(2);
    for (const rule of found) {
      expect(rule.within.slice(0, 2)).toEqual([
        "@supports (interpolate-size: allow-keywords)",
        "@media (prefers-reduced-motion: no-preference)",
      ]);
      // The frame does not fade: only its height moves (P37).
      expect(rule.body).not.toMatch(/opacity/);
    }
    expect(found.some((rule) => /interpolate-size:\s*allow-keywords/.test(rule.body))).toBe(true);
    // No transition is written for the fold outside them.
    const outside = rules(await Bun.file(CSS_URL).text()).filter(
      (rule) =>
        /data-fold(ed|-motion)/.test(rule.prelude) &&
        /transition/.test(rule.body) &&
        !rule.within.includes("@media (prefers-reduced-motion: no-preference)"),
    );
    expect(outside).toEqual([]);
  });
});
