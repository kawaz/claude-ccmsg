# DR-0040: auto mode の classifier に止められたエージェントが人に許可を求める tool `permit`

- Status: Accepted (2026-10-25) — ✅ 実装済み (tool `permit`、op `permit_request` / `permit_read` / `permit_attachment_read`、TL の許可依頼バブル、Sessions 一覧の 🔐、tool の description の使い方、各コマンド (複数行も) の「! で実行」と、その実行中・実行済みの表示 (§11、`ev:"bash_command_ended"`)、プロジェクトの `.claude/settings.local.json` の `permissions.allow` を項目ごとに足し引きする `project_permissions` (§12、op `permit_settings_read` / `permit_permission_apply`)、表示の正本を transcript の `permit` の行にし daemon は人の状態だけを `permit-state.json` に持つ形 (§4、kawaz 2026-11-08)、項目ごとの状態 (nothing / run / dismiss) と行の ✔️✖️ (op `permit_dismiss`)、✅ の項目だけを写す「まとめて許可」(op `permit_grant`)、項目が全部済んだ依頼の自動の既読、daemon が直して固める settings の rule の組 (§4 / §7 / §8 / §12、kawaz 2026-11-21))。§6 の音声を鳴らす場所 (module が push した `permit` の呼び出しの行) は [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §6 が定める
- Date: 2026-10-25

## Context

Claude Code の auto mode classifier に止められた操作を再実行させるには、そのセッション会話内にユーザの許可発話が必要である (classifier は当該会話の文脈のみを見るため、別セッション伝言や subagent への許可は効かない)。従来はエージェントが定型文を手書きし、ユーザが許可文を入力欄に打ち返していたが、以下の 3 つの弱みがあった。

- 書式が毎回ぶれ、ユーザが許可対象を本文から読み取り直す負担が大きい
- コマンド全文や参照ファイルの中身など具体情報を入れ忘れ、許可しても classifier に再度止められる
- コマンドが読むファイル (script・policy JSON・patch) の中身を本文に貼るとエージェントの context を浪費する

kawaz 2026-10-25 裁定: 構造化した許可依頼を webui に専用バブルで表示し、「まとめて許可」ボタンで許可文をクリップボードへコピーできるようにする。未着手の依頼は `say` の 🔔 と同じ仕組みで Sessions 一覧に 🔐 を出す。添付ファイルの中身は依頼時に読まず、ユーザが開いた時に読み取る。

## Decision

### 1. 入力 (tool `permit`)

hooks module が `session.start` で 5 つ目の tool として登録する ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §3 準拠)。description に使い方 (§10) を持ち、field 説明は `voice` (§6) のみ。model に見せる input schema は型のみとする。

```
blocked:             string                                      # 止められた行動 (markdown、1〜2 文)
attachments:         string[]                                    # コマンドが読むファイル (絶対パス)
intents:             string[]                                    # コマンド以外の許可依頼 (markdown、各 1 文 40 文字まで。Edit 等)
commands:            { command: string, description?: string }[] # Bash に渡す内容そのまま (複数行可) と短い説明 (40 文字まで)
project_permissions: { add?: string, remove?: string }[]         # プロジェクトの permissions.allow に足す / 消す rule (完全一致推奨、§12)
voice:               string                                      # 読み上げる 1 文 (日本語、§6)
```

- **必須と組み合わせ**: `blocked`、`voice`、各コマンドの `command` が必須。`intents`・`commands`・`project_permissions` のうち少なくとも 1 つに 1 要素以上必要 (handler 入口の valibot スキーマで検証)。空白のみの文字列は不可
- **項目テキスト上限 (40 grapheme)**: `intents` の各要素と `commands[].description` は見た目 40 文字 (`PERMIT_ITEM_TEXT_MAX_LENGTH`) までとする (kawaz 2026-11-26: 散文を書く場所ではない)。超過時は切り詰めずに欄・位置・文字数・上限を返して書き直させる (`intents.1: 41 characters, over the limit of 40; write it shorter`)。`command`・`attachments`・`project_permissions`・`blocked`・`voice` には掛けず、transcript 表示 (§4) にも掛けない
- **`attachments`**: `/` 始まりの絶対パス、重複禁止、最大 16 件
- **schema 導出とエラー文**: `toolInputSchemaOf` が配列・object を含め型と enum のみを自動導出する。スキーマ違反時は「`permit` の入力が形に合わないので何もしていない: `<理由>`」を返す (DR-0039 §3)

### 2. 経路

```mermaid
sequenceDiagram
  participant A as Agent (main)
  participant Mod as hooks module
  participant D as daemon
  participant UI as webui (Timeline / Sessions)

  A->>Mod: tool.call permit (input)
  Note over Mod: valibot 検証 (subagent は §9 で拒否)
  Mod->>D: permit_request (中継プロセス経由、上限 9s)
  D-->>Mod: ok: true (ログ記録のみ)
  Mod-->>A: result = 許可依頼を出した (PERMIT_REQUESTED_TEXT)
  Note over Mod,D: transcript に呼び出し行と結果行が記録され push される
  Mod->>D: transcript_push (tool_use 行)
  Note over D: voice を読み上げ (§6) / project_permissions の rule 組を固定 (§12)
  D-->>UI: ev:permit_state (unread / granted / marks / rules)
  Note over UI: TL に許可依頼バブル表示・Sessions に 🔐 表示
  alt ! で実行 (§11)
    UI->>D: user_prompt (mode: bash)
  else project_permissions 適用 / 削除 (§12)
    UI->>D: permit_permission_apply -> .claude/settings.local.json 更新
  else まとめて許可 (§7 / §8)
    UI->>D: permit_grant (クリップボードコピー + FAB 展開)
  end
```

- handler は入力を `PermitToolInputSchema` で検証し、中継プロセスの接続 ([DR-0071](./DR-0071-module-pipe-connection.md)) で op `permit_request` (`session` role 限定) を送る (CLI プロセスは起こさない)。daemon は `PermitInputSchema` で検証して `daemon.log` に 1 行記録し即座に `{ ok: true }` を返す (依頼中身は保持せず発声もしない)
- handler の応答待ち上限は 9 秒 (hook 10 秒予算内、DR-0071 Q12)。daemon 不在時は起動せず未送信を返す。daemon 受理時のみ結果を `PERMIT_REQUESTED_TEXT` (「許可依頼を出した」) とし、この結果行が「有効な依頼」の印になる (§4)。それ以外の結果は次の文面で返し依頼の印にしない

| 中継プロセスの結果 | model に返す文 |
|---|---|
| daemon 不在 (`no_daemon`、socket なし) | ccmsg の daemon が居ないので、許可依頼を出していない。daemon を起こす (`ccmsg daemon start`) |
| 接続確立中 (`no_daemon`、socket あり) | ccmsg の daemon にまだ繋がっていないので、許可依頼を出していない。少し待ってから呼び直す (daemon の起動・再起動の直後は数秒かかる。続くなら daemon を起こす: `ccmsg daemon start`) |
| 旧版 daemon (`outdated`) | ccmsg の daemon がこの plugin より古いので、許可依頼を出していない。daemon を更新する (`ccmsg daemon restart`) |
| 無応答 (`unanswered`) | ccmsg の daemon から返事が無く、許可依頼が出たか確かめられなかった: `<理由>` |
| 拒否 (`ok: false`) | 許可依頼を出せなかった: `<断りの msg>` |
| 不正応答 | ccmsg が許可依頼の結果を返さず、許可依頼が出たか確かめられなかった |

- handler は `next` を呼ばないため `permit` 自体は permission / classifier を通らない (DR-0039 §3)。表示と音声のみを行い権限は一切変更しない

### 3. 添付の読み取り

- 依頼時点では読み取らずパスのみ保持する。ユーザがバブルの折り畳みを開いた時に webui が op `permit_attachment_read` (`{ sid, tool_use_id, path }`、`user` role 限定) で取得し差し込む (読めた後は再展開時に再取得しない。失敗時のみ再取得)
- **認可境界**: 該当セッションの有効な `permit` 呼び出し (§4) が名指したパスのみ許可する (未走査ならその場で transcript を全走査して検証)。[DR-0024](./DR-0024-out-of-project-files.md) §3.2 と同じくセッション自身が名指したパスに限定し、`user` role へ任意パス読み出しを広げない
- **読み取り制限**: symlink は辿り、通常ファイルのみ先頭 64 KiB (`PERMIT_ATTACHMENT_MAX_BYTES`) を UTF-8 テキストとして返す (超過時は全体バイト数と切り詰め印を添え、末端の不完全マルチバイト文字は捨てる)。NUL や不正 UTF-8 は `not_text` とする
- 失敗理由コード: `missing` / `not_a_file` / `denied` / `not_text` / `failed` (webui は `PERMIT_ATTACHMENT_UNREADABLE_TEXT` で表示)

### 4. 依頼の正本と人の状態

kawaz 2026-11-08 裁定: 依頼の中身を daemon に貯めない。`say` ([DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §7) と同じく、**表示の正本は transcript の `permit` の `tool_use` 行**とし、daemon はユーザ側の状態のみを保持する。

#### 有効な依頼の定義と発見経路

- **有効な依頼**: main transcript (sidechain 除外) の assistant 行の `tool_use` `mcp__ccmsg-v1__permit` のうち、対になる `tool_result` が非エラーかつ `PERMIT_REQUESTED_TEXT` のもの (照合は protocol 純関数 `ccmsgPermitCall` / `permitRequested` を daemon・webui で共有)。識別キーは `tool_use_id`。入力は緩く読み (版差吸収)、`voice` は読まない
- **発見経路 (`say` と共通、DR-0045 §7 / [DR-0050](./DR-0050-timeline-notification-badges.md) §5)**: live セッションは relay fold、非 live セッションは TL 展開時の一回読み、`notification_list` 初回問い合わせ時は main + agent の全走査で検出し、メモリに保持する (ファイルには書かない)

#### daemon が永続化する人の状態 (`<state dir>/permit-state.json`)

| フィールド | 内容 |
|---|---|
| `since` | これ以前の依頼は着手済みとみなす基準時刻 (ファイル不在・破損時は現在時刻で初期化し古い依頼の 🔐 溢れを防ぐ) |
| `read` | 既読にした依頼の `tool_use_id` (sid ごと)。op `permit_read { ids }` (`user` role) で追加 (未知 id が 1 つでもあれば全体拒否、冪等、取り消し不可) |
| `granted` | 「まとめて許可」で文をコピーした依頼の `tool_use_id` (`read` にも入る)。op `permit_grant` (§8) で追加 (取り消し不可) |
| `applied` | 適用・削除済みの `project_permissions` 項目 (`{ sid, tool_use_id, index, applied_at }`、§12)。旧形式要素は他データを壊さず読み捨てる |
| `dismissed` | ❌ にした項目 (`{ sid, tool_use_id, kind: "commands" \| "project_permissions" \| "intents", index, at }`)。op `permit_dismiss { sid, tool_use_id, kind, index, dismissed }` (`user` role) で on/off (kawaz 2026-11-21: セッションへは伝えない)。`project_permissions` で `dismissed: false` は `dismiss` も `applied` も外して `nothing` に戻す (ファイル無変更、§12) |
| `granted_items` | 「まとめて許可」でコピーした項目 (`{ sid, tool_use_id, kind: "intents" \| "commands", index, at }`、§8)。その項目の `run` になる |
| `rules` | `project_permissions` 項目ごとに daemon が正規化・固定した rule 組 (`{ sid, tool_use_id, index, rules }`、§12) |

- **項目状態モデルと自動既読 (kawaz 2026-11-21)**:
  - 各項目 (`kind` + `index` で安定識別) は `nothing` / `run` / `dismiss` の 3 状態を持つ。`intents` / `commands` は `run` が `dismiss` に勝ち、`project_permissions` は最後の操作が勝つ (§12)
  - コマンドの `run` は、依頼結果行より後の同一セッション main の `<bash-input>` 行の一致 (`isBashCommandOf`、§11) からも transcript 再読込ごとに導出する (daemon 再起動後も実行済み状態を忘れない)
  - **全項目が `nothing` でなくなったら自動的に未読から外す** (派生判定であり `read` には書かないため、印を外して `nothing` に戻すと未読に戻る。「既読」「まとめて許可」で `read` に入った依頼は戻らない)
- **未読の定義**: daemon が検出した依頼のうち、`read` に無く、`since` 以後で、全項目完了ではないもの
- **永続化・クリーンアップ**: 変更のたびに一時ファイル書き込み + `rename` (`0600`) で直列保存し、書き終わってから応答する (終了時も書き込み完了を待つ)。daemon 起動時に非 live セッション (`claude agents --json` 不在、ただし一覧空ならスキップ) のエントリを掃除し、旧 `permit-requests.json` があれば削除する (DR-0036 §3 の例外、理由は `say-read.json` と同じ)

### 5. 配送と一覧

- `user` role 購読者へ `ev:"permit_state"` (`{ unread: [{ session_id, tool_use_id, ts }], granted, marks: [{ tool_use_id, kind, index, mark: "run" | "dismiss", at }], rules }`) を subscribe 時 (空でも送る) および状態変化時に全件配信する (`session` role には送らない。daemon 終了途中にも送らない)
- 依頼の中身自体は配信せず、webui は窓内を transcript 行から描画する (§7)
- op `notification_list { sid }` (`user` role、DR-0050 §5) は該当セッションの全 `say` と全依頼 (既読含む) を時刻順で返す (依頼要素は `{ tool_use_id, ts, cwd, permit, agent_id? }`)

### 6. 音声

daemon は module が push した行 ([DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §2) に `permit` の `tool_use` を検出した時点で、`say` と同じ発声関数 (DR-0045 §6) で `voice` を読み上げる。

- 起点は呼び出し行の push (キャッチアップ済み行では鳴らさず、`tool_use_id` ごとに 1 回のみ、`permit_request` op を待たない)。発声コマンドにはその行の `uuid` 位置を開く TL URL を渡す ([say-command](../design/say-command.md))
- 対象は main の呼び出しのうち `PermitToolInputSchema` に適合するもののみ (subagent 呼び出し・不正入力・push 行なしの直 `permit_request` は鳴らさない)
- `voice` は必須・日本語 1 文 (schema に `description: "日本語"`、kawaz 2026-11-06 / 2026-11-08)。バブルには表示せず、`blocked` やコマンド本文も読み上げない。発声失敗は `daemon.log` に 1 行記すのみ

### 7. webui のバブル

Timeline の `permit` 呼び出し行位置に境界バブルとして表示する (結果行が依頼の印になった時点で出現。窓外は 🔐 フィルタ時のみ `notification_list` から合流、DR-0050 §5)。外枠は `.tl-bubble` 系部品を共用し、送り手行を幅いっぱいの帯とする。既読は墨 (`--gray-11` 帯・2px 枠・🔓)、未読は `--danger` (赤帯・2px 枠・🔐、帯文字 `--bg`、kawaz 2026-11-21) で一目で判別でき、既読化してもバブル自体は消えない。

```
🔐 許可依頼                       ← 帯 (既読は 🔓)

止められた行動
{blocked を markdown で}

添付                              (無ければ節ごと非表示)
▸ `{path}`                        ← 既定閉 <details>。展開時に §3 で取得
    {先頭の 64 KiB だけ (全体 N バイト) / 読めなかった理由}
    {拡張子推定言語のコードブロック}

許可してほしいこと
{intents の各要素を markdown で}           ← intent ごと (幅いっぱい)
✔️✖️                                       ← 操作行
以下コマンドの実行（{description}）        ← command ごと (複数行可)
{command を sh コードブロックで}
[! で実行] / [実行中…] / [実行済み] ✔️✖️   ← 操作行 (§11)

`.claude/settings.local.json` の修正許可   (無ければ節ごと非表示、§12)
▸ `{settings.local.json のパス}`  ← 既定閉 <details>。展開時に取得 (不在なら「(無し)」)
+ {daemon が書く rule}            ← add 項目 (diff 色、symlink 組は 2 行)
[適用] [削除] ✔️✖️                ← 印は項目状態 (✅ run / ❌ dismiss)
- {外してほしい rule}              ← remove 項目
[削除] [やらない] ✔️✖️

                 [既読] [✅ まとめて許可]  ← 本文最終行の右端

{時刻}                            ← 足元の行 (時刻のみ)
```

- **リスト構造**: 添付・許可してほしいこと・settings 修正許可の各項目は `ul > li` (`data-permit-kind` / `data-permit-index`) で描画し、区切りを明確にする (kawaz 2026-11-26)。添付コードブロックの言語は拡張子から `highlight.ts` で引く
- **行ごとの ✔️✖️ トグル (kawaz 2026-11-21)**: 本文下に操作行を置き (スマホ幅で左余白を浪費しないため)、`intents` / `commands` は初期状態を「選択済み (`✅✖️`)」とする (kawaz 2026-11-26)。状態は未選択 (`✔️✖️`) / 選択 (`✅✖️`) / やらない (`✔️❌`) の 3 種 (排他)
  - `✅` はタブ内一時状態 (「まとめて許可」の対象選択)、`❌` は `permit_dismiss` で daemon に同期 (非楽観)。`run` 項目の `✖️` は無効、`❌` 中は本文を薄くして「! で実行」を無効化する。絵文字は `StackedLabels` で幅固定し選択コピー対象から外す (`aria-label` / `aria-pressed` 付与)
- **「✅ まとめて許可」と「既読」(kawaz 2026-11-08)**:
  - 本文最終行の右端に配置する (左並びの個別ボタンとの押し間違い防止)。「✅ まとめて許可」は `✅` が 1 つ以上ある時に押せ、§8 の文をクリップボードへコピー (`useClipboardCopy`、失敗時は「コピーできませんでした」) し、成功したら `permit_grant` を送って FAB 入力欄を開きフォーカスする (kawaz 2026-10-28)。textarea が空なら写した文を下書きとして自動入力し、書きかけがあれば維持する (kawaz 2026-11-06)
  - 左隣の「既読」(枠のみボタン) は文を写さず `permit_read` で既読にする (既読後は無効)

  | 状態 | daemon の状態 | 「既読」 | 全体の「まとめて許可」 |
  |---|---|---|---|
  | 未操作 | 未読 | 「既読」(押せる) | accent 塗りの「✅ まとめて許可」 |
  | 既読 (無視) | `read` かつ非 `granted` | 「既読済み」(無効) | 塗りの「✅ まとめて許可」のまま (`✅` があれば押せ、押すと許可済み) |
  | 許可済み | `granted` | 「既読済み」(無効) | 枠のみの「許可済み」(押せば再コピー可) |

  - 3 ラベル (まとめて許可 / 許可済み / コピーしました) は幅固定で重ねる
- **🔐 フィルタと Sessions バッジ**: 🔐 フィルタ中はバブルクリックで該当行へ移動 ([DR-0058](./DR-0058-timeline-bookmarks.md) §6)、末尾の「全て既読」は表示中未読依頼を `permit_read` で一括既読にする (`granted` は付けない、失敗は `tl-say-error` 表示、kawaz 2026-11-11)。Sessions 一覧の各行 (ブックマーク行含む) には未読があれば 🔔 の隣に 🔐 と件数 (2 件以上) を表示する

### 8. ボタンが写す文

````
以下ファイルの内容を確認しました。問題無し。
- {path}

以下の操作を許可します。
- {intents の各要素}
- 以下コマンドの実行（{description}）
```
{command}
```
````

- 「以下の操作を許可します。」配下には、`✔️` で選択した (`✅`) `intents` と `commands` のみを依頼順に出力する (未選択項目・`project_permissions` は含めない、kawaz 2026-11-21)
- ファイル段落には `attachments` 全パスを依頼順に出力する (バブルで展開済みかは問わない。添付なしなら段落ごと省略)
- `commands` は `description` なしなら「- 以下コマンドの実行」のみとする。コマンド全文をコードブロックに入れ、フェンス長はコマンド内最長バッククォート列 + 1 (最低 3) とする

### 9. subagent からの呼び出しは断る

handler は `tool.call` に `agentId` がある場合、何もせず「permit は subagent からは使えない。止められた操作は委譲元に報告して止まる (委譲元が自分で実行し、止められたら委譲元が permit で許可を求める)」を返す。classifier が見るのは本体会話のユーザ発話であり、再実行できるのは本体のみのため。

### 10. 使い方 (tool の description と skill)

`mcp__ccmsg-v1__permit` の description に、使用タイミング (classifier 停止直後に書き換えなしで再実行するため)・入力定型・許可文受領後の逐次実行・subagent 禁止・`project_permissions` の書き方 (§12) を記載する。`skills/ccmsg/SKILL.md` には一覧の 1 行のみ載せる ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §3)。

### 11. 「! で実行」

kawaz 2026-11-06 / 2026-11-11 裁定: `commands` の各コマンド (単一行・複数行とも) のコードブロック直下に「! で実行」ボタンを配置する。押すと依頼セッションでユーザが composer に `! <command>` を打ったのと同じ bash mode 実行を行う。

- **経路と複数行実行**: `user_prompt` (`mode: "bash"`、[DR-0035](./DR-0035-user-input-via-composer-fill.md) §3) で `command` を改行含め無加工で送る (0.217.0 未満の旧 module 向け分岐は置かない)。Claude Code は複数行を `$SHELL -c` 内の単一 `eval` で実行するため、変数・`cd`・継続行・`&&`・ヒアドキュメント・制御構文・201 行 15KB までそのまま動作する (非 `set -e`、stdin は `/dev/null`、2.1.322 実測 [findings](../findings/2026-11-11-permit-bang-multiline.md))
- **「まとめて許可」との独立**: 押しても許可文コピー・既読化・FAB 展開は行わない (全項目完了時に daemon が自動既読化、§4)。右隣の `❌` が付いている間は無効
- **実行中・実行済み表示**:
  - 押下から完了まで「実行中…」(disabled) にして二重押しを防ぐ (kawaz 2026-11-08)。完了は module が push する新規 `<bash-input>` 行から daemon が配信する `ev:"bash_command_ended" { sid, command }` で検知する (CR/CRLF→LF 正規化 + 末尾空白除去で一致判定、終了コードは transcript に無いため成否は出さず `<bash-stderr>` も使わない)
  - 実行中・実行済み状態は webui タブ store に `(tool_use_id, index)` 単位で保持するほか、daemon の `marks` (`commands` の `run`) からも「実行済み」を反映する (ただし「まとめて許可」でコピーした依頼では daemon の `run` だけで「実行済み」にせず、自タブ押下のみ反映する)。「実行済み」を押すと「! で実行」へ戻して再実行できる
  - 受付失敗・未確認時は「! で実行」へ戻して `sessionInputNotice` を出す (返事より先に完了行が届いた短時間コマンドは「実行済み」を維持)。端末 Escape 中断などで完了行が来ない場合はタブ再読込で戻る
  - ボタン文字は選択コピー・TL 検索への混入を防ぐため CSS `content` で描画し、`aria-label` に読み上げ名を置く

### 12. プロジェクトの `permissions.allow` を足し引きする (`project_permissions`)

kawaz 2026-11-08 裁定: 繰り返し classifier に止められる操作について、プロジェクトの `.claude/settings.local.json` の `permissions.allow` へ rule を項目単位で追加・削除できるようにする (完全一致形の allow は classifier を通らない)。実際に書き込むのはユーザがバブルで 1 件ずつ押した時のみ。

```mermaid
flowchart LR
  In["agent 入力: project_permissions (add / remove)"] --> Norm["daemon 正規化 (add のみ: Write->Edit, /->//, symlink realpath ペア生成)"]
  Norm --> Pin["permit-state.json の rules に固定 -> ev:permit_state で webui 配信"]
  Pin --> UI["webui バブル (diff 色表示 + 適用 / 削除 / やらない / ✔️✖️)"]
  UI -->|"permit_permission_apply"| Write["daemon 直列書込 (sort + atomic rename) -> .claude/settings.local.json"]
  Write -->|"5s debounce (差分あり時)"| Notice["ccmsg:daemon からセッションへ unified diff 通知"]
```

- **入力と自動正規化**:
  - `project_permissions?: ({ add: string } | { remove: string })[]`。1 要素に `add` / `remove` の片方のみ、空白のみや同一 rule の重複は拒否。`*` を含む rule も機械拒否せずユーザ判断に委ねる (kawaz 2026-11-08)。`project_permissions` のみの依頼も許容する (schema は `{ add, remove }` の単一 object で提示し `anyOf` を出さない)
  - エージェントが書いたファイル系 rule (`Edit(` / `Read(` / `Write(`) の `add` は断らず、daemon が Claude Code にマッチする形へ自動正規化して組を作る (kawaz 2026-11-21、[findings](../findings/2026-11-18-permission-rule-path-spelling.md)):
    1. `Write(...)` → `Edit(...)` (`Edit` が Edit / Write / Read にマッチ)
    2. 単一 `/` 始まり → `//` 始まり (絶対パス指定)
    3. `//` または `~/` 始まりは最初の glob 文字 (`*` `?` `[` `{`) の手前まで存在する範囲を realpath 解決し、元表記と異なる (symlink 経由) 場合は元表記 + 実体 `//` 表記の 2 本を組にする (symlink 経由は両方必要)
    4. 相対パスや非ファイル rule (`Bash(...)` 等)、および `remove` は無加工 1 本のまま (当たらない旧 rule も削除可能にする)
  - ファイルシステム不要部分 (`Write`→`Edit`、`/`→`//`) は protocol の `fileRuleWrittenForm`、realpath 部分は daemon の `addedRules` に実装する。組は依頼初回検出時に `permit-state.json` の `rules` へ固定し、後からの symlink 変更でぶれないようにする
- **対象ファイルと読み取り**: 対象は依頼呼び出し行の `cwd` 配下の `.claude/settings.local.json`。op `permit_settings_read { sid, tool_use_id }` (`user` role) で §3 と同じく先頭 64 KiB を読み、webui は展開のたびと適用状態変化時に再取得する (不在は「(無し)」)
- **書き込み (`permit_permission_apply`)**: op `permit_permission_apply { sid, tool_use_id, index, change: "add" | "remove" }` (`user` role) の 1 口に統一する (`remove` 項目への `add` や範囲外 `index` は `invalid_args`)
  - 依頼の `rules` 組のみを対象ファイルへ書き込む (`permissions` / `allow` 構造不正・JSON 破損は `settings_unreadable`)。`add` は未収録分のみ追加、`remove` は一致分を全削除 (変化なしなら書き込まず冪等)
  - `permissions.allow` を文字列順ソートし `JSON.stringify(settings, null, 2)` + 末尾改行で一時ファイル書き込み + `rename` (symlink なら実体先を置換し symlink 維持、`.claude/` 不在なら作成、他キーと順序を保持)。同一ファイル書き込みは daemon 内で直列化する (失敗は `settings_write_failed`)
  - 成功時は `applied` (`run`) を記録して `ev:"permit_state"` を配信し `{ ok, changed, applied_at }` を返す (settings 項目は最後の操作が勝ち、`run` と `dismiss` は排他。全項目完了時に自動既読化)
- **セッションへの差分通知と即時反映**: 書き込みで変化があった場合、5 秒 debounce で最初→最後の unified diff (文脈 3 行、cwd 相対パス見出し) を 1 通にまとめ、`from="ccmsg:daemon"` (DR-0039 §9 の `sendNotice`) で `.claude/settings.local.json was updated; it takes effect immediately.` とともに送信する (差し引き変化なし・daemon 停止時は送らない)。稼働中 Claude Code セッションは再起動なしで変更を拾う (2.1.319 実測 1〜5 秒、[findings](../findings/2026-11-08-settings-local-reload.md))
- **webui 操作ボタン**:

| 項目 | ボタン | 動作 | 項目状態 | 押せる条件 |
|---|---|---|---|---|
| `add` | 「適用」 | 組をすべて追加 (`change: "add"`) | `run` (`✅`) | 印 (`✅` / `❌`) なし |
| `add` | 「削除」 | 組に一致する rule を全削除 (`change: "remove"`) | `run` (`✅`) | 印なし (冪等) |
| `remove` | 「削除」 | 該当 rule を削除 (`change: "remove"`) | `run` (`✅`) | 印なし (冪等) |
| `remove` | 「やらない」 | ファイル無変更 (`permit_dismiss`) | `dismiss` (`❌`) | 印なし |

- 各行ボタン右の `✔️✖️` は daemon の `marks` を映す (kawaz 2026-11-22)。印が付いている間は行ボタン無効、付いている印を押すと `permit_dismiss` (`dismissed: false`) で `nothing` に戻りボタンが押せる (ファイル無変更)。無印時の `✖️` で `❌` (`✅` 時の `✖️` と無印時の `✔️` は無効)。settings の `✅` は §8 許可文に入らない。`intents`・`commands` が無い (`project_permissions` のみの) 依頼では「許可してほしいこと」節と「まとめて許可」を非表示にし、「既読」のみ表示する

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| 「! で実行」を `! <command>` ごと `$.prompt.fill` + Enter で送る | bash mode にならず通常 prompt として model に送られる (2.1.319 実測) |
| 「! で実行」を `$.process.run` で実行する | 結果が transcript に入らずユーザの `!` と同等にならない |
| 複数行の「! で実行」を一時ファイル経由の 1 行コマンドで実行する | 複数行そのまま 1 コマンド実行でき不要。別シェルでは alias / 関数 / `setopt` が失われ、`read` の誤動作・TOCTOU・`<bash-input>` 欠落・再実行不可を招く ([findings](../findings/2026-11-11-permit-bang-multiline.md) C) |
| `<bash-stderr>` 有無で成否表示する | 終了コードの代わりにならない (成功時 stderr 出力・失敗時無出力がある) |
| TL 購読行で「! で実行」完了を検知する | 当該セッション TL 未表示タブが検知できない。daemon の全セッション push から `ev:"bash_command_ended"` を送る方が確実 |
| 「! で実行」を別 op / daemon 側 `ran_at` にする | `user_prompt` (`mode: "bash"`) で十分であり、実行済み判定も transcript `<bash-input>` から再導出できる |
| 添付を依頼時に読んで運ぶ / 結果を model へ返す | 未展開ファイルまで読み込み配送が膨らむ (最大 16 × 64 KiB)。開いた時に読めば十分 |
| `say` の未読と許可依頼を混ぜる | 既読の意味や固有状態が異なり、Sessions の 🔔 件数に混ざる |
| 依頼中身を `permit-requests.json` に永続化する / メモリのみにする | 二重管理・刈り込み負荷、または再起動で消失する。transcript を正本とし人の状態のみ `permit-state.json` へ持つ (kawaz 2026-11-08) |
| `tool_use` 有無だけで依頼判定する / `permit_request` 受信時に発声する | 拒否呼び出しがバブル化したり、行 `uuid` 不在で TL URL を発声コマンドへ渡せない |
| 任意の fs op で添付を読む / 任意 rule 書き込み op にする | 認可範囲が依頼名指しから外れる。依頼照合専用 op の方が境界が狭い |
| 未確認添付がある間「まとめて許可」を無効化する / 展開済みのみ出力する | 既知ファイルの強制展開を強いることになり、確認判断を UI が奪ってしまう |
| 依頼全体の「まとめて許可」を左端に置く / rule もまとめて適用する | 個別ボタンとの押し間違い、および許可文コピーと設定変更の判断混同を避ける |
| 項目を文字列照合する / エージェントに当たる rule 形を書き直させる | 同文項目や symlink ペアを扱えず、エージェントの context も浪費する (kawaz 2026-11-21) |
| `❌` をセッションへ通知する / `apply` ごとに即時通知する | エージェントの context を無駄に消費する (`❌` は通知不要、settings 更新は 5 秒 debounce) |
| `remove` 専用 op を分ける / settings 項目も「`run` が勝つ」にする | 書き込み口が二重化し、適用済み rule の後日削除もできなくなる (kawaz 2026-11-21) |

## Consequences

- 依頼は transcript にある全件が表示され、`permit-state.json` には状態 id のみ記録される (起動時に非 live セッション分を整理。後日 resume すると `since` 以後の依頼は未読に戻る)
- 🔐 未読件数は daemon が対象 transcript を読んだ後 (live はキャッチアップ後、非 live は TL 展開時またはフィルタ全走査時) に反映される。初回起動 (`permit-state.json` 不在) ではそれ以前の依頼は既読扱いになる
- 旧版 module のセッションは `{ ok }` 応答を読めずバブルが出ない (音声のみ鳴る)。`PROTOCOL_VERSION` minor 差の表示を見て再起動すると解消する
- `EnterWorktree` 後の `cwd` に書かれた `.claude/settings.local.json` を Claude Code が読むかは未検証。symlink の realpath は依頼検出時点のファイルシステムに依存し、macOS の case-insensitive FS では大文字小文字差異でも 2 本組になる (無害)
- 添付は展開時点の内容であり、依頼・実行時点との一致や変更検知は行わない。「まとめて許可」はコピー時点で許可済みとなり、送信有無は追跡しない
- 「! で実行」と `project_permissions` 適用はいずれもユーザの明示操作で実行され、前者は bash mode (classifier 非経由) で即時実行、後者はプロジェクト内全セッションへ即時反映される
- バブル内の日本語見出し・ボタン文字は DOM テキストとして TL 検索にヒットする (`say` と同じ)

## 関連

- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) §3 — typed tool 登録・handler 流儀
- [DR-0036](./DR-0036-retire-rooms-for-p2p.md) §3 — v1 永続状態を増やさない原則 (§4 は例外)
- [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §7 — transcript 正本 + 状態のみ daemon 保持
- [DR-0050](./DR-0050-timeline-notification-badges.md) §5 — 🔐 フィルタ、`notification_list`
- [DR-0024](./DR-0024-out-of-project-files.md) §3.2 — セッション名指しパス限定読み取り
- [DR-0038](./DR-0038-json-is-parsed-by-schema.md) — 入力・状態ファイルのスキーマ検証
