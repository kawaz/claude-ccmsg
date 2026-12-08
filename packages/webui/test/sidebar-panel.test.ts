// サイドバーのフォームパネルの開閉 (sidebar-panel.ts): store の状態で、URL にも
// 履歴にも載せず、窓ごとの状態として sessionStorage に覚える (DR-0075)。
import { afterEach, describe, expect, test } from "bun:test";
import {
  initialSidebarPanel,
  SIDEBAR_PANEL_KEY,
  toggleSidebarPanel,
} from "../src/client/sidebar-panel.ts";
import { withDom } from "./dom.ts";

withDom();

afterEach(() => {
  sessionStorage.clear();
});

describe("toggleSidebarPanel", () => {
  test("開いていなければ開き、同じものを押せば閉じる", () => {
    expect(toggleSidebarPanel(null, "session-search")).toBe("session-search");
    expect(toggleSidebarPanel("session-search", "session-search")).toBeNull();
  });

  test("別の panel を押すと入れ替わる (排他)", () => {
    expect(toggleSidebarPanel("session-search", "session-creator")).toBe("session-creator");
  });
});

describe("initialSidebarPanel", () => {
  test("この窓で最後に開いていたパネルで始まる", () => {
    sessionStorage.setItem(SIDEBAR_PANEL_KEY, '"session-creator"');
    expect(initialSidebarPanel()).toBe("session-creator");
    sessionStorage.setItem(SIDEBAR_PANEL_KEY, "null");
    expect(initialSidebarPanel()).toBeNull();
  });

  test("保存されていない・読めない値は閉じた状態", () => {
    expect(initialSidebarPanel()).toBeNull();
    sessionStorage.setItem(SIDEBAR_PANEL_KEY, '"nope"');
    expect(initialSidebarPanel()).toBeNull();
    sessionStorage.setItem(SIDEBAR_PANEL_KEY, "{");
    expect(initialSidebarPanel()).toBeNull();
  });
});
