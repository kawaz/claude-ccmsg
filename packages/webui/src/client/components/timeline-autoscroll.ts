/** timeline 新着到達時の自動 scroll 判定。
 *
 * ROOM の timeline は event 追加のたびに `room.timeline` が伸びる。全 event
 * 到着ごとに無条件で末尾へ飛ばすと、過去ログを遡っている最中に
 * 勝手に最下部へ引き戻されてしまうため、append **前** に末尾に居た時だけ
 * append 後の末尾に追随する。
 *
 * 実装分担:
 * - **`isAtBottom` (本ファイル)**: DOM element の scroll 3 メトリクス
 *   (`scrollTop` / `clientHeight` / `scrollHeight`) から末尾判定する pure function。
 *   境界条件を単体テストするため pure に切り出している。
 * - **RoomView.tsx**: `onScroll` で `isAtBottom` を毎回 Ref に記録し、
 *   `useLayoutEffect` (`[room.timeline]` 依存) で paint 前に Ref が `true` の時のみ
 *   末尾を保持する (useScrollHold.ts。後から伸びても末尾に留まり、手動スクロールで手放す)。
 *
 * append 直前に DOM を読む代わりに scroll ごとに最新状態を Ref へキャッシュすることで、
 * Store 側の副作用に頼らず Preact の commit タイミングに載せられる。
 */

/** el が縦スクロールで末尾 (もう下に何もない位置) に居るかを判定する。
 *
 * epsilon (px) は「サブピクセル・rendering 誤差 / high-DPI 端数を末尾扱いに
 * するための吸収」。ズームや display scaling で `scrollTop + clientHeight`
 * が `scrollHeight` にちょうど一致せず 0.x px の残差になることがあり、
 * 厳密比較だと「一番下まで自分でスクロールしたはずなのに末尾扱いされない」
 * となるので、既定 1px の余裕を持たせる。
 *
 * scroll できないほど短い timeline (`scrollHeight <= clientHeight`) は
 * 必然的に `scrollTop === 0` なので `0 + clientHeight >= clientHeight - 1`
 * = true を返し、末尾扱いになる (= 新着で末尾追随 = 空 room / 短い timeline
 * が伸び始めた最初から追随する、意図した挙動)。
 */
export function isAtBottom(
  el: { scrollTop: number; clientHeight: number; scrollHeight: number },
  epsilon = 1,
): boolean {
  return el.scrollTop + el.clientHeight >= el.scrollHeight - epsilon;
}
