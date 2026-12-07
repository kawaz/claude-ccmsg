# webui の URL 文法

webui の画面状態は 1 本の URL で完全に表現できる。ブックマーク・リロード・ブラウザの戻る・リンク共有のいずれでも同じ画面が復元され、URL を渡すだけで画面状態ごと共有できる。

## URL の構造 (3 つの独立した名前空間 + hash)

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 880 195" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif">
  <rect width="880" height="195" fill="#ffffff" rx="8"/>
  <rect x="16" y="24" width="150" height="36" rx="6" fill="#eef4ff" stroke="#3b82f6" stroke-width="1.5"/>
  <text x="91" y="47" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" fill="#1d4ed8">/s/&lt;sid&gt;/files</text>

  <text x="176" y="47" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="14" font-weight="700" fill="#64748b">?</text>

  <rect x="186" y="24" width="254" height="36" rx="6" fill="#ecfdf5" stroke="#10b981" stroke-width="1.5"/>
  <text x="313" y="47" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" fill="#047857">path=docs/q.md&amp;section=touched</text>

  <text x="450" y="47" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="14" font-weight="700" fill="#64748b">&amp;</text>

  <rect x="460" y="24" width="274" height="36" rx="6" fill="#fffbeb" stroke="#f59e0b" stroke-width="1.5"/>
  <text x="597" y="47" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" fill="#b45309">sb.panel=search&amp;sb.search=deploy</text>

  <rect x="746" y="24" width="118" height="36" rx="6" fill="#f5f3ff" stroke="#8b5cf6" stroke-width="1.5"/>
  <text x="805" y="47" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" fill="#6d28d9">#3344-Q3</text>

  <line x1="91" y1="60" x2="91" y2="92" stroke="#3b82f6" stroke-width="1.5"/>
  <line x1="313" y1="60" x2="313" y2="92" stroke="#10b981" stroke-width="1.5"/>
  <line x1="597" y1="60" x2="597" y2="92" stroke="#f59e0b" stroke-width="1.5"/>
  <line x1="805" y1="60" x2="805" y2="92" stroke="#8b5cf6" stroke-width="1.5"/>

  <rect x="16" y="92" width="150" height="84" rx="6" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1"/>
  <text x="91" y="114" text-anchor="middle" font-size="12" font-weight="700" fill="#1d4ed8">1. path</text>
  <text x="91" y="135" text-anchor="middle" font-size="11" fill="#334155">メインペインの中身</text>
  <text x="91" y="153" text-anchor="middle" font-size="11" fill="#64748b">どこを見ているか</text>
  <text x="91" y="169" text-anchor="middle" font-size="10" fill="#64748b">locator.ts</text>

  <rect x="186" y="92" width="254" height="84" rx="6" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1"/>
  <text x="313" y="114" text-anchor="middle" font-size="12" font-weight="700" fill="#047857">2. ページ固有 query</text>
  <text x="313" y="135" text-anchor="middle" font-size="11" fill="#334155">その path 専用の引数</text>
  <text x="313" y="153" text-anchor="middle" font-size="11" fill="#64748b">他の path へ遷移すると消える</text>
  <text x="313" y="169" text-anchor="middle" font-size="10" fill="#64748b">locator.ts</text>

  <rect x="460" y="92" width="274" height="84" rx="6" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1"/>
  <text x="597" y="114" text-anchor="middle" font-size="12" font-weight="700" fill="#b45309">3. sb.* query</text>
  <text x="597" y="135" text-anchor="middle" font-size="11" fill="#334155">サイドバー由来のフォームパネル</text>
  <text x="597" y="153" text-anchor="middle" font-size="11" fill="#64748b">path 遷移でも引き継がれる</text>
  <text x="597" y="169" text-anchor="middle" font-size="10" fill="#64748b">sidebar-url.ts</text>

  <rect x="746" y="92" width="118" height="84" rx="6" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1"/>
  <text x="805" y="114" text-anchor="middle" font-size="12" font-weight="700" fill="#6d28d9">#hash</text>
  <text x="805" y="135" text-anchor="middle" font-size="11" fill="#334155">ページ内アンカー</text>
  <text x="805" y="153" text-anchor="middle" font-size="11" fill="#64748b">アプリ状態に使わない</text>
  <text x="805" y="169" text-anchor="middle" font-size="10" fill="#64748b">そのまま保持</text>
</svg>
```

URL は 3 つの独立した名前空間で構成され、**互いに干渉しない**ことを規約とする。

| 名前空間 | 何を表すか | 書式例 |
|---|---|---|
| **path** | メインペインの中身 (どこを見ているか) | `/r/<room>`、`/s/<sid>/<tab>`、`/usage/…` |
| **ページ固有 query** | その path が持つ引数 | `?path=` `?lines=` `?from=` `?section=` `?days=` `?seek=` `?filter=` |
| **`sb.` 付き query** | サイドバー由来のフォームパネル | `?sb.panel=` `?sb.<field>=` `?sb.search=` |

### hash・値・実装の規約

- **hash はアプリ状態に使わない**: hash は「ページ内の位置」という本来の用途に限定する。具体的には Timeline のレコードアンカー (`#msg-…`) と、Files の markdown プレビュー内の位置 (`/s/<sid>/files?path=docs/q.md#3344-Q3`、見出し目次の id `md-section-…` または文書内の `<a id="…"></a>`) にのみ使う
- **hash の透過保持**: path や `sb.*` を hash に載せるとページ内アンカーと衝突する。hash は locator にも store にも入れず、`sb.*` の書き換えや path の正規化時もそのまま維持する
- **markdown リンクの展開**: markdown 内のリンク `[x](docs/q.md#3344-Q3)` の `#3344-Q3` は遷移先 URL の hash になり (行範囲 `#L10-L20` のみ `?lines=` へ変換される)、プレビュー描画後に該当 id の位置へスクロールする (折り畳まれた節の中なら展開する)
- **JSON 値を使わない**: query 値はすべて素の文字列とし、複数行の値も URL エンコード (`%0A`) で表現する
- **パーサの分離**: 正本実装は `packages/webui/src/client/locator.ts` (path + ページ固有 query) と `packages/webui/src/client/sidebar-url.ts` (`sb.*`) に分かれている。両者は独立したパーサであり、locator は `sb.*` を参照せず、逆も同様である。セッションと Timeline の path 生成 (`sessionHref` / `timelineHref`) は `packages/protocol/src/webui-url.ts` にあり、locator と daemon (発声コマンドへ渡す `url`、[say-command](./say-command.md)) で共有する

## path

| path | 画面 |
|---|---|
| `/` | ルーム未選択 |
| `/r/<room>` | ルームのログ (読み取り専用、DR-0036 §2) |
| `/r/<room>/m<mid>` | ルームの特定メッセージへアンカー |
| `/s/<sid>` | セッションで最後に見ていた画面へリダイレクト |
| `/s/<sid>/files` | Files タブ |
| `/s/<sid>/timeline/<position>` | Timeline (`head` またはレコード uuid。境界の吹き出し行も fold 内の行も指定でき、fold 内なら囲む fold と行内の fold を開いて着地する、DR-0058 §2。許可依頼は該当 `permit` 呼び出し行の uuid) |
| `/s/<sid>/timeline/agent/tm/<name>` | teammate の Timeline |
| `/s/<sid>/timeline/agent/sub/<agentId>` | サブエージェントの Timeline |
| `/s/<sid>/timeline/agent/wf/<runId>/<agentId>` | workflow 内エージェントの Timeline |
| `/s/<sid>/timeline/agent/agy/<conversationId>` | agy の会話とその子孫の Timeline (子も孫も同じ形で、親を入れない。DR-0073 §1) |
| `/s/<sid>/timeline/agent/tm/<name>/<position>`<br>`/s/<sid>/timeline/agent/sub/<agentId>/<position>`<br>`/s/<sid>/timeline/agent/wf/<runId>/<agentId>/<position>`<br>`/s/<sid>/timeline/agent/agy/<conversationId>/<position>` | 位置付きのエージェントの Timeline (DR-0073 §7)。`<position>` は、Claude Code のエージェントでは行の uuid、agy の会話では `step_index` の数字 (先頭に 0 を付けない。それ以外の綴りの path は画面を持たない)。開くとその位置へ着地し、読み込んだ範囲に無ければ位置の無い path に戻す。`seek` と `filter` は付かない |
| `/s/<sid>/terminal` · `/status` | 各タブ |
| `/usage` | LLM クオータ |
| `/usage/stats/<period>` | 使用量 (`daily` / `weekly` / `monthly`) |
| `/catalog` | コンポーネントカタログ |

## ページ固有 query

該当 path にのみ属し、他の path へ遷移すると消える。

| キー | 対象 path | 意味 |
|---|---|---|
| `path` | `/s/<sid>/files` | 開いているファイル。セッションの containment root からの相対パスまたは絶対パス。`~/` 始まりは daemon ユーザの HOME 基準で、開いた時点で相対 / 絶対パスへ置き換わる |
| `lines` | `/s/<sid>/files` | 選択行 (`<start>-<end>`) |
| `from` | `/s/<sid>/files` | リンク元ドキュメント (「もしかして」復帰用) |
| `section` | `/s/<sid>/files` | ファイルを選んだ Files の節。`touched` (触ったファイル) または `favorites` (お気に入り) なら、ワークスペースのツリーを開かず該当節の行を選択状態にする (DR-0024 §3.3)。その他の値と空値は「なし」としてワークスペースツリー側で開く。`/s/<sid>` の復元には含めない |
| `days` | `/usage/stats/<period>` | 集計日数 (単位の既定値と同じなら省略) |
| `seek` | `/s/<sid>/timeline/<position>` | `true` の場合のみ、指定行が読込済み範囲に無ければ見つかるまで過去分を読み込む (DR-0058 §2)。未指定または他の値の場合は末尾へ戻す (打ち間違えた uuid で全履歴を読まないため)。`head` には付けない。フィルタ項目のクリック遷移で付与される。先頭まで読んでも見つからなければ末尾へ戻り、見つからなかった旨を 1 行表示する。位置を変える遷移では引き継がない |
| `filter` | `/s/<sid>/timeline/<position>` | 表示絞り込み (`prompt`: ユーザ発言の吹き出し、`say`: say と PushNotification のバブル、`permit`: 許可依頼バブル、`bookmark`: ブックマーク済み項目、`comment`: コメント一覧と送信前プレビュー、`search`: 画面内検索に一致した項目。DR-0050、DR-0058、DR-0062、DR-0022。検索語自体は URL に載せない)。その他の値と空値は「なし」。agent の Timeline では読まない。位置変更の遷移では引き継ぎ、`filter` のみの変更は replace。`/s/<sid>` の復元には含めない |

## `sb.*` (サイドバーのフォームパネル)

対象は「新規セッション」と「Session Search」の 2 つ。これらは**メインペインの中身を置き換えない**ため path には載せない。`/s/<sid>/timeline` を開いたまま横で使う別軸の UI であり、「どのセッションを見ながら、どのフォームをどの初期値で開いているか」を 1 本の URL に収められる。

| キー | 値 | 意味 |
|---|---|---|
| `sb.panel` | `new` / `search` | 開いているパネル (2 つは排他) |
| `sb.<field>` | 任意の文字列 | 新規セッションフォームの初期値。キー名は起動入力 (DR-0018 §3.2) のフィールド名: `cwd` / `model` / `effort` / `continue` / `resume` / `fork_session` / `name` / `prompt` |
| `sb.search` | 検索語 | Session Search の検索語 |

### `sb.*` の規則

- **`sb.panel` 無しでは他を無視**: `sb.panel` が無い場合、他の `sb.*` は一切読まない (閉じたパネルの値だけ URL に残る状態を防ぐ)。未知の `sb.panel` 値も閉じている扱いとする
- **ホワイトリストの 8 項目のみ**: `sb.<field>` は上記 8 フィールド名のみを読む。それ以外の名前は見えない入力の混入を防ぐため破棄する
- **boolean オプション**: 値を持たないオプション (`sb.continue` / `sb.fork_session`) は `true` の場合のみ on、それ以外は off で開く
- **`sb.model` / `sb.effort` のフォールバック**: select の選択肢に無い値が来た場合は既定値で開く (新規なら `fable` とその model の既定 effort (DR-0018 §3.9)、`--continue` または `--resume` がある場合は「指定しない」)。その他の欄は値をそのまま入れ、妥当性は送信時のスキーマ検証で判定する
- **アプリ内導線の完全性**: Session Search の「resume」などアプリ内リンクは既知の値をすべて URL に載せる。リンクを共有しても元セッションが終了した後に開き直しても同じフォームを再現できる
- **path 遷移時の維持**: path を遷移しても `sb.*` は引き継がれる。検索結果から Timeline へ移動しても検索パネルは開いたまま維持される (DR-0021)。閉じる操作は明示的に行う
- **履歴への積上げ**: パネルの開閉自体は履歴遷移 (push) とし、ブラウザの「戻る」で閉じられる

### URL 例

```text
/s/<sid>/timeline/head?sb.panel=new&sb.cwd=<dir>&sb.resume=<sid>&sb.fork_session=true
  Timeline を見ながら、そのセッションを fork するフォームを開く

/r/<room>?sb.panel=search&sb.search=deploy
  ルームを見ながら "deploy" で過去セッションを検索する

/s/<sid>/files?path=src/a.ts&sb.panel=search
  ファイルを見ながら過去セッションを検索する (2 つの query は互いに独立)
```

## URL に載せないもの

判断基準は「リンクを貼って共有する意味があるか」である。見る人ごとに異なってよい状態は URL に載せない。

- **フォームに入力中の値**: `sb.*` はパネルを開いた時点の初期値であり、以後の打鍵はフォーム自身の状態とする (打鍵ごとに履歴を積まない)。例外として Session Search は検索を**実行した**タイミングで `sb.search` を replace で書き戻す (実行済み検索は共有する意味があるが、入力途中の文字列には無いため)
- **SESSIONS の並び順**: `state.peerSortKey` は localStorage に永続化する
- **レイアウト・表示設定**: ペイン幅、fold の開閉、サイドバーの表示 / 非表示 (開いているフォームは `sb.panel` が持つが、サイドバー自体の開閉は画面共有時などそのウィンドウ限りの都合であり URL に載せない)。サイドバーと本文が横に並ばない狭幅画面での「今どちらを表示しているか」も同様 (初期表示側は `path` が対象を名指しているかで決まるため、リンク共有時も同じ側から開く)
