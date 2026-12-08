// サイドバーのフォームパネル (新規セッション / セッション検索) のどれが開いているか
// (開閉の状態)。
//
// 開閉は画面の使い方の状態であり、URL にも履歴 (Navigation API) にも載せない
// (DR-0075)。サイドバーの在り / 無し (`store.ts` の `sidebarOpen`) と同じく
// store が持ち、窓ごとの状態として sessionStorage に覚える (storage.ts の表)。
// パネルの中身 (検索の語、起動フォームの初期値) は URL の `sb.*` が持つ
// (sidebar-url.ts)。閉じた時にそのパネルの `sb.*` を URL から外すことと、
// `sb.*` の付いた URL に新規に到達した時にそのパネルを開くことは、
// navigation.ts が受け持つ (`switchSidebarPanel`、`setupNavigation`)。
import { jsonText, parseWith } from "@ccmsg/protocol";
import * as v from "valibot";
import { readSessionStorage, writeSessionStorage } from "./storage.ts";
import type { Store } from "./useStore.ts";

const SidebarPanelKindSchema = v.picklist(["session-creator", "session-search"]);

/** 開けるフォームパネル。2 つは排他 (開いているのは高々 1 つ)。 */
export type SidebarPanelKind = v.InferOutput<typeof SidebarPanelKindSchema>;

/** パネルのトグル: 開いていれば閉じ、そうでなければそれを開く。 */
export function toggleSidebarPanel(
  current: SidebarPanelKind | null,
  kind: SidebarPanelKind,
): SidebarPanelKind | null {
  return current === kind ? null : kind;
}

export const SIDEBAR_PANEL_KEY = "ccmsg.sidebarPanel";

/** 保存の値: 開いているパネル、閉じていれば null。 */
const SidebarPanelTextSchema = jsonText(v.nullable(SidebarPanelKindSchema));

/** この窓で最後に開いていたパネル。保存されていない・読めない値は閉じた状態。 */
export function initialSidebarPanel(): SidebarPanelKind | null {
  const raw = readSessionStorage(SIDEBAR_PANEL_KEY);
  const read = raw === null ? null : parseWith(SidebarPanelTextSchema, raw);
  return read?.ok ? read.value : null;
}

/** 開いているパネルを `panel` にする。store を書き換え、この窓の状態として
 * 覚える。覚えるのはここだけ (reducer は純粋なまま、DR-0005 §1)。 */
export function setSidebarPanel(store: Store, panel: SidebarPanelKind | null): void {
  store.dispatch({ type: "sidebar-panel/set", panel });
  writeSessionStorage(SIDEBAR_PANEL_KEY, JSON.stringify(panel));
}
