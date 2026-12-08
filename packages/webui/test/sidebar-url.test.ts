// サイドバーのフォームパネルの中身を URL に載せる文法 (sidebar-url.ts)。
// 表は docs/design/webui-url-grammar.md。どのパネルが開いているかは URL に
// 載せない (sidebar-panel.test.ts)。
import { describe, expect, test } from "bun:test";
import {
  EMPTY_SIDEBAR_URL,
  LAUNCH_FORM_FIELDS,
  hasSidebarState,
  parsePeerSortKey,
  parseSidebarUrl,
  sameSidebarState,
  withSidebarState,
  type SidebarUrlState,
} from "../src/client/sidebar-url.ts";

describe("parseSidebarUrl", () => {
  // どのパネルが開いているかは URL に載せない。`sb.panel` の付いた URL も、
  // その値は読まない。
  test("sb.panel は読まない", () => {
    expect(parseSidebarUrl("?sb.panel=new")).toEqual(EMPTY_SIDEBAR_URL);
    expect(parseSidebarUrl("?sb.panel=search&sb.search=foo")).toEqual({
      launch: {},
      search: "foo",
    });
  });

  // 欄の名前は起動の入力の field 名だけ。それ以外の名前 (大文字の旧来の
  // 書き方も含む) は、見えない入力として紛れ込まない。
  test("sb.<field> は起動フォームの欄の名前だけを拾う", () => {
    const state = parseSidebarUrl(
      "?sb.fork_session=true&sb.resume=sid-1&sb.type=fork&sb.session_id=x&sb.command=y",
    );
    expect(state.launch).toEqual({
      fork_session: "true",
      resume: "sid-1",
    });
  });

  test("起動フォームの欄はどれも URL から読める", () => {
    const query = LAUNCH_FORM_FIELDS.map((field) => `sb.${field}=v-${field}`).join("&");
    const state = parseSidebarUrl(`?${query}`);
    expect(Object.keys(state.launch)).toEqual([...LAUNCH_FORM_FIELDS]);
  });

  // ページ固有の query (`/usage?days=`) は別の名前空間で、こちらは触らない。
  test("sb. の付かない query は起動フォームの欄に混ざらない", () => {
    expect(parseSidebarUrl("?days=7&sb.search=foo")).toEqual({
      search: "foo",
      launch: {},
    });
  });

  // 複数行の prompt は %0A で運ぶ (JSON 値を使わない理由でもある)。
  test("複数行の値は URL エンコードのまま往復する", () => {
    expect(parseSidebarUrl("?sb.prompt=a%0Ab").launch.prompt).toBe("a\nb");
  });

  // 壊れたエスケープを含む URL でフォームを中途半端に開かない。
  test("壊れた percent エスケープは空の状態", () => {
    expect(parseSidebarUrl("?sb.cwd=%zz")).toEqual(EMPTY_SIDEBAR_URL);
  });

  test("sb.* を持つかを hasSidebarState が答える", () => {
    expect(hasSidebarState(parseSidebarUrl(""))).toBe(false);
    expect(hasSidebarState(parseSidebarUrl("?days=7&sb.panel=new"))).toBe(false);
    expect(hasSidebarState(parseSidebarUrl("?sb.search="))).toBe(true);
    expect(hasSidebarState(parseSidebarUrl("?sb.resume=x"))).toBe(true);
  });
});

describe("withSidebarState / round-trip", () => {
  const filled: SidebarUrlState = {
    search: null,
    launch: { fork_session: "true", resume: "sid-1", prompt: "a\nb" },
  };

  test("組み立てた URL を読み戻すと同じ状態になる", () => {
    const url = withSidebarState("/s/sid-1/timeline/head", filled);
    expect(parseSidebarUrl(new URL(url, "http://x").search)).toEqual(filled);
  });

  test("path とページ固有 query は素通しで、sb.* だけが差し替わる", () => {
    const url = withSidebarState("/usage/stats/daily?days=7&sb.search=old", filled);
    expect(url.startsWith("/usage/stats/daily?")).toBe(true);
    expect(new URL(url, "http://x").searchParams.get("days")).toBe("7");
    expect(parseSidebarUrl(new URL(url, "http://x").search)).toEqual(filled);
  });

  // The fragment names a place inside what the page shows (a file's
  // preview): recomposing `sb.*` must not drop it.
  test("#fragment は素通しで残る", () => {
    const href = "/s/sid-1/files?path=docs%2Fq.md#3344-Q3";
    expect(withSidebarState(href, EMPTY_SIDEBAR_URL)).toBe(href);
    const url = withSidebarState(href, filled);
    expect(new URL(url, "http://x").hash).toBe("#3344-Q3");
    expect(parseSidebarUrl(new URL(url, "http://x").search)).toEqual(filled);
    expect(withSidebarState("/r/room-1?sb.search=x#x", EMPTY_SIDEBAR_URL)).toBe("/r/room-1#x");
  });

  test("空の状態を書けば sb.* が消える (ページ固有 query は残る)", () => {
    expect(withSidebarState("/usage/stats/daily?days=7&sb.cwd=/a", EMPTY_SIDEBAR_URL)).toBe(
      "/usage/stats/daily?days=7",
    );
    expect(withSidebarState("/r/room-1?sb.search=x", EMPTY_SIDEBAR_URL)).toBe("/r/room-1");
  });

  // 同じ状態が常に同じ文字列になる (欄は LAUNCH_FORM_FIELDS の順)。
  test("欄の並びは入力順に依存しない", () => {
    const a = withSidebarState("/x", { ...filled, launch: { prompt: "p", continue: "true" } });
    const b = withSidebarState("/x", { ...filled, launch: { continue: "true", prompt: "p" } });
    expect(a).toBe(b);
    expect(a).toBe("/x?sb.continue=true&sb.prompt=p");
  });
});

describe("sameSidebarState", () => {
  // 同値なら store が参照を据え置く = フォームの seed をやり直さない。
  test("値が同じなら true (別インスタンスでも)", () => {
    expect(
      sameSidebarState(parseSidebarUrl("?sb.cwd=/a"), {
        search: null,
        launch: { cwd: "/a" },
      }),
    ).toBe(true);
  });

  test("欄が 1 つでも違えば false", () => {
    expect(sameSidebarState(parseSidebarUrl("?sb.cwd=/a"), parseSidebarUrl(""))).toBe(false);
    expect(sameSidebarState(parseSidebarUrl("?sb.cwd=/a"), parseSidebarUrl("?sb.cwd=/b"))).toBe(
      false,
    );
  });
});

describe("parsePeerSortKey", () => {
  test("保存された値が語彙外・未保存なら既定の prompt", () => {
    expect(parsePeerSortKey("name")).toBe("name");
    expect(parsePeerSortKey("bogus")).toBe("prompt");
    expect(parsePeerSortKey(null)).toBe("prompt");
  });
});
