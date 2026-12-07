import { ADMIN_ID } from "../store.ts";

/** agent 発 (`from !== ADMIN_ID`) の msg 本文をフル markdown として描画するかの
 * 分岐判定。u1 (ユーザ) 発は false を返し、呼び出し側 (TimelineItem MsgItem) は
 * restricted モードの MarkdownView (code / codeblock / blockquote のみ有効、
 * 他は verbatim) に落とす。`from` から `ADMIN_ID` (= "u1") を除く全てが対象。
 *
 * bun test の JSX runtime を巻き込まず単体テストできるよう .ts に分離している。 */
export function shouldRenderAsMarkdown(from: string): boolean {
  return from !== ADMIN_ID;
}
