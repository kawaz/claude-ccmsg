# 1on1 room のメッセージを transcript の通常のプロンプトへ移行する調査と試行

- Date: 2026-12-08
- 対象: ccmsg v0.487.0 (`packages/protocol`・`packages/daemon`・`packages/webui`)、実機の 1on1 room ログ (`<dataDir>/rooms/` の 396 ファイルのうち 1on1 の 218 件) と、それに対応する Claude Code の transcript (`~/.claude-*/projects/` 配下)
- 動機: room の機能は UI・コードとも削除する裁定が出ている (room ログのファイルは残す)。transcript 内の room のメッセージを「ユーザの発話」として解釈するコード (並び順・検索・Timeline の区切り) も削除するため、ユーザの案「過去の room メッセージは 1on1 があればほぼ十分。1on1 のログを対象に、過去の jsonl にユーザのプロンプトとエージェントの応答の message の行を挿入して終わりにする。その際、mtime は維持する」の実現性を確認する
- 方法:
  - room ログと transcript は読み取りのみとし、書き込みは一時ディレクトリ内のコピー (`cp -p`) に対してのみ実行した
  - 時期の異なる 1on1 で transcript の実物の行の構造 (キーと型、封筒のタグの骨格) を確認した。本文は記録していない
  - 全 1on1 の全メッセージと全 transcript の行の対応付けを機械的に集計した
  - 移行のスクリプト [2026-12-08-room-1on1-transcript-migration.py](./2026-12-08-room-1on1-transcript-migration.py) を試作し、2 件のコピーに適用した。変換後のコピーを webui の `transcript-model` と daemon の `session-search` / `session-user-input` に通して分類を確認した
  - 設定ディレクトリは「A / B / C」と記載する (`projects/` を持つものは 3 つ)

移行のスクリプトは 1 回のみ実行する移行用であり、ccmsg の製品のコードではない (パッケージ・テスト・リリースの対象外)。

## 判明した事実

### room ログの構成

- 1on1 の room ログは 218 件。各ログは `type: member` を 1 件 (sid 1 つ) 持つ
- 1on1 の `type: msg` は 7,407 件。うち `from: u1` (ユーザ) が 7,349 件、`from: a1` (エージェント) が 58 件。全 room の `type: msg` は 9,513 件
- 1on1 には `say` 21 件、`say_read` 11 件、`archive` 1 件も含まれる (移行の対象外)

### transcript の現存数

- 218 件すべてについて、member の sid の transcript が現存する (設定ディレクトリ A: 136 件、B: 82 件、C: 0 件)
- 3 件は project ディレクトリの 1 階層下にある。`projects/*/*.jsonl` の 1 階層の glob では見つからないため、走査は再帰で実行する必要がある
- 走査の対象には /clear・fork で sid が変化した後のファイルも含める (member の sid 以外のファイルにも配送されている)

### transcript 内の記録の形

時期によって 2 種類の封筒がある (各メッセージの送信時刻で集計)。

| 時期 | 封筒 | アイドル時の配送の行 | 作業中の配送の行 |
|---|---|---|---|
| 2026-07-14〜09-28 | Monitor の task-notification。content は `<task-notification>\n<task-id>…</task-id>\n<summary>…</summary>\n<event>{"type":"msg",…}\n…</event>…</task-notification>` | `type:"user"`、`promptSource:"system"`、`origin.kind:"task-notification"`、content は文字列 | `type:"attachment"`、`attachment.type:"queued_command"`、`origin` なし、`commandMode:"task-notification"`、`rendered`・`renderedInHumanTurn` に封筒の複製 |
| 2026-09-28〜10-09 | 直送の封筒。content は `Another Claude session sent a message:\n<cross-session-message from="ccmsg" from-name="user" from-mode="prompting" ccmsg-mid="rNmM" ccmsg-from="user">\n<本文>\n</cross-session-message>` に返信の案内が続く形 | `type:"user"`、`promptSource:"system"`、`origin.kind:"peer"`、`isMeta:true` | `type:"attachment"`、`attachment.type:"queued_command"`、`origin.kind:"peer"` |

- いずれの時期も、配送の行の前に `queue-operation` の `enqueue` (多くの場合 `remove` も) が同じ封筒を `content` に持つ
- 配送の行は自身の `uuid`・`parentUuid` を持つ。`queue-operation` は uuid を持たない
- 1 つの task-notification に、同じ room の `kind` / `title` / `member` の event と複数の `msg` の event が入ることがある
- 1on1 の返信は、封筒の `reply_via:"Reply in your normal assistant response"` (初期は `reply_hint:"tl"`) の指示により、**すでに通常の assistant の応答として transcript に記録されている**。エージェントの応答の行を新しく作成する必要はない
- a1 発の 58 件は、エージェントの Bash `ccmsg post` の呼び出しと、その tool_result `{ok,room,mid}` として記録されている

### event の書式の変化と本文の差異

member の transcript の task-notification の user 行で、event の本文と room ログの本文を比較した。

| 本文の状態 | 件数 |
|---|---|
| room ログと一致 | 4,239 |
| HTML 実体参照 (`&lt;` `&gt;` `&amp;`) により不一致 | 195 |
| `msg_via:"Use ccmsg read rN"` で本文を省略 | 490 |
| `truncated:true` で 160〜165 文字に切り詰め | 5 |

- 初期の event には `r` キーを持たないものがある。`(mid, ts)` を room ログと照合すると room を一意に特定できる
- 本文を JSON として読めない event 行 (escape 等) がある。先頭側の `type` / `r` / `mid` / `from` / `ts` は正規表現で読み取れる
- 置換には room ログの全文を使用するため、省略・切り詰め・実体参照は全文に復元される

### 対応付け

対応付けのキーは封筒の `(r, mid)` とする。本文の一致は使用しない (escape・省略があるため)。

| 区分 | u1 の件数 |
|---|---|
| 配送の行 (user / attachment) で対応付けできた | 7,324 |
| `queue-operation` のみで配送の行が無い | 3 |
| 対応付けに失敗 (どの transcript にも封筒が無い) | 22 |
| 計 | 7,349 |

- 対応付けに失敗した 22 件 (12 room): 7 件はセッションの最終行より後の送信、15 件は期間内だが封筒・本文 (完全一致の検索) ともに見当たらない。エージェントが受信していないメッセージと判断した
- 同じファイル内で同じ msg が 2 回以上配送された msg: 81 件 (subscribe の replay、Monitor の再起動)
- 他の room の msg と同じ行に入っている 1on1 の u1 の行: 9 行 (group room の replay と混在)。含まれる 1on1 の u1 はすべて別の行で配送済み
- 複数のファイルにある msg: 254 件。253 件は行の uuid が同一 (fork による複製)

### 削除後に残るコードの読み取り

- `classifyUserMessage` (`packages/protocol/src/user-message-kind.ts:147-206`) は `promptSource === "system"` の行を task-notification / peer-message に分類する。この属性を外し、文字列の content を持つ行は `classifyUserText` により `user-prompt` になる
- attachment の `queued_command` は `origin.kind:"human"` の場合のみ `queuedPersonPrompt` でユーザのプロンプトになる (`packages/protocol/src/ccmsg-direct-transcript.ts:246-249`、`packages/webui/src/client/transcript-model.ts` の attachment の分岐)
- `pairQueuedTurns` (`packages/webui/src/client/transcript-model.ts:2864`) は、`queue-operation` の enqueue の content と後続の配送の行の本文が一致する場合に enqueue を meta に降格させる。enqueue と配送の行の両方を同じ本文に置換すれば、重複して表示されない
- `session-user-input` (`packages/daemon/src/session-user-input.ts`) はユーザの入力を `origin.kind === "human"` で判定する
- `session-search` (`packages/daemon/src/session-search.ts:688-710`) は isMeta でない user 行の本文と、enqueue の task-notification の event を検索する。`queued_command` の attachment は読まない
- `mtime-cache` (`packages/daemon/src/mtime-cache.ts`) の鮮度の判定は `(mtimeMs, size, ino)`。置換で size と ino が変化するため、キャッシュは無効になる
- `session-search` の期間の絞り込みと並び順は mtime を使用する (`packages/daemon/src/session-search.ts:281-289`)。古いセッションを最近の範囲に入れないため、mtime の維持が必要
- `fork-origin` (`packages/daemon/src/fork-origin.ts:131,154`) は、同じ行を持つ 2 ファイルのどちらが祖先かを作成時刻 (birthtime) で判定する。rename による置換では作成時刻が置換の時刻になり、判定が逆転しうる
- ブックマーク (`packages/daemon/src/bookmarks.ts`) とコメントの `after_uuid` は uuid を参照する

## 方式の比較

### (a) 封筒の行の置換 (採用)

| 行 | 変更内容 |
|---|---|
| `type:"user"` | `message.content` を本文にする。`promptSource:"typed"`・`origin:{kind:"human"}` を設定する。`turnOrigin` がある場合は `"human"` にする。`isMeta`・`queueSkipAttachments`・`queueSkipSlashCommands` を削除する |
| `type:"attachment"` (`queued_command`) | `prompt` を本文にする。`origin:{kind:"human"}`・`commandMode:"prompt"` を設定する。`isMeta`・`rendered`・`renderedInHumanTurn` を削除する |
| `queue-operation` | `content` を同じ本文にする |

- `uuid`・`parentUuid`・`timestamp`・`promptId` は変更しない。行の追加・削除をしない
- 複数の u1 msg を持つ行は、本文を空行で連結した 1 つのプロンプトにする
- 同じファイルで既に配送された msg (replay・再配送) を持つ行は置換しない。`queue-operation` の行は対応する配送の行より前にあるため、配送の行のみで既出を記録すると、enqueue と配送の行の判定が一致する
- 他の room の event を含む行はスキップする
- 採用の理由:
  - 対応付けできたメッセージには必ず配送の行があり、置換すれば 1 メッセージが 1 つの吹き出しになる
  - uuid が不変のため、ブックマーク・コメントの参照が維持される
  - 対応付けは封筒の `(r, mid)` で決定でき、失敗は 22 件のみ

### (b) 通常の行の挿入 (採用しない)

- 封筒の行が残るため、room の解釈のコードを削除した後は task-notification の fold と新しい吹き出しが二重に表示される
- `queue-operation` の enqueue は挿入した本文と一致しないため、降格されない
- 新しい uuid の採番と、後続の行の `parentUuid` の付け替え (または分岐の発生) が必要になる
- 封筒の無い 22 件は、エージェントが受信していない発話を連鎖の途中に作成することになる

### ユーザの案との差異

- 挿入ではなく置換とする (理由は上記)
- エージェントの応答は既に通常の assistant の応答として記録されているため、挿入しない
- mtime に加えて作成時刻 (birthtime) の維持が必要 (fork-origin の判定のため)
- ユーザの行に加えて、`queue-operation` と `attachment` の行も置換する必要がある

`claude --resume` への影響は判断の基準外とした。assistant の行と uuid の連鎖は変更しないが、再開時にモデルから見える本文が封筒からプレーンテキストに変化する影響は未検証。

## 試行の結果

設定ディレクトリ A の transcript 2 件 (2 種類の封筒を含む 1 件と、7 月の 1 件) を `cp -p` でコピーし、スクリプトの `plan` と `apply` を適用した。

| 項目 | ファイル 1 | ファイル 2 |
|---|---|---|
| 行数 (前 → 後) | 995 → 995 | 3,947 → 3,947 |
| 変更した行 | 29 (enqueue 13、user/task-notification 9、remove 3、attachment 3、user/peer 1) | 214 (enqueue 102、user/task-notification 88、remove 12、attachment 12) |
| size (前 → 後) | 2,994,063 → 2,992,115 | 8,059,919 → 7,993,060 |
| 変換後の全行の parse | 成功 | 成功 |
| mtime・作成時刻 | コピー元と一致 | コピー元と一致 |

変更した行の例 (本文は伏せる):

- `user` / task-notification: 封筒 513 文字 (`<task-notification>…<event>…</event>…`) → `<本文 102 文字>`。`origin` は `{kind:"task-notification"}` → `{kind:"human"}`、`promptSource` は `"system"` → `"typed"`
- `user` / peer: 封筒 776 文字 (`Another Claude session sent a message:\n<cross-session-message …>`) → `<本文 13 文字>`。`isMeta` を削除
- `attachment`: `commandMode` は `"task-notification"` → `"prompt"`、`origin` を追加
- 全変更行で `uuid`・`parentUuid`・`timestamp`・`promptId` は不変

webui の `parseTranscriptLines`・`classifyBoundaryLine` による分類:

| 変更した行 | 変換前 | 変換後 |
|---|---|---|
| user / attachment (ファイル 1: 13 行) | `task-notification` または `peer-message` の `ccmsg` 境界 | `user-prompt` 境界 13 |
| user / attachment (ファイル 2: 100 行) | `task-notification` の `ccmsg` 境界 | `user-prompt` 境界 99、`peer-message` 1 (本文が `<teammate-message` で始まるもの) |
| queue-operation | meta または task-notification | meta (降格)。ただし配送の行が無い enqueue 2 行は `user-prompt` |

- 変換後に発話として描画される行で、同じ本文が 2 回以上のものは 0 件
- daemon の `strictMatch`: 変換後のユーザの行は user として検索できる (isMeta の直送の行は変換前は対象外)。attachment で配送されたメッセージは、変換前は enqueue の event 経由でヒットしていたが、変換後はヒットしない
- daemon の `classifyUserInputRow`: 変換後のユーザの行は true

mtime と作成時刻:

- `os.replace` の後に mtime のみ再設定すると、作成時刻が mtime と同じ値に変化した (実測)
- macOS (APFS) では、作成時刻より前の mtime を設定すると作成時刻もその値まで戻る。mtime に元の作成時刻を設定してから元の mtime を設定する 2 段階の `utime` で、mtime と作成時刻の両方を元の値に戻せることを確認した
- ctime は維持できない
- `restore` でバックアップから戻すと、内容・mtime・作成時刻がコピー元と一致した
- JSON の再直列化 (`ensure_ascii=False`、区切りは `,` と `:`) は、別の transcript 1 件の全 4,342 行で元のバイト列と完全に一致した (変更しない行は元のバイト列をそのまま書き込むため、この一致は変更した行の書式の整合の確認)

## レビューで判明した事実と修正

別系統のレビューで次の指摘を受け、スクリプトを修正した。

- **引用の中の event の誤認**: 旧版は文字列中のどこかにある `<event>` / 直送の封筒を配送とみなしていた。実例として、`promptSource`・`origin` を持たない `type:"user"` の行 (本文が teammate-message の開始タグで始まり、内部に room の event が引用されている) 1 行が置換の対象に入っていた。修正版は、封筒が該当のフィールドの先頭から始まる正規の形 (`envelope_of`) の行のみを対象にし、task-notification の `<event>` ブロックは最初の `<event>` から 1 行ずつ JSON として読む (`tn_events`)。全件の plan では除外は上記の 1 行のみで、配送の行が正規の形で属性を持たない書式 (初期の書式の例外) は存在しなかった
- **`(mid, ts)` の衝突**: room の id を持たない初期の event を `(mid, ts)` で照合する際、複数の room に一致する場合は対応付けの失敗として扱う (`load_1on1_rooms`、`refs_of`)。実データでは衝突は 0 件
- **対象のファイルの種別**: plan と apply の両方で、設定ディレクトリの `projects/` 配下の通常ファイルであること、パス (親を含む) に symlink が無いこと、ハードリンク数が 1 であること、`subagents` 配下でないことを検査する (`check_target`)
- **enqueue の重複**: 封筒の切り替えの期間 (2026-09 下旬) には、同じメッセージが task-notification と直送の封筒の 2 つの enqueue に記録され、配送の行は 1 つのみの場合がある。旧版は両方の enqueue を置換していたため、対応する配送の行の無い enqueue 116 行がユーザの吹き出しとして重複して表示される状態だった (webui の分類で確認)。修正版は、enqueue を後続の置換する配送の行と 1 対 1 で対応させ、対応する配送の行が無い場合は、そのメッセージがファイル内で一度も配送されていない場合 (queue のみの記録) に限り置換する (`plan_file`)
- **slash command の形の本文**: 本文が `<command-name>` と空でない `<command-args>` を持つ 1 件は、webui が配送の行を slash command として読むため enqueue と対応しない。enqueue は封筒のまま残す
- 着手済みであった次の強化もスクリプトに含めた: 置換の前に fsync した復旧用の記録 (`journal.jsonl`)、置換の直前の全体の SHA の再照合と、置換前の inode への追記の検出と自動の差し戻し (`apply_one`、`revert_after_append`)、拡張属性の複製と照合 (`read_xattrs`、`write_xattrs`)、atime の照合 (`set_times`)、記録とバックアップの一覧の両方から対象を検出する `restore`。これらは `$TMPDIR` 配下のコピーで適用・2 回目の適用 (`already_applied`)・symlink / ハードリンク / `subagents` の拒否・`restore` を確認した。中断の注入と追記の注入の試験は、ユーザの指示 (復旧はアーカイブで担保する) により実施していない

## 全件の dry-run の集計

修正版の `plan` を全設定ディレクトリに対して実行した (実物は読み取りのみ)。

| 項目 | 修正前 | 修正後 |
|---|---|---|
| 書き換えの対象のファイル | 221 | 221 (A: 137、B: 84、C: 0)、合計 988MB |
| 書き換える行 | 17,022 | 16,929 |
| うち user | 6,648 | 6,647 |
| うち attachment | 1,524 | 1,524 |
| うち queue-operation | 8,850 | 8,758 |
| 封筒の形: task-notification の event | 14,494 | 14,400 |
| 封筒の形: cross-session-message | 2,528 | 2,529 |
| 複数の u1 msg を連結する行 | 5 | 8 (うち queue-operation 3) |
| 正規の形でないため除外した行 | なし | 1 (引用の誤認) |
| 再配送のため封筒のまま残す行 (queue-operation) | 60 | 151 |
| slash command の形の本文のため封筒のまま残す enqueue | なし | 1 |
| 他の room の msg を含むためスキップする行 | 9 | 9 |
| 本文がユーザのプロンプト以外に分類される先頭で始まる行 | 1 | 1 |
| 対応付けに失敗した u1 | 22 (12 room) | 22 (12 room) |
| 実行中として除外するファイル | 0 | 0 |

行の単位の差分 (修正前の計画との比較、実物で確認):

- 除外 119 行: 二重の enqueue のうち対応する配送の行が他の enqueue と対応済みのもの 116 行、対応する配送の行の msg の組が異なる enqueue 2 行 (slash command の形の 1 行を含む)、引用の誤認の user 行 1 行
- 追加 26 行: queue-operation の `remove` 26 行 (置換する msg の組と同じ組を持つもの。meta として表示され、表示に影響しない)

変換後の行の webui の分類 (実物の各ファイルの変更行を変換後の行に差し替えた全体を `parseTranscriptLines`・`classifyBoundaryLine`・`isUserTextTurn` に通した):

| 置き場 | 分類 | 行数 |
|---|---|---|
| user | `user-prompt` (境界 `user-prompt`) | 6,645 |
| user | `slash-command-prompt` (境界 `user-prompt`、ユーザの発話として表示) | 1 |
| user | `peer-message` (既知の 1 件。本文が `<teammate-message` で始まる) | 1 |
| attachment | `user-prompt` (境界 `user-prompt`) | 1,524 |
| queue-operation | meta (配送の行と対応して降格、または `remove`) | 8,754 |
| queue-operation | `user-prompt` (queue のみの記録で、唯一の表示) | 4 |

- 変換した本文が同じファイルでユーザの発話として 2 回以上表示されるものは 15 件あり、すべて異なるメッセージ (別の mid) が同じ本文を持つもの (短い返事の繰り返し、または同じ本文をターミナルでも入力したもの) だった。同じメッセージの重複は 0 件
- 変換しない行のうち、現行のコードで `ccmsg` の境界に分類されるものは 238 行 (封筒のまま残す再配送の行等)。room の解釈のコードの削除後は一般の行として fold に表示される (架空の行によるテストで確認、実データでは未確認)

## 適用の手順と安全策

ユーザの指示により、復旧はスクリプト内の仕組みではなく、対象のファイル全体のアーカイブから戻すことで担保する。

1. 修正版で全件の `plan` を再実行し、件数の差分が上記の修正のみで説明できることを確認する
2. 変換後の行の webui の分類を集計し、想定外の分類が無いことを確認する
3. 対象の全ファイルを、絶対パスのまま時刻を保持して zstd 圧縮のアーカイブに格納する (`tar --zstd -c -P -p -f <アーカイブ> -T <対象の一覧>`)。`tar -t` の件数と対象のファイル数の一致、無作為の 5 件の展開と SHA の一致を確認する。tar は作成時刻を保持しないため、各ファイルの元の SHA・size・mtime・atime・作成時刻・行数の一覧 (manifest) を同じディレクトリに保存する
4. `apply` を実行する。1 ファイルごとに、plan との照合 (SHA・size・mtime・inode) → 実行中のセッションの除外 (`~/.claude-*/sessions/*.json` の pid の生存、60 分以内の更新) → バックアップ → 復旧用の記録 → 一時ファイルの作成と検証 (行数・計画外の行の不変・全行の parse・拡張属性) → 置換の直前の全体の SHA の再照合 → rename → 置換前の inode への追記の検出 → 置換後の再検証 → mtime・atime・作成時刻の再設定と照合、の順に実行する
5. 適用後に、全対象のファイルについて行数の不変・全行の parse・mtime と作成時刻の manifest との一致を確認する。失敗したファイルのみ元に戻す
6. daemon の再起動と webui のタブの再読込 (byte offset による transcript のキャッシュを破棄するため)

残る競合の区間 (完全な排他は実現できない):

- 置換の直前の SHA の再照合から rename までの間に、置換前の inode を開いたまま書き込むプロセスが、rename の直後の追記の検出より後に書き込んだ場合、その追記は失われる
- rename の後に、パスを開き直して追記するプロセスの追記は置換後のファイルに入る。この場合は置換後の再検証で失敗し、手動の確認が必要になる
- 実行中のセッションの除外で、これらの区間に書き込むプロセスが存在しない前提を置く

現行のコードは room の msg の重複を `(room, mid)` で排除しているが、置換後のユーザの行はその対象外になる。そのため、封筒のまま残す行と置換後の行が現行のコードでは二重に表示される。room の解釈のコードを削除したリリースの後に適用する。

実行例:

```sh
python3 -I docs/findings/2026-12-08-room-1on1-transcript-migration.py plan --out <作業ディレクトリ>/plan
python3 -I docs/findings/2026-12-08-room-1on1-transcript-migration.py apply --plan <作業ディレクトリ>/plan/plan.json --backup <バックアップのディレクトリ> --yes
python3 -I docs/findings/2026-12-08-room-1on1-transcript-migration.py restore --backup <バックアップのディレクトリ> --yes
```

`plan` の出力 (`plan.json`・`dry-run.tsv`・`unmatched.tsv`・`skipped.tsv`・`excluded.tsv`・`rejected.tsv`) は transcript のフルパスを含むため、リポジトリ外の作業ディレクトリに置く。

## 決定事項

ユーザの指示「現物を見て適切にやってくれたらよい」を受け、統括が次のとおり決定した (2026-12-08)。

1. 対応付けに失敗した 22 件は変換せず、room ログのみに残す
2. 再配送の行と、他の room の msg と混在する 9 行は封筒のまま残す
3. 変換後の属性は `promptSource:"typed"`・`origin:{kind:"human"}` とする
4. 複数の u1 msg を持つ行は、空行で連結した 1 つのプロンプトにする
5. 本文が `<teammate-message` の開始タグで始まる 1 件は、そのまま受け入れる (peer-message に分類される)
6. attachment で配送されたプロンプトが検索できない件は、session-search の既存の欠落 (`queued_command` の human の attachment を読まない) として別途起票する
7. 適用は、room の解釈のコードを削除したリリースの直後に統括が実行する

## 適用の結果

2026-12-08 に実データへ適用した。

- 適用: 221 ファイルすべて (`applied` 221、スキップ 0、エラー 0)
- 適用後の検証: 全 221 ファイルで、行数が適用前と一致、全行が JSON として parse できる、mtime と作成時刻が適用前の一覧と一致
- バックアップ: 適用前の全ファイルを zstd で圧縮したアーカイブ (178MB) と、適用前の SHA・size・時刻・行数の一覧 (manifest) を ccmsg のデータディレクトリの `backups/` に保存した。スクリプトが作成するファイルごとの非圧縮の複製は、検証の後に削除した
- 適用後は、daemon の再起動と Web UI の再読み込みが必要 (キャッシュの破棄)
- room の解釈のコードを削除するまでの間、再配送された封筒の行が、置換したユーザの行と二重に表示される

## 未検証の点

- `claude --resume` で変換後の transcript を読み込んだ場合の挙動 (判断の基準外)
- 作成時刻の 2 段階の `utime` による復元は macOS (APFS) でのみ確認した。他の OS・ファイルシステムでは確認していない
- 実データの transcript で、封筒のまま残す行が一般の行として fold に表示されること。room の解釈のコードの削除 ([DR-0076](../decisions/DR-0076-remove-room-code.md)) の後のコードでは、task-notification の行は task-notification の fold、`rNmM` の mid を持つ封筒は直送の封筒として読まれず peer-message の fold になることを、架空の行によるテストで確認した
- 中断の注入・追記の注入の試験 (ユーザの指示により実施していない)
- 対応付けに失敗した 22 件のうち期間内の 15 件が配送されなかった原因
