# DR-0052: webui から秘密値をセッションへ安全に渡す (daemon メモリ預かり + `ccmsg secret take <ID>` パイプ)

- Status: Accepted (2026-11-12、kawaz 裁定)
- Date: 2026-11-12

## Context

手元の秘密値 (トークン、API キー等) をセッションのエージェントへ渡したい場面がある。ローカル端末なら環境変数やファイルで渡せるが、リモートの webui からは会話本文へ直接貼る (= transcript と API リクエストに残る) 以外に手軽な手段が無かった (kawaz 2026-11-12「秘密情報をエージェントに渡すツールが欲しい。ローカルなら簡単なんだがリモートだと一度晒す形の手段以外は面倒なので。手軽なのが欲しい。」)。

起票は issue `2026-11-12-secret-handoff-to-session`。

## Decision

```mermaid
sequenceDiagram
  participant U as "ユーザ (webui Status タブ)"
  participant D as "daemon (メモリ SecretValue / 5分TTL)"
  participant S as "対象セッション (main thread)"
  participant C as "CLI (ccmsg secret take <ID>)"
  U->>D: "op: secret_put { session_id, value } (user role)"
  D->>D: "UUIDv4 発行 / SecretValue でラップ (ディスク・ログ非出力)"
  D->>S: "sendNotice (ID と取り出しコマンドのみ通知)"
  D-->>U: "{ ok: true, ttl_ms, chars } (ID・値は返さない)"
  S->>C: "Bash: ccmsg secret take <ID> | <コマンド>"
  C->>D: "op: secret_take { id } (user role)"
  D-->>C: "reveal() で値返却"
  C-->>S: "stdout パイプへ値をそのまま出力 (会話・transcript に出ない)"
```

### 1. 目的

ユーザが webui に入力した秘密値を会話・記録へ一切残さず、エージェントがコマンドの標準入力として利用できるようにする。

増やしたくないもの:

- 秘密値が残る場所 (会話、transcript、API リクエスト、`daemon.log`、trace、ディスクファイル、webui の store・`localStorage`・URL・console、OS クリップボード。webui DOM に入るのはテキストモードで手打ちした文字のみ、§8)
- 値を会話へ返す経路 (typed tool の返り値にしない。取り出しは標準出力へ書く CLI 1 つのみ)
- 取り出し時の煩雑な作法 (セッション同定や ID 以外の合言葉)

### 2. 経路

webui の受け口 → op `secret_put` (user role) → daemon がメモリに預かり ID 発行 → daemon から対象セッションへ ID と取り出し方を通知 → エージェントが `ccmsg secret take <ID> | <コマンド>` を実行 → op `secret_take` → 値を標準出力へ書き出す。

### 3. 受け口 (webui の Status タブ)

セッションの Status タブに、1 行入力欄・送信ボタン・削除ボタンを最初から 1 行で並べる (展開ボタン形式にしない)。入力欄と送信ボタンは送信前の値、削除ボタンは daemon が預かっている値を扱い、両者は独立して干渉しない。

**入力欄の 2 モード** (入力欄の値の有無で自動切替):

- **貼り付けモード** (入力欄が空): placeholder は「貼り付けモード (通常入力もできます)」。空入力欄への貼り付けは `paste` イベントを `preventDefault` / `stopPropagation` で止めて DOM に入れず、コンポーネント state にのみ保持する。受領後の placeholder は「入力済み: N 文字」(Unicode code point 数)、複数行なら「入力済み: N 文字 (M 行)」とする。行数 M は末尾改行 1 つ (`/(\r\n|\n|\r)$/`) を除いた残りの改行数 + 1 で、M ≥ 2 を複数行とみなす (`a\n` は 1 行、`a\nb\n`・`\na`・`a\rb`・`a\n\n` は 2 行)。送信値は改行・空白を加工せず貼られたまま送るため PEM 等の複数行値も渡せる。保持中に再度貼ると上書きする
- **テキストモード** (1 文字でも手打ち): 打ち始めた時点で貼り付けモードの保持値を破棄し、入力文字を DOM に入れて `-webkit-text-security: disc` で伏せ字表示する (`type="password"` はパスワードマネージャの保存提案を招くため不使用)。入力欄右端の目ボタンで伏せ字をトグルできる。このモードの貼り付けは通常入力と同様に挿入する (`stopPropagation` のみ)。入力欄を空にすると貼り付けモードへ戻る (OTP 等の短い手入力向け)
- 貼り付け受領時 (空貼り付け含む) は入力欄を `blur()` し、タッチ端末でソフトキーボードが出たままになるのを防ぐ

**送信**: 送信前の値がある時のみ押下可能。送信ボタン・Enter・⌘Enter (Ctrl+Enter) で送信し、IME 変換確定の Enter (`isComposing`) では送らない。

- `delivered` または `unconfirmed` なら送信前の値を消して貼り付けモードへ戻す
- `not_delivered` または op 失敗なら再送できるよう送信前の値を残す
- 結果枠の表示は §7

**削除ボタン**: 1 セッションにつき 1 つ。daemon が値を預かっている間は「削除 (N秒)」(残り秒数を 1 秒ごとカウントダウン、§7) として有効になり、押下で op `secret_discard { session_id }` (user role) を送って daemon 側の値を消す。預かり無しなら無効の「削除」表示。送信前の値には触れない。

**Status タブの出入り**: Status タブが表示された時 (初期表示含む) および離れた時に、送信前の値・伏せ字状態・結果枠をクリアする。Status パネルは非表示でも mount が維持されるため、`SessionView` の `tab === "status"` かつセッション view 表示中かを契機とする。

### 4. 預かり (daemon)

- 値は daemon メモリのみに保持しディスクへ書かない (daemon 停止で消滅)
- 1 セッションに 1 スロットを持ち、預かるたびに UUIDv4 (`crypto.randomUUID()`) の ID を発行する
- `secret_put` 受信時点で同一セッションの旧値を即座に消去し (旧 ID は即時失効)、新値を TTL 300 秒で配置する。新値は通知完了前から取り出し可能とする
- 通知結果が `not_delivered` なら新値も破棄してスロットを空にする (旧値は戻さない)。`unconfirmed` / `delivered` なら保持する (§5)
- 有効期限は 5 分で、期限内は何回でも取り出せる。期限満了は値ごとの `unref` タイマーで消去する (ポーリングしない)
- 値の長さ上限は 65,536 (JS 文字列長)。空文字列は拒否する
- 預かり状態の照会は `secret_status { session_id }` (user role) で行い、`{ ok, held?: { ttl_ms, chars } }` を返す (ID・値は返さない)
- `secret_put` 応答にも、預かり成立時 (`not_delivered` 以外) の `ttl_ms` を含める

### 5. 通知

預かり時に daemon が対象セッションの main thread へ次の 2 行を通知する (1 行目は kawaz 指定):

```
ユーザからシークレットを受け取りました (5分有効) 。値は表示せずパイプで利用してください。
ccmsg secret take <ID> | <コマンド>
```

`<ID>` は発行 ID、`<コマンド>` はエージェントが置換するプレースホルダ文字列のまま送る。

- 配送経路は daemon 自身の通知経路 ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §9 の `sendNotice`、封筒 `from="ccmsg:daemon"`)。`ccmsg:daemon` 発のためエージェントが他セッション発と誤認せず返信しない。配送結果 (`delivered` / `unconfirmed` / `not_delivered`) を `secret_put` 応答で webui へ返す
- `not_delivered` (module 不在・セッション終了等) は ID を知る受け手がいないため新値も即破棄する
- `unconfirmed` (到達未確認) は届いている可能性があるため預かりを維持する

### 6. 取り出し (`ccmsg secret take <ID>`)

- `ccmsg secret take <ID>` は値を加工せずそのまま標準出力へ書き出し (改行の追加・削除なし) exit 0 で終了する
- 呼び出し元セッションの検証は行わない (ID の知識そのものをケイパビリティとする)
- 期限切れ・未知 ID・ID 未指定・daemon 停止時は標準出力へ何も書かず stderr に理由を出して exit 1 で終了する。daemon 停止時に自動起動や旧 daemon 置換 (DR-0002 §4) は行わない (停止時点で値は消失済みのため)
- CLI は `ccmsg agents` / `ccmsg stop` と同じく user role で `hello` し、op `secret_take` も user role 限定とする。session role 経路 (hooks module の `POST /op`、[DR-0046](./DR-0046-module-op-over-http.md)) は応答が tool 結果として会話へ入るため置かない

### 7. webui の結果表示

- **削除ボタンのカウントダウン**: Status タブ表示時に `secret_status` を 1 回照会し、送信時は `secret_put` 応答を使う。受信時刻と `ttl_ms` からブラウザ時計で 1 秒ごとに減算する (daemon との時計ずれを回避)。0 秒到達で無効の「削除」に戻しタイマーを停止する。照会失敗や削除時 `not_found` (他タブ削除・期限切れ等) はエラー枠を出さず無効の「削除」へ戻す
- `delivered` 時は結果枠を出さない (削除ボタンの「削除 (300秒)」変化で成功が分かる)
- `unconfirmed`・`not_delivered`・op 失敗時は受け口の下に `.status-op-result` (`data-tone` で左線色変更) を出し、文字数のみ表示して値は出さない:
  - `unconfirmed`: `data-tone="running"`、見出し「送信した (未確認)」、本文「N 文字を受けた。知らせが届いたかは確かめられなかった。最長 5 分で消える」
  - `not_delivered`: `data-tone="error"`、見出し「送れなかった」、本文「セッションに知らせが届かなかった (理由) ので、預からなかった」
  - op 失敗: `data-tone="error"`、見出し「送れなかった」、本文に理由
- 結果枠は次回送信または入力変更まで残す (時間消去しない)
- webui への応答には ID も値も載せず、預かり状態の全タブ push も行わない

### 8. 記録に残さないための仕組みとテスト

値を `daemon.log`・リクエスト記録・trace・エラー文・webui のログや console へ漏らさないことを構造とテストで保証する。

- **`SecretValue` ラッパー**: daemon は受信値を即座に `SecretValue` へ包み、store もこれのみ保持する。`String()`・テンプレート展開・`JSON.stringify`・`Bun.inspect`・`console.log` はすべて `[secret]` を返し、生文字列取得は `secret_take` 応答組立の `reveal()` 1 か所に限定する
- **スキーマエラー文の固定化**: valibot 既定のエラー文は入力値を引用するため、値フィールドのバリデーションエラー文を固定文にする (`secret_take` 応答を読む CLI 側も同様)
- **通知とログ**: 通知文と `daemon.log` には ID と文字数のみ出力し値は出さない
- **webui の値保持**: 貼り付けモード値はコンポーネント state のみに置き DOM・store・`localStorage`・URL に載せない。テキストモード値のみ入力欄 DOM に伏せ字で入る。いずれも送信成功/未確認・空化・タブ出入り・セッション切替・アンマウントで即消去する
- **`paste` イベントの遮断**: 受け口の `paste` は `stopPropagation` で外部リスナー (composer の貼り付け・添付取り込み等) への伝播を止め、貼り付けモードでは `preventDefault` で DOM 入力も防ぐ
- **フレーム記録無し**: daemon・webui ともに WebSocket フレーム生ダンプ経路を持たない
- **自動テスト**: 隔離 daemon で預け・取り出し・不正リクエストを通し、`daemon.log`・trace・state dir 全ファイルから秘密値文字列が 0 件であること、`SecretValue` 文字列化が `[secret]` になること、モック時計での TTL 消滅、webui 応答・push に ID/値が含まれないこと、貼り付けモード値が DOM・store・`localStorage`・console に残らず外部 `paste` リスナーへ漏れないことを検証する

### 9. ID が transcript に残ること

ID は通知文およびエージェントの Bash tool 入力 (`ccmsg secret take <ID> | ...`) として transcript と API リクエストに残るが、値自体は残らない。ID は 5 分で失効するため、保護は期限に置く。

### 10. DR-0039 §4 の例外

[DR-0039](./DR-0039-all-mods-and-typed-tools.md) §4 はエージェント向け口を typed tool に限定するが、`ccmsg secret take` は例外とする。tool 返り値にすると会話履歴へ値が入るため、標準出力パイプで次コマンドへ直結できる CLI 形態が不可欠である。

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| `pbcopy` で OS クリップボード経由渡し | 履歴ツールやユニバーサルクリップボードに残り、ホスト上の全プロセスから読めてしまう |
| ID を引数ではなく標準入力で渡す | `ps` からは隠れるが transcript と Bash tool 入力に結局残るため中途半端。保護は 5 分 TTL に置く (kawaz 2026-11-12「中途半端だから引数のままで良いや」) |
| typed tool の結果で値を返す | tool 結果が会話に入り transcript と API リクエストに残る |
| 1 回取り出しで即消去 (one-time) | 後段コマンドの打ち間違い時に再貼り付けが必要になる。ID を知るセッション限定の 5 分 TTL で十分安全 |
| 取り出し元セッションの identity 検証 | subagent・teammate・worktree 別プロセスからの利用を阻害する。ID ケイパビリティで足りる |
| 貼り付け即送信 (打鍵不可) | 誤貼り付け確認の猶予が無く、OTP 等の手入力もできなくなる |
| 1 セッション複数スロット一覧管理 | 1 スロットで足り、一覧表示が Status タブを圧迫する |
| 削除ボタンで送信前の値も消す | 1 ボタンに 2 対象を持たせると挙動が曖昧になる。送信前値は入力欄クリアで消せる |
| 預かり状態を全タブへ push 配信 | 残り秒数が必要なのは Status タブ表示中のみで、表示時 1 回の照会で足りる |

## Consequences

- protocol に user role 専用 op が 4 つ (`secret_put` / `secret_take` / `secret_discard` / `secret_status`) 増える (push 追加なし)
- CLI に `ccmsg secret take <ID>` が増える (DR-0039 §4 例外)
- 預かり値は daemon メモリのみのため、daemon 再起動 (plugin 更新含む) で消滅する
- テキストモードで手打ちした値のみ送信まで入力欄 DOM に伏せ字で存在する
- 退行防止のテスト観点:
  - 値の文字列が `daemon.log`・trace・state dir 全ファイルに出現しない
  - `SecretValue` の全文字列化経路が `[secret]` を返す
  - 不正な `secret_put` エラー文に値が含まれない
  - user role 以外の 4 op が `bad_request` になる
  - `not_delivered` 時に新値が消えてスロットが空になる (旧値非復元)
  - 新値送信時点で旧 ID が失効し、新 ID は通知結果前から取り出せる
  - 期限超過 ID の `take` が失敗する
  - webui 応答 (`secret_put` / `secret_status`) に ID・値が含まれない
  - 貼り付け/テキストモード切替と複数行カウント表示、送信キー (IME 確定 Enter 除外)、成功/失敗時の入力保持挙動、削除ボタンのカウントダウンと独立性、Status タブ出入りの照会とクリア、貼り付け値非漏洩と `paste` イベント遮断

## 関連

- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) §4 (CLI の 2 面、本 DR はその例外) / §9 (daemon からセッションへの知らせ)
- [DR-0040](./DR-0040-permit-request-tool.md) §12 — webui の操作から daemon がセッションへ知らせを入れる前例
- [DR-0020](./DR-0020-session-status-tab.md) — Status タブ
- [DR-0046](./DR-0046-module-op-over-http.md) — session role の `POST /op`
