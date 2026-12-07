// Terminal タブ (SessionView の hyoui gateway iframe) の embed URL 組み立て純関数
// (docs/issue/archive/2026-07-21-webui-terminal-tab-embed.md)。
//
// gateway URL は daemon の `<configDir>/config.json` (`terminal_gateway_url`) が正本で、
// hello response 経由で `AppState.terminalGatewayUrl` に入る。webui 側には設定 UI や
// localStorage を持たない。

/** gateway base URL + HYOUI_SESSION_ID から、その端末の hyoui web ページ
 * (`/sessions/<id>`) を指す URL を組み立てる純関数。gateway URL の末尾
 * スラッシュの有無・path ありの base URL のいずれも受けられるよう、URL
 * コンストラクタで正規化する (base 末尾に `/` がなくても pathname 差し替えは
 * URL 側で確定的に動く)。base に path が付いていても hyoui gateway の URL
 * 仕様どおり常に `/sessions/<id>` を指す。
 *
 * 不正な gateway URL (parse 失敗 / http|https 以外) や空の sessionId の
 * 場合は null を返す — 呼び出し側は導線自体を出さないでフォールバックする。
 *
 * embed の query を付けないのが Terminal タブ (buildTerminalEmbedUrl) との
 * 差。embed=1 は iframe 用にヘッダを落とした版で、別タブで開く人向けの
 * ページとしてはヘッダのある素の `/sessions/<id>` が正しい。 */
export function buildTerminalPageUrl(
  gatewayBase: string | null,
  hyouiSessionId: string | null | undefined,
): string | null {
  if (!gatewayBase || !hyouiSessionId) return null;
  let base: URL;
  try {
    base = new URL(gatewayBase);
  } catch {
    return null;
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") return null;
  const page = new URL(base.toString());
  page.pathname = `/sessions/${encodeURIComponent(hyouiSessionId)}`;
  page.search = "";
  page.hash = "";
  return page.toString();
}

/** gateway base URL + HYOUI_SESSION_ID から iframe に流し込む embed URL を
 * 組み立てる純関数。URL の骨格は buildTerminalPageUrl と同じで、iframe 用の
 * query だけを足す。
 *
 * 不正な gateway URL (parse 失敗 / http|https 以外) や空の sessionId の
 * 場合は null を返す — 呼び出し側は「Terminal タブ自体を出さない」で
 * フォールバックする (設定 UI は廃止済み)。 */
export function buildTerminalEmbedUrl(
  gatewayBase: string | null,
  hyouiSessionId: string | null | undefined,
): string | null {
  const page = buildTerminalPageUrl(gatewayBase, hyouiSessionId);
  if (!page) return null;
  const embedded = new URL(page);
  // - resize=1: iframe サイズに合わせた PTY 自動リサイズ (embed は UI トグルが無く
  //   iframe 内の localStorage も分離されるためクエリで指定)
  // - fab=...: hyoui embed の入力フォーム呼び出しボタンの配置・見た目ヒント
  //   (優先順: ユーザ D&D 位置 > query > 既定)。
  //   right:16,bottom:64 で ccmsg 側の＋ボタン (right/bottom 1.2rem, 3.2rem 円) と
  //   重ならない位置に寄せる (80 は実機で離れすぎたため 64 に詰めた)。
  //   size:51,bg:#3b82f6 で＋ボタンと同径・同系青にし、色差による大きさの錯視を
  //   抑えて embed 外側と馴染ませる。
  //   未知 key は hyoui 側で無視されるため旧 gateway でも安全。
  embedded.search = "?embed=1&resize=1&fab=right:16,bottom:64,size:51,bg:%233b82f6";
  embedded.hash = "";
  return embedded.toString();
}
