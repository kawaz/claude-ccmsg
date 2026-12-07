// Files タブの表示状態 (選択ファイル + FileViewer の markdown モード) の per-sid 永続化。
//
// `viewMode` は特定パス用ではなく、セッション単位で最後に選んだ markdown 表示モードとして扱う。
// 特定パスに紐づけると、A(preview) → B(.ts) → A のように別ファイルを挟むだけで
// markdown モードの記憶が失われるため、復元は `saved.path === path` ではなく
// `isMarkdownPath(path)` で判定する。非 markdown ファイル選択時は `viewMode` を
// 上書きせず引き継ぐ (`resolveMarkdownViewModePersist`)。
//
// セッション入力欄の draft (SessionInputComposer) と同じ保存・削除ルールで localStorage に持つ:
//  - key は `ccmsg.filesView.<sid>`、値は { path, viewMode, updatedAt }
//  - mount-time sweep で (a) peers に居ない sid、(b) 10 日超非アクティブ
//    (peers.last_activity_at、無ければ record 自身の updatedAt) を削除
import { jsonText, type Output, parseWith } from "@ccmsg/protocol";
import * as v from "valibot";
import { type AppState, selectedSid } from "./store.ts";
import { readStorage, sweepStaleBySid, writeStorage } from "./storage.ts";
import { isMarkdownPath } from "./utils.ts";

export const FILES_VIEW_PREFIX = "ccmsg.filesView.";
// セッション入力欄の draft (session-input-store.ts の CLEANUP_STALE_MS) と同じ 10 日。値を import
// せず独立定義なのは意図的 — 「同じルール」は現時点の仕様の一致であって、
// 片方の将来変更が黙ってもう片方に波及してよい結合ではない。
export const FILES_VIEW_STALE_DAYS = 10;
export const FILES_VIEW_STALE_MS = FILES_VIEW_STALE_DAYS * 24 * 60 * 60 * 1000;

const FilesViewStateSchema = v.object({
  /** repo-relative path selected in the FileTree (fileHref の path 部)。 */
  path: v.string(),
  /** そのセッションで **最後に確定した markdown モード**。非 markdown ファイル
   * では画面上のトグルが出ないので現行の値がそのまま持ち越される (= 途中で
   * .ts を挟んでも記憶が失われない)。isMarkdownPath === false の path を復元
   * する時は viewer 側は常に "code" 扱いだが、record はここに保持している
   * markdown モードを維持する。 */
  viewMode: v.picklist(["code", "preview"]),
  /** ISO-8601 stamp of the last update; sweep の fallback 基準。 */
  updatedAt: v.string(),
});
export type FilesViewState = Output<typeof FilesViewStateSchema>;
const FilesViewStateTextSchema = jsonText(FilesViewStateSchema);

/** markdown をまだ一度もトグルしていないセッションの既定表示モード。
 * プレビュー可能なファイルは初回からプレビューで開く。 */
export const DEFAULT_MARKDOWN_VIEW_MODE = "preview";

/** 復元する viewMode を決める純関数。
 * `path` が一致しなくても markdown ならセッションの記憶値 (未保存なら既定値) を復元し、
 * 非 markdown は常に code とする。 */
export function resolveMarkdownViewMode(
  saved: FilesViewState | null,
  path: string,
  /** 行範囲付きで開かれたか (locator の `lineRange`)。指定行は code ビューの
   * 行番号表示でしか指せないため、記憶値より優先して code で開く。 */
  hasLineRange = false,
): "code" | "preview" {
  if (!isMarkdownPath(path)) return "code";
  if (hasLineRange) return "code";
  return saved?.viewMode ?? DEFAULT_MARKDOWN_VIEW_MODE;
}

/** 復元直後に保存し直す viewMode を決める純関数。
 * markdown では復元値をそのまま保存し、非 markdown では既存の記憶値を継承する
 * (非 markdown で "code" を書き戻すと、`.ts` 等を開いただけで markdown モードの記憶が失われるため)。
 * 初回 (saved なし) は `DEFAULT_MARKDOWN_VIEW_MODE`。 */
export function resolveMarkdownViewModePersist(
  saved: FilesViewState | null,
  path: string,
  restored: "code" | "preview",
  /** 行範囲指定による code 強制か。単発の強制表示はユーザのモード選択ではないため、
   * 記憶値を上書きしない。 */
  hasLineRange = false,
): "code" | "preview" {
  if (hasLineRange) return saved?.viewMode ?? DEFAULT_MARKDOWN_VIEW_MODE;
  if (isMarkdownPath(path)) return restored;
  return saved?.viewMode ?? DEFAULT_MARKDOWN_VIEW_MODE;
}

export function filesViewKey(sid: string): string {
  return `${FILES_VIEW_PREFIX}${sid}`;
}

/** The stored Files view of a session, or null when there is none or what is
 * stored does not read as one. */
export function loadFilesView(sid: string): FilesViewState | null {
  const raw = readStorage(filesViewKey(sid));
  if (raw === null) return null;
  const read = parseWith(FilesViewStateTextSchema, raw);
  return read.ok ? read.value : null;
}

export function saveFilesView(sid: string, state: Omit<FilesViewState, "updatedAt">): void {
  // storage unavailable (private mode / quota) — 選択自体は locator が
  // 持っているので、復元だけが効かなくなる (無害に degrade)。
  const payload: FilesViewState = { ...state, updatedAt: new Date().toISOString() };
  writeStorage(filesViewKey(sid), JSON.stringify(payload));
}

/** session-input-store.ts の cleanupStaleSessionInputs と同じ 2 規則の mount-time sweep:
 *  (a) sid が peers に居ない — 対象セッションが消えており復元先がない
 *  (b) 対象セッションが 10 日超非アクティブ (peers.last_activity_at、
 *      無ければ record 自身の updatedAt を fallback)
 * ただし今画面で見ているセッション (`selectedSid`) の record は残す。
 * 終了済みや 10 日超前のセッションでも、Timeline から Files に戻った際に最後に見ていたファイルを開けるようにするため。
 * peers が未 hydrate (空) の間は呼び出し側が gate する (比較対象が無い状態で全消しする事故の防止)。 */
export function cleanupStaleFilesViews(state: AppState, now: number = Date.now()): void {
  sweepStaleBySid(
    FILES_VIEW_PREFIX,
    state,
    FILES_VIEW_STALE_MS,
    (sid) => loadFilesView(sid)?.updatedAt,
    now,
    selectedSid(state),
  );
}
