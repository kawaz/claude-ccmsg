/** timeline の末尾判定。DOM element の scroll 3 メトリクス (`scrollTop` /
 * `clientHeight` / `scrollHeight`) から末尾に居るかを判定する pure function で、
 * 境界条件を単体テストするため pure に切り出している。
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
 * = true を返し、末尾扱いになる (= 短い timeline が伸び始めた最初から末尾
 * 扱いになる、意図した挙動)。
 */
export function isAtBottom(
  el: { scrollTop: number; clientHeight: number; scrollHeight: number },
  epsilon = 1,
): boolean {
  return el.scrollTop + el.clientHeight >= el.scrollHeight - epsilon;
}
