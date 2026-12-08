// サイドバーのフォームパネル (新規セッション / セッション検索) の中身を URL に載せるための文法。
//
// path はメインペインの中身だけを名指しする (`/r/<id>`、`/s/<sid>/<tab>`、
// `/usage` …)。パネルの中身 (検索の語、起動フォームの初期値) はメインペイン
// の中身を変えないので、path ではなく `sb.` 接頭辞付きの query に載せる。
// どのパネルが開いているか (開閉の状態) は URL に載せない (sidebar-panel.ts、
// DR-0075)。
//
// - `sb.<field>=<value>` — 起動フォームの欄の初期値。名前は起動の入力
//   (DR-0018 §3.2 の `LaunchInput`) の field 名そのもの (`cwd` / `resume` /
//   `fork_session` …、`LAUNCH_FORM_FIELDS`)。それ以外の名前は採用しない。
// - `sb.search=<query>` — Session Search の検索語。
//
// hash は使わない (Timeline のアンカーが既に使っている)。JSON 値も使わない —
// 値は素の文字列で、複数行の prompt も URL エンコード (`%0A`) で足りる。
import { parseWith } from "@ccmsg/protocol";
import * as v from "valibot";

const PREFIX = "sb.";

/** 起動フォームの欄、表示の順。名前は起動の入力の field 名 (claude のオプション
 * 名の snake_case)。予約キー (`search`) とは名前が重ならない。値の
 * 無いオプション (`continue` / `fork_session`) は `true` で on を表す。 */
export const LAUNCH_FORM_FIELDS = [
  "cwd",
  "model",
  "effort",
  "continue",
  "resume",
  "fork_session",
  "name",
  "prompt",
] as const;
export type LaunchFormField = (typeof LAUNCH_FORM_FIELDS)[number];

/** URL が運ぶ起動フォームの初期値。値は素の文字列のままで、欄として読める
 * か (model が語彙の中か、オプションが `true` か) は開く側
 * (session-creator.ts) が決める。 */
export type LaunchSeed = Readonly<Partial<Record<LaunchFormField, string>>>;

export interface SidebarUrlState {
  /** `sb.<field>` の集合。`LAUNCH_FORM_FIELDS` の名前だけ。 */
  launch: LaunchSeed;
  /** `sb.search`。null = URL が指定していない。 */
  search: string | null;
}

/** `sb.*` を 1 つも持たない URL の状態。 */
export const EMPTY_SIDEBAR_URL: SidebarUrlState = {
  launch: {},
  search: null,
};

/** query から `sb.*` を読む。壊れた percent エスケープを含む query は空の
 * 状態を返す — URL の一部が読めないときにフォームを中途半端な値で開くより、
 * 開かない方が正しい。 */
export function parseSidebarUrl(search: string): SidebarUrlState {
  if (/%(?![0-9a-fA-F]{2})/.test(search)) return EMPTY_SIDEBAR_URL;
  const query = new URLSearchParams(search);
  const launch: Partial<Record<LaunchFormField, string>> = {};
  for (const field of LAUNCH_FORM_FIELDS) {
    const value = query.get(`${PREFIX}${field}`);
    if (value !== null) launch[field] = value;
  }
  const searchWords = query.get(`${PREFIX}search`);
  if (searchWords === null && Object.keys(launch).length === 0) return EMPTY_SIDEBAR_URL;
  return { launch, search: searchWords };
}

/** `state` が `sb.*` を 1 つでも持つか。 */
export function hasSidebarState(state: SidebarUrlState): boolean {
  return (
    state.search !== null || LAUNCH_FORM_FIELDS.some((field) => state.launch[field] !== undefined)
  );
}

/** 書き出す `sb.*` の並び。欄を `LAUNCH_FORM_FIELDS` の順にするのは、同じ
 * 状態が常に同じ文字列になるようにするため (URL の異同で比較する箇所がある
 * のと、貼られた URL が入力順に依存してばらつくと差分が読めない)。 */
function sidebarEntries(state: SidebarUrlState): [string, string][] {
  const entries: [string, string][] = [];
  if (state.search !== null) entries.push([`${PREFIX}search`, state.search]);
  for (const field of LAUNCH_FORM_FIELDS) {
    const value = state.launch[field];
    if (value !== undefined) entries.push([`${PREFIX}${field}`, value]);
  }
  return entries;
}

/** URL の `sb.*` だけを差し替える。path と、そのページ固有の query
 * (`/usage?days=`)、`#fragment` (ファイルの中の場所) はそのまま — 別の名前
 * 空間なので互いに触らない。 */
export function withSidebarState(url: string, state: SidebarUrlState): string {
  const parsed = new URL(url, "http://x");
  const kept = new URLSearchParams();
  for (const [key, value] of parsed.searchParams) {
    if (!key.startsWith(PREFIX)) kept.append(key, value);
  }
  for (const [key, value] of sidebarEntries(state)) kept.append(key, value);
  const query = kept.toString();
  return `${parsed.pathname}${query === "" ? "" : `?${query}`}${parsed.hash}`;
}

/** 2 つの `sb.*` 状態が同じか。遷移のたびに parseSidebarUrl が新しい
 * オブジェクトを作るので、store 側でこれを見て同一なら前の参照を残す —
 * さもないと「ランチャーを開いたまま別セッションを開く」だけでフォームの
 * seed effect が張り直され、入力中の値が初期値に戻ってしまう。 */
export function sameSidebarState(a: SidebarUrlState, b: SidebarUrlState): boolean {
  if (a === b) return true;
  if (a.search !== b.search) return false;
  return LAUNCH_FORM_FIELDS.every((field) => a.launch[field] === b.launch[field]);
}

/** SESSIONS のソート順。localStorage に永続する。URL には載せない — 「今どう並べて見て
 * いるか」は貼って共有する類の状態ではない。 */
export const SORT_KEY_STORAGE = "ccmsg.peerSortKey";

/** Sidebar Sessions-list ordering keys, cycled by the sort-toggle button
 * (see Sidebar.tsx): "prompt" is the default (most recent *user* input first),
 * "name" is lexicographic on `sessionLabel`'s fields, so it doubles as an
 * alphabetical grouping by repo/ws/branch, "idle" surfaces the most recently
 * active session first, "connected" surfaces the most recently (re)connected
 * session first.
 *
 * "prompt" vs "idle" — they answer different questions and both stay available. "idle" reads `last_activity_at`, which every row going into a session's conversation moves, so a session grinding through a long autonomous run keeps floating to the top; "prompt" reads `last_user_input_at` (most recent user input on TL), which only moves when the user actually says something, so the list orders by the conversations the reader is in the middle of. */
export const PeerSortKeySchema = v.picklist(["name", "idle", "connected", "prompt"]);
export type PeerSortKey = v.InferOutput<typeof PeerSortKeySchema>;

/** 既定の "prompt" は「最後にユーザが入力したセッションが上」で、次にどれを
 * 見るかを探す動きに一番近い。 */
const StoredPeerSortKeySchema = v.optional(PeerSortKeySchema, "prompt");

/** 保存された並び順。保存されていない・読めない値は既定。 */
export function parsePeerSortKey(raw: string | null): PeerSortKey {
  const read = parseWith(StoredPeerSortKeySchema, raw ?? undefined);
  return read.ok ? read.value : v.getDefault(StoredPeerSortKeySchema);
}
