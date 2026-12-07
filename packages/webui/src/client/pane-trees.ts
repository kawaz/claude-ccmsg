// セッション内の 2 つの左ペイン (Timeline のエージェント一覧、Files のツリー) の開閉状態。
// サイドバー (`store.ts` の `sidebarOpen`) と同じく既定は「開」、セッションヘッダの ☰
// (`SessionPaneToggle`) と Timeline 末尾の active agents 行 (DR-0054 §4) で切り替え、
// ペイン下部のボタン (`PaneHideButton`) で閉じる。保存先は `sessionStorage` (`storage.ts` の
// 「窓ごとの状態」) とし、他ウィンドウや新規タブへは波及させない。
//
// Timeline のエージェント一覧は、開いた時点で狭幅 (`layoutNarrow`) なら既定を「閉」にする
// (DR-0025)。既定が効くのは保存値が無い初回のみで、以後のリサイズでは自動切替しない。
//
// 目的 (本文を広く表示する) はセッションに依らないため、全セッション共通の値を使う。
import { parseWith } from "@ccmsg/protocol";
import * as v from "valibot";
import { flagText, readSessionStorage, writeSessionStorage } from "./storage.ts";

export type PaneTree = "timeline" | "files";

export type PaneTreesOpen = Readonly<Record<PaneTree, boolean>>;

const PANE_TREE_OPEN_KEYS: Readonly<Record<PaneTree, string>> = {
  timeline: "ccmsg.timelineTreeOpen",
  files: "ccmsg.filesTreeOpen",
};

const PaneTreeOpenTextSchema = flagText(v.boolean());

function initialPaneTreeOpen(pane: PaneTree, byDefault: boolean): boolean {
  const raw = readSessionStorage(PANE_TREE_OPEN_KEYS[pane]);
  const read = raw === null ? null : parseWith(PaneTreeOpenTextSchema, raw);
  return read?.ok ? read.value : byDefault;
}

/** `narrow`: 開いた時の幅がスマホの幅か (layout-mode.ts の layoutNarrow)。 */
export function initialPaneTreesOpen(narrow: boolean): PaneTreesOpen {
  return {
    timeline: initialPaneTreeOpen("timeline", !narrow),
    files: initialPaneTreeOpen("files", true),
  };
}

/** 書くのは人が切り替え口を押した時だけ (reducer は純粋なまま、DR-0005 §1)。 */
export function savePaneTreeOpen(pane: PaneTree, open: boolean): void {
  writeSessionStorage(PANE_TREE_OPEN_KEYS[pane], open ? "1" : "0");
}
