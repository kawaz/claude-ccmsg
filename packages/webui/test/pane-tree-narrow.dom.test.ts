// DR-0025: スマホ幅 (app.css の 720px ブレークポイント未満) で開いたウィンドウでは、
// Timeline のエージェント一覧は既定で非表示、Files ツリーは既定で表示。
// sessionStorage に有効な保存値があればそれに従い、不正値は未保存扱いとする。
// ブレークポイント判定は app.css の @media に依存するため、app.css をそのまま読み込んで
// 390×844 で検証する (広幅の既定値は pane-tree-toggle.dom.test.ts)。
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { initialState } from "../src/client/store.ts";
import { withDom } from "./dom.ts";

withDom({ width: 390, height: 844 });

const TIMELINE_KEY = "ccmsg.timelineTreeOpen";
const FILES_KEY = "ccmsg.filesTreeOpen";
let style: HTMLStyleElement | null = null;

beforeAll(async () => {
  style = document.createElement("style");
  style.textContent = await Bun.file(new URL("../src/public/app.css", import.meta.url)).text();
  document.head.append(style);
});
afterAll(() => {
  style?.remove();
  style = null;
});
beforeEach(() => {
  sessionStorage.removeItem(TIMELINE_KEY);
  sessionStorage.removeItem(FILES_KEY);
});

test("with nothing stored, the agent list is hidden and the Files tree is there", () => {
  expect(window.innerWidth).toBe(390);
  expect(initialState().paneTreesOpen).toEqual({ timeline: false, files: true });
});

test("what this window stored wins over the width", () => {
  sessionStorage.setItem(TIMELINE_KEY, "1");
  expect(initialState().paneTreesOpen.timeline).toBe(true);
  sessionStorage.setItem(TIMELINE_KEY, "0");
  expect(initialState().paneTreesOpen.timeline).toBe(false);
});

test("a value that does not read is as if nothing were stored", () => {
  sessionStorage.setItem(TIMELINE_KEY, "garbage");
  expect(initialState().paneTreesOpen.timeline).toBe(false);
});
