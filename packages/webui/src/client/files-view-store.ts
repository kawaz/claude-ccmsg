// Files タブの表示状態 (選択ファイル + FileViewer の markdown モード) の per-sid
// 永続化 (kawaz r17 mid=5、2026-07-14 初版; r26 mid=112、2026-07-17 で意味論拡張)。
//
// 初版は「そのファイルを preview で見ていた瞬間だけ preview を復元する」= record
// の `viewMode` を per-path 情報として扱っていた。実運用では A(preview) → B → A
// のように別ファイルを一度でも挟むと B 選択時に record が {B, code} で上書きされ、
// A に戻ったとき saved.path !== A で復元経路を外れる (kawaz の「タブ切り替えの
// たびにコードビューへ戻る」感覚の真因)。
//
// r26 mid=112 以降は `viewMode` を **per-sid の markdown モードの last choice**
// として扱う (path は依然 selectedPath 復元用 = SessionView が使う)。restore は
// saved.path === path の一致ではなく isMarkdownPath(path) 判定で行い、markdown を
// 開くたびに「そのセッションで最後に確定した markdown モード」を再現する。非
// markdown ファイル選択では `viewMode` を上書きせず継承する (= 途中で .ts を
// 見ても markdown モードの記憶を失わない、resolveFilesViewSave の役割)。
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

/** markdown をまだ一度もトグルしていないセッションで開くモード。プレビューで
 * 開く (kawaz 2026-12-02「プレビュー可能なファイルはデフォでプレビューにして
 * 欲しい。md がいつもソースが出てくるのがうざい」)。 */
export const DEFAULT_MARKDOWN_VIEW_MODE = "preview";

/** Restore する viewMode を決める純関数 — FileViewer の path 遷移 effect と
 * 同一ロジックを test で固定するために切り出す。「該当 path が markdown なら
 * saved.viewMode (無ければ DEFAULT_MARKDOWN_VIEW_MODE) を採用、そうでなければ
 * 常に code」という規則で、path が一致しなくても復元するのが要 (r26 mid=112)
 * なので純関数として明示する。 */
export function resolveMarkdownViewMode(
  saved: FilesViewState | null,
  path: string,
  /** 行範囲付きで開かれたか (locator の `lineRange`)。指定行は code ビューの
   * 行番号付き表示にしか存在しない — preview は原文の行と対応しないので、
   * 復元した preview のまま開くとリンクが指した行が**どこにも見えない**。
   * 行指定は「この行を見せろ」という明示要求なので、記憶より優先する。 */
  hasLineRange = false,
): "code" | "preview" {
  if (!isMarkdownPath(path)) return "code";
  if (hasLineRange) return "code";
  return saved?.viewMode ?? DEFAULT_MARKDOWN_VIEW_MODE;
}

/** Restore 直後に保存し直す viewMode を決める純関数。markdown を開いた時は
 * 復元値 (= その場の viewer 表示値) をそのまま record.viewMode に、非
 * markdown を開いた時は **saved.viewMode をそのまま継承** する — 非
 * markdown で "code" を書き戻すと「一度でも .ts を開くと markdown モード
 * 記憶が失われる」r26 mid=112 の再発になる。saved が無い初回は
 * DEFAULT_MARKDOWN_VIEW_MODE。 */
export function resolveMarkdownViewModePersist(
  saved: FilesViewState | null,
  path: string,
  restored: "code" | "preview",
  /** 行範囲由来で code を強制したか。強制はその 1 回のナビゲーションに対する
   * 上書きであってユーザの選択ではないので、記憶には書かない — 行付きリンクを
   * 1 度踏んだだけで以後の markdown が全部 code で開くのは、r26 mid=112 で
   * 潰した「一度 .ts を開くと記憶が消える」と同じ壊れ方になる。 */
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
 * ただし今画面で見ているセッション (selectedSid) の record は残す — 終わった
 * セッションや 10 日超前のセッションを見ている間も、Timeline から Files に
 * 戻れば最後に見ていたファイルが開く (kawaz 2026-11-25)。
 * peers が未 hydrate (空) の間は呼び出し側が gate する (比較対象が無い
 * 状態で全消しする事故の防止)。 */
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
