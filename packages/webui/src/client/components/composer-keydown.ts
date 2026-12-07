// Composer 入力欄の keydown 分岐と textarea auto-grow の pure 関数群。
// Composer.tsx (JSX) から分離しているのは、bun test で JSX runtime を
// 巻き込まずに分岐 spec を単体テストできるようにするため — 既存の webui/test
// も全て `.ts` (JSX を含まない) の import 慣習に揃える。

/** Composer 入力欄の上限行数 (これを超えたら textarea 内スクロールに切替)。
 * 1 行あたり CSS 側 `.composer textarea` の line-height 相応 (グローバル body
 * inherit の system-ui, 1rem = 1 行) + textarea 上下 padding 0.4rem × 2 を
 * autosizeTextarea 内で rem→px 換算して max height にする。 */
export const COMPOSER_LINE_REM = 1;
export const COMPOSER_PADDING_REM = 0.8;
export const COMPOSER_MAX_LINES = 10;
export const COMPOSER_MAX_HEIGHT_REM =
  COMPOSER_LINE_REM * COMPOSER_MAX_LINES + COMPOSER_PADDING_REM;

/** keydown event を送信か textarea 既定の改行かに分類する pure function。
 * Cmd+Enter (macOS) または Ctrl+Enter (Linux/Windows) で送信し、素の Enter と
 * Shift+Enter はどちらも既定の改行に任せる (false を返して preventDefault しない)。
 * IME 変換確定の Enter (`isComposing === true`) も変換 UI を壊さないよう既定に任せる。
 *
 * DOM を組まずにキーボード分岐だけを単体テストできるよう pure function にしている
 * (webui/test/composer.test.ts)。 */
export function shouldSendOnKeyDown(e: {
  key: string;
  isComposing?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  // shiftKey / altKey は分岐に使わないが、KeyboardEvent 由来の event object を
  // そのまま渡せるよう optional で受ける (test 側で `{ ..., shiftKey: true }`
  // 形式の spec 網羅を書きたいので必要)。
  shiftKey?: boolean;
  altKey?: boolean;
}): boolean {
  if (e.key !== "Enter") return false;
  if (e.isComposing) return false;
  return !!(e.metaKey || e.ctrlKey);
}

/** textarea の scrollHeight ベースで content 相応の高さ (px) を計算し反映する。
 * DOM を触るので必ず effect の中で呼ぶ。値は px 単位、CSS 側の max-height
 * (rem) を JS 側の rem→px 換算で頭打ちにする — root font-size は 16px 前提
 * だが getComputedStyle でユーザ設定を尊重する。
 *
 * measure ステップ: 一度 height を "auto" にリセットしてから scrollHeight を
 * 読み直すのは、既に伸びている textarea の scrollHeight が「今の height と
 * 同値」に頭打ちされ、縮小したい時に scrollHeight が最新 content 高より
 * 大きいまま止まるのを避けるため。 */
export function autosizeTextarea(el: HTMLTextAreaElement, maxHeightRem: number): void {
  const rootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize || "16");
  const maxPx = maxHeightRem * rootFontSize;
  el.style.height = "auto";
  const next = Math.min(el.scrollHeight, maxPx);
  el.style.height = `${next}px`;
}
