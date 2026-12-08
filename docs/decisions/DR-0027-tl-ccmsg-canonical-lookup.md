# DR-0027: TL の ccmsg メッセージを daemon 一次情報で完全復元 (断片復元の廃止)

Status: Accepted (kawaz が方針を直接指定)。§1〜§4 (room ログからの全文の取得と room のメッセージの抽出) は [DR-0076](./DR-0076-remove-room-code.md) で削除した。現行は §6 (直送) のみ。§2.1 のうち、harness に切り詰められた event の行から r / mid / 本文を読み直す部分 (救済 parse) は [DR-0038](./DR-0038-json-is-parsed-by-schema.md) §6 が止めた: JSON として読めない行は ccmsg のメッセージにせず、その行はふつうの表示のまま見せる。§6.3 の say のバブルの出し方と既読は [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §7 が定める
Date: 2026-07-18
Sponsor: kawaz

## 1. 背景

TL 上の ccmsg メッセージ表示は現在 transcript 内の断片 (subscribe event の埋め込み JSON) から復元しており、harness truncation による切り詰めや room 欠落を救済 parse で凌いでいる (v0.42.1 / v0.53.1 の対症修正)。しかし **daemon が `rooms/*.jsonl` に一次情報を保持している**のだから、transcript からは `(r, mid)` の同定だけを行い、本文は daemon から完全版を引くべき (kawaz)。

さらに AI 自身の post / reply は tool result に `{ok, room, mid}` が返り transcript に記録されているにもかかわらず、TL 抽出が tool result を拾っていないため **AI の投稿内容が TL に一切表示されない**。これも同じ `(r, mid)` 参照方式で解決できる。

## 2. スコープ

### 2.1 受信側 (`u1` / 他エージェント発)

- transcript 抽出は `(r, mid, from, ts)` の**同定のみ**に軽量化する。本文が truncated でも `r` + `mid` が取れれば daemon の `read` (既存 op) で完全版を取得して表示する
- 取得は表示時の lazy 読み込み + キャッシュとする (同じメッセージを再取得しない)。`r` / `mid` が取れない断片は従来の救済 parse を最終フォールバックとして残す (注: 救済 parse は後に DR-0038 §6 で廃止)
- daemon 側の新規 op は不要 (既存 `read` で足りる)。webui が `user` role で `read` できることを確認する (不可なら最小限の拡張を行う)

### 2.2 送信側 (AI の post / reply)

- TL 抽出に tool result 経路を追加する: Bash tool result 内の ccmsg post / reply 応答 JSON (`{ok:true, room, mid}`) を検出し、`(r, mid)` で daemon `read` を引いて **AI 発の ccmsg メッセージとして TL にバブル表示**する (`from` は当該セッションの `aN`)
- tool result の実形 (ccmsg CLI の stdout が `tool_result` にどう載るか) は実 transcript で観測してから schema を確定する

### 2.3 やらないこと

- 保存側 (`rooms/*.jsonl`) の変更は行わない
- subscribe event の形式は変更しない (msg-last カラム順 v0.53.1 は同定情報の前方配置として引き続き有効)

## 3. Phase 分割

| Phase | スコープ |
|---|---|
| Phase 1 | webui: `(r, mid)` 同定 + lazy read + キャッシュ + フォールバック (受信側) |
| Phase 2 | webui: tool result 検出 → AI 発バブル (送信側) |

## 4. Addendum 2026-07-29: §2.2 の実現手段を daemon の軽量エコーに置換 (kawaz)

§2.2 の**目的** (AI 自身の post を TL にバブル表示する) は維持しつつ、**手段**を差し替えた。Bash tool result の応答 JSON パターンマッチ (`extractCcmsgToolResultRefs`) は削除した。daemon が自 post を本文なしの軽量エコー (`msg_via` + `echo:true`) として author の subscribe stream にも配信するようになった (DR-0003 §5 Addendum) ため、自 post は受信側と同じ `<task-notification>` 経路で transcript に載り、§2.1 の `(r, mid)` 同定 + lazy read にそのまま乗る。

**Why**: パターンマッチは CLI 応答 JSON の形に密結合であり、v0.80.0 の種別リネームで実際に壊れた (issue `2026-07-29-self-ccmsg-post-bubbles-missing`)。エコーは protocol 上の契約であるため、TL は「配信された msg を描く」という単一の規則だけを持てばよい。

## 5. 関連

- kawaz (方針)
- v0.42.1 (truncated room 欠落救済) / v0.53.1 (msg-last カラム順) — 本 DR で救済 parse はフォールバックに降格 (その後 DR-0038 §6 で廃止)

## 6. Addendum 2026-09-26: 単体 ccmsg (peer messaging socket 注入) の受信・送信・PushNotification

メッセージ配送は Claude Code の peer messaging socket へ直接書き込む経路へ移行した (単体 ccmsg (別リポ) に加え、v1 daemon 自身も同じ経路で注入する。daemon 側の封筒生成・宛先解決の正本は [DR-0034](./DR-0034-peer-socket-injection.md))。この経路では subscribe の `<task-notification><event>` は transcript に載らず、代わりに以下の形式が記録される。TL と daemon (`session-user-input` / `session-dump`) は room を介さずこれらを直接描画・抽出する。照合パターンは `packages/protocol/src/ccmsg-direct-transcript.ts` の 1 モジュールに集約し、webui と daemon の双方が参照する (形式変更時の修正箇所を 1 箇所に限定)。

### 6.1 受信 (封筒)

- `type:"user"` 行 (`isMeta:true`, `promptSource:"system"`, `origin.kind:"peer"`) の文字列 content に `<cross-session-message from="ccmsg" from-name=… from-mode="prompting" ccmsg-mid="<instance>/<n>" ccmsg-from="user|<sid>" [ccmsg-reply-to=…]>` 封筒が埋め込まれる。封筒本文の末尾 `Reply with: ccmsg reply …` 行を取り除いた部分を本文とする。閉じタグは次の封筒の手前で最後に現れるものを採用する (本文中に閉じタグ文字列が含まれるケースを許容)
- `ccmsg-mid` / `ccmsg-from` を持たない `<cross-session-message>` (Claude Code 本来の peer message) は対象外とする
- 受け手がターン実行中に受信した場合は、`type:"user"` 行ではなく `type:"attachment"` 行 (`attachment.type:"queued_command"`, `attachment.origin.kind:"peer"`) の `attachment.prompt` に封筒が載る。これも配送行として扱い、`ts` はその行の timestamp を使う。同行の `rendered` (system-reminder) にも封筒が重複出力されるが読まない
- 直前の `queue-operation` enqueue 行にも同じ封筒が載るが、配送行のみを数える
- `ccmsg-from="user"` はユーザ発 (TL では右寄せのユーザのバブル・境界行、daemon では「最後のユーザ入力」に算入)。`sid` はセッション発 (TL では fold 内の peer バブル)
- 本文全文が封筒内にあるため daemon `read` は不要。重複排除 (dedup) キーは `mid` (`direct-in|<mid>`) とする

### 6.2 送信 (Bash の `ccmsg post|reply|notify`)

- Bash `tool_use` の command 先頭 (またはシェル区切り後) の `ccmsg` またはパス付き `…/ccmsg` に続く `post <sid> <text>` / `reply <mid> <text> [--to <sid>]` / `notify <text> [--about <sid>]` を検出する。本文は `'…'` / `"…"` / `\` を展開し、`$(…)`・バッククォート・heredoc など解釈しない構文は引数文字列をそのまま本文にする。`--help` 呼び出しは送信対象外とする
- 対になる `tool_result` が `{}` または `{"delivered":…}` なら送信済み、終了コード 0 でそれ以外の JSON は送信していない呼び出し (一般の Bash の呼び出しとして表示し、送信として扱わない、[DR-0076](./DR-0076-remove-room-code.md) の統括の決定 8)、それ以外 (`is_error` 含む) は失敗として本文とともに理由を表示する。`tool_result` 未着は送信中として扱う
- TL では「このセッション →」の peer バブルとして fold 内に表示する。dedup キーは `tool_use` id (`direct-out|<id>`)。宛先は `post` の `sid`、`reply` の `--to` (未指定ならユーザ) とする
- `session-dump` では送信を `ccmsg-sent` (`meta.source:"direct"`, `op`, `status`, 失敗時 `error`)、受信を `ccmsg-received` (`meta.source:"direct"`, `mid`) として出力する

### 6.3 PushNotification

- `tool_use` `{name:"PushNotification", input:{message}}` を、`say` と同じ見た目の 🔔 バブルとして境界行に表示する (`say` の代替通知)。既読ボタンは持たない (既読管理対象外)。`say` バブルも transcript の `tool_use` から描画し、既読マークは daemon の未読集合で管理する ([DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §7)
- 未読の `say` の既読ボタンは、未読件数にかかわらず「既読」としてその 1 件のみを既読にする。一括既読は 🔔 フィルタ末尾の「全て既読」([DR-0050](./DR-0050-timeline-notification-badges.md) §4) で行い、フィルタ表示中の未読 `say` をすべて既読にする (kawaz 2026-11-11)。`say_read` は既読にする id 配列を受け (押下時に TL 表示中だった対象のみ。後から届いた `say` は未読のまま)、存在しない id が混ざれば 1 件も既読にしない
- 🔔 バブルはユーザへの呼びかけであり、エージェント間メッセージ (色面のみの吹き出し) と視覚的に差別化する: 角丸カードの左列に地色抜きの円形アイコンを配置し、琥珀色の面と 2px の琥珀色枠で囲む。未読と既読でカードの色は変えず、アイコン (未読 🔔 / 既読 🔕) と既読ボタンの有無で区別する。既読管理のない PushNotification は常に 🔔 とする
