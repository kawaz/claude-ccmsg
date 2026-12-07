# ユーザの `! <command>`（bash mode）を module から実行する経路の実機確認

- Date: 2026-11-06
- 対象: Claude Code 2.1.319、hyoui 0.16.4
- 動機: permit バブルの「`!` で実行」（DR-0040）では、ユーザが composer に `! <command>` と入力して Enter したのと同じ結果（出力が会話に入る）を webui から対象セッションに発生させたい。mod の `$` には bash mode を直接起動する API がない（`$.process.run` の結果は transcript に入らず、`$.session.append` は文字列が入るだけで実行されない）ため、`prompt.send`（DR-0035）と同じ composer + 端末キー送信の組み合わせで実現できるか、どの手順なら確実か、受け付けを module が何で検知できるかを確認する
- 方法:
  - 一時ディレクトリの config home（`CLAUDE_CONFIG_DIR`、`.claude.json` に onboarding 済み・ダミー鍵承認・作業ディレクトリ trust を設定）と空の git 作業ディレクトリを用意し、`env -i` から `hyoui run --detached` 内で `claude --plugin-dir <観測用 mod> --debug --model haiku --name "🤖ccmsg-verify-permit-bang-lab"` を起動した。`HYOUI_STATE_DIR` も一時ディレクトリに向けた
  - モデルには接続しない（`ANTHROPIC_BASE_URL` は閉じたポート `http://127.0.0.1:9` を指定）。bash mode のコマンド実行自体はモデル不要であり、モデルへのリクエストが `ECONNREFUSED` で再試行されている間を turn 実行中として扱った
  - 観測用 mod: `ui.render` / `prompt.section` / `prompt.attachment` 等のノイズを除く全 event を jsonl に記録し、`prompt.submit` と `session.append` は `next` の結果も記録した。外部から配置したファイル（`{ seq, op: "read" | "fill", text, mode }`）を `$.clock.every(250)` で読み込み、`$.prompt.read` / `$.prompt.fill` の結果をファイルに出力した
  - キー入力は `hyoui input <id> ...` で送信し、画面は `hyoui screen dump --format text`、transcript は config home の `projects/` 内 jsonl を確認した

## 経路ごとの結果

| 経路 | 手順 | composer | Enter 後 | transcript |
|---|---|---|---|---|
| (a) fill に `!` ごと入れる | `$.prompt.fill({ text: "! echo bang-a1" })` → hyoui `key:Enter` | 通常入力のまま `❯ ! echo bang-a1`（shell mode にならない） | 通常 prompt として送信され、`prompt.submit`（`text: "! echo bang-a1"`, `origin: composer`）と `classic.UserPromptSubmit` が発火しモデルへリクエストが出た | `type:"user"`, `origin:{kind:"human"}`, `promptSource:"typed"`, 本文 `! echo bang-a1`。コマンドは未実行 |
| (b) `!` を打鍵し、shell mode 切替後にコマンドを fill | hyoui `text:!` →（切替を待つ）→ `$.prompt.fill({ text: "echo bang-b1", mode: "append" })` → hyoui `key:Enter` | `!` 打鍵で行頭印が `❯` から `!` になり、下部案内が `! for shell mode` に変化。`$.prompt.read()` は `""` のまま（`!` は文字ではなく mode）。append 後は `! echo bang-b1` | コマンドが実行され画面に `⎿ bang-b1` | `<bash-input>echo bang-b1</bash-input>` の user 行と `<bash-stdout>bang-b1</bash-stdout><bash-stderr></bash-stderr>` の user 行。いずれも `origin` / `promptSource` なし |
| (b) を待たずに続けて打つ | hyoui `text:!` `text:echo bang-c1` `key:Enter`（1 回の呼び出しで spec 分割） | — | `echo bang-c1!` が shell mode で実行された（`!` が末尾に付いた） | `<bash-input>echo bang-c1!</bash-input>` |
| `!` とコマンドを 1 塊で打つ | hyoui `text:!echo bang-e2` | shell mode で `! echo bang-e2`、`read()` は `echo bang-e2` | （Enter 未送信で確認のみ） | — |
| fill 後に行頭へ `!` | `$.prompt.fill({ text: "echo bang-d1" })` → hyoui `key:Home` `text:!` | 通常入力のまま `❯ !echo bang-d1`（`!` が文字として入る） | （未送信） | — |

採用するのは (b)。(a) は通常 prompt としてモデルに送信される。また、`!` 打鍵とコマンド書き込みの間に shell mode への切替を待たないと、3 行目のように `!` の位置がずれる。

## shell mode と composer の振る舞い

| 確認項目 | 結果 |
|---|---|
| shell mode で `$.prompt.fill({ text: "", mode: "replace" })` | 通常入力（`❯`）に戻る |
| shell mode で `$.prompt.fill({ text: "echo bang-f1", mode: "replace" })` | 通常入力に戻り `❯ echo bang-f1` |
| shell mode で `$.prompt.fill({ text, mode: "append" })` | shell mode を維持 |
| 空の shell mode でさらに `!` を打つ | shell mode を維持、`read()` は `""` |
| 空の shell mode で `Escape` | 通常入力に戻る |
| shell mode に複数行（`echo bang-m1\necho bang-m2`）を append して Enter | 2 行とも実行された。`<bash-input>echo bang-m1\necho bang-m2</bash-input>` |
| bash mode 実行中に `Escape` | 実行が中断され、コマンドが composer に戻った |

## 受け付けを module が検知する手がかり

| 確認項目 | 結果 |
|---|---|
| bash mode の Enter で `prompt.submit` / `classic.UserPromptSubmit` | どちらも発火しない（idle / turn 実行中とも） |
| Enter 直後の event | `prompt.change`（`{ text: "", cursor: 0, origin: { kind: "clear" } }`）。Enter の 58〜59 ms 後（3 回計測） |
| `<bash-input>` の `session.append` タイミング | コマンド終了後。`sleep 4; echo bang-j2` では Enter の 4095 ms 後、`sleep 3; echo bang-k1` では 3091 ms 後。Enter 後から終了までの間に発火した event は `prompt.change`（`clear`）のみ |
| `session.append` の構造（idle） | `door: "command"`, `origin: { kind: "unclassified" }`, `message.content[0].text` が `<bash-input>{コマンド}</bash-input>`。続いて `<bash-stdout>…</bash-stdout><bash-stderr>…</bash-stderr>` |
| turn 実行中に送信した場合 | 画面では `! echo bang-h1-busy` が待機列に並び、composer は `Press up to edit queued messages` の薄字になる。`session.append` は `door: "queue"`、本文はコマンドそのまま（`<bash-input>` で包まない）。transcript には `queue-operation`（`enqueue`, `content: "echo bang-h1-busy"`）。turn を `Escape` で止めると、その後に `<bash-input>` と `<bash-stdout>` の行が入った |
| `<bash-input>` 内の文字 | コマンドそのまま（`<` `&` を escape しない）。`<bash-stdout>` 内は `&lt;a&amp;b&gt;` と escape される |
| 前後の空白 | `  echo   bang-i1  ` は `<bash-input>  echo   bang-i1</bash-input>`: 末尾空白のみ落ち、先頭・内部の空白は維持 |
| bash mode 後のモデル呼び出し | 出力行の後に `turn.start`（`text` は `<bash-stdout>…`）と `prompt.compose` が発火し、モデルへリクエストが出る（idle 時） |
| `prompt.change` の型定義（2.1.319 `claude-code.d.ts`） | 「Fires after the main prompt box's text changed and no `prompt.edit` carried it」「Observe only」「One per batch of changes, one at a time」。`clear` は「The box was emptied by something other than an edit or an undo: a submit took the draft, a clear, a stash」 |
| Enter 後の下書き復元 | bash 実行中（`sleep 2`）に `$.prompt.fill({ text: "my draft 下書き" })` で復元すると、コマンド終了後も通常入力のまま composer に残る |

## shell mode への切り替わり待ち

- `hyoui input <id> 'text:!' 'wait:─\n!'` で待機できる。`wait:` は画面可視範囲を行結合した文字列に正規表現を当てる。composer 上枠行は `─` で終わり（行末空白は除去）、shell mode では次行が `!` で始まる（通常入力は `❯`）
- `!` 直後の文字は NBSP（U+00A0）であり、`! `（ASCII 空白）には一致しない。また `(?m)^!` は履歴の `! echo …` 行にも一致する
- 陽性・陰性を確認した: composer を空にした状態で `!` を打たずに `wait:─\n!` を 1 秒待つと timeout（exit 1）、`!` を打ってから待つと exit 0。idle と turn 実行中（待機列があり薄字表示中）のいずれでも同じ
- 打鍵から切替を通知する event は下部案内の `ui.render`（`component: "PromptHint"`, `props.hint: "! for shell mode"`）のみで、`prompt.edit` / `prompt.change` は発火しなかった

## 実装への示唆

- 手順: 下書きを読む → `$.prompt.fill({ text: "", mode: "replace" })`（空にし、shell mode なら通常へ戻す。ダイアログ表示中ならここで拒否される）→ hyoui `text:!` と `wait:─\n!\x{a0}`（`!` 後の NBSP で履歴行を除外。下の 2026-11-08 節参照）→ `$.prompt.fill({ text: コマンド, mode: "append" })` → hyoui `key:Enter`
- 受け付け検知は `prompt.change` の `origin.kind === "clear"` を使う。`<bash-input>` の `session.append` はコマンド終了まで来ないため、長時間コマンドの受け付け待ちには使えない
- 下書きは `clear` 後に fill で復元できる。`replace` の fill は shell mode を抜けるため、下書きは通常入力として戻る

## 実装（permit バブルの「! で実行」）を通した確認

隔離 daemon（作業コピーの `packages/daemon/src/index.ts --foreground`、`CCMSG_*` / `HOME` を一時ディレクトリに向け、`CCMSG_CLAUDE_CONFIG_DIRS` に試験用 config home のみを指定）と、作業コピーを `--plugin-dir` 指定した試験セッション `🤖ccmsg-verify-permit-bang`（hyoui 配下、Messages API モックが固定文を返す）で、`ccmsg sidecar permit --sid <試験セッション>` に 1 行コマンド（`echo permit-bang-ok; ls -la`）と 3 行コマンドを送り、webui を `playwright-cli` で確認した。

| 確認項目 | 結果 |
|---|---|
| ボタンの出し分け | 1 行コマンドの下にのみ `button.permit-bang`（`aria-label`「! で実行」、`::before` の content「! で実行」）。3 行コマンドには非表示 |
| 押下時（composer に下書き `draft 書きかけ` を置いた状態） | 試験セッションで `! echo permit-bang-ok; ls -la` が実行され出力が出た。その後 composer は `❯ draft 書きかけ`（通常入力）に戻った |
| daemon.log | `session-input -> <sid> (bash): accepted tries=[… accepted]` |
| transcript | `<bash-input>echo permit-bang-ok; ls -la</bash-input>` と `<bash-stdout>permit-bang-ok\ntotal 0…` の user 行（いずれも `origin` なし） |
| webui の TL | 実行結果が `shell` ブロック（コマンドと出力）として表示された。押下直後にボタン横へ「HH:MM に送りました。出力はコマンドが終わると Timeline に出ます」が表示された |
| 押下後表示の持続 | 依頼バブルが TL 末尾にある状態で押下すると、後続行が追加された時点でバブルが再生成され（印を付けたボタン要素が差し替わり）、送信時刻表示が消えた。末尾以外（後ろに行がある）のバブルで押下した場合は要素が差し替わらず表示が残った |

## 未検証

- ダイアログ表示中に `!` 打鍵が届いた場合の挙動（手順上、直前の fill がダイアログにより拒否される）
- transcript 閲覧（ctrl+o）等で composer が画面にない場合（`wait:` が一致せず timeout になる見込みだが未確認）
- (b) で切替を待たずに続けて打った際、`!` が末尾に付いた理由

## 2026-11-08: 実環境で「! で実行」が通常 prompt として入った件

### 実環境の観測（読み取り専用で取得）

kawaz の hyoui 配下セッション（Claude Code 2.1.318）に対し、2026-11-07 に「! で実行」を 3 回押下した。daemon.log はいずれも `session-input -> <sid> (bash): accepted` だった。

| 時刻 (UTC) | セッション状態 | transcript |
|---|---|---|
| 23:53:28 | idle | user 行 `llm-gateway daemon reload unstable`（`promptSource: typed`、`origin: human`）。`!` なし、`<bash-input>` なし |
| 23:53:30 | 上記 prompt の turn 実行中 | `queue-operation`（`enqueue`）と、turn に差し込まれた `queued_command` attachment（`commandMode: "prompt"`） |
| 23:58:42 | idle | user 行 `perl -0pi -e '…'`（`promptSource: typed`）。`!` なし |

- 該当セッションの claude は 2026-11-06 12:04:38 JST に起動していた（`ps -o lstart`）。bash mode を追加した ccmsg 0.217.0 の公開は同日 14:42 JST
- 同セッションの transcript で 0.217.1 導入後（2026-11-07T01:30Z）に読まれた ccmsg skill の base dir は `plugins/cache/ccmsg-v1/ccmsg-v1/0.215.1/skills/ccmsg` であり、plugin root は起動時の 0.215.1 のままだった
- 0.215.1 の `prompt.send` args schema は `{ text, override }` であり、未知フィールド（`mode`）をエラーにせず破棄する。同版の module は fill（`replace`）と `key:Enter` のみ行い、`!` を打鍵する処理を持たない
- daemon.log 内の `(bash)` は全期間でこの 3 件のみ
- 同日 23:58:07 に入った `!実行依頼を…` は webui からの通常送信（bash ではない）。0.215.1 module は `!` を打たないため module 由来ではなく、先頭 `!` の発生元は未特定

### 隔離環境での再現

隔離 daemon（0.217.1）と hyoui 配下の 58 桁 × 50 行の試験セッション（`--name "🤖ccmsg-verify-bang-*"`、Messages API は閉じたポート）で確認した。`user_prompt` は daemon ソケットへ user role で直接送信した。

| module | Claude Code | `mode: "bash"` の `user_prompt` 結果 |
|---|---|---|
| 0.215.1（plugin cache のコピーを `--plugin-dir`） | 2.1.318 | `accepted`。transcript は `promptSource: typed` の user 行 `echo oldmod-bang-1`、画面は `❯ echo oldmod-bang-1`。実環境と同一 |
| 作業コピー (0.217.1) | 2.1.318 | bash mode で実行された（`! echo newmod-bang-1` と `⎿ newmod-bang-1`） |

### `wait:` の照合範囲

| 画面の行 | 先頭バイト |
|---|---|
| bash mode の composer（idle、および turn 実行中で待機列の薄字がある時の両方） | `21 c2 a0`（`!` と NBSP） |
| 会話に入った bash mode のコマンド行（`! echo …`） | `21 20`（`!` と ASCII 空白） |

- 通常入力時、`wait:─\n!\x{a0}` は timeout、`wait:(?m)^! ` は履歴行に一致、`wait:(?m)^!\x{a0}` は不一致（2.1.318）
- 履歴の bash 行の上は空行であり `─` で終わる行の直下ではなかった。`─\n!` が履歴行に誤一致する画面は再現できていないが、照合範囲が composer 行に限定されないため、`!` 後の NBSP まで含めて composer 行に絞った

### 結論と対処

- 実環境の失敗原因は、plugin 更新前に起動し 0.215.1 module のまま稼働していたセッションに `mode: "bash"` を送信したため、旧 module が `mode` を破棄して通常 prompt として投入し `accepted` を返したこと（上表で再現済み）。hyoui の `wait:` による偽陽性は観測されていない
- 旧版 module 向けの分岐は設けない（kawaz 2026-11-08 裁定）。plugin 更新後は対象セッションを再起動する（DR-0040 §11）
- module の `wait:` を `─\n!\x{a0}` に変更した（上の「照合範囲」）。2.1.319 の作業コピー module で composer に下書き `draft 書きかけ` を置いて 2 回送信したところ、1 回目（idle）は `<bash-input>echo new319-bang-1</bash-input>` と出力、2 回目は 1 回目後に開始した turn 実行中で画面に履歴 `! echo new319-bang-1` がある状態で `! echo new319-bang-2` として待機列に入り（transcript は `queue-operation` の `enqueue`）、下書きも復元された

## 2026-11-08: bash mode の行は終了コードを持たない

「! で実行」に成功・失敗を表示できるか確認するため、bash mode で終了コードの異なるコマンドを実行して transcript の行を調べた。環境は Claude Code 2.1.319、hyoui 0.16.4、一時 config home（`CLAUDE_CONFIG_DIR`、onboarding 済み・ダミー鍵承認・作業ディレクトリ trust）、`ANTHROPIC_BASE_URL` は閉じたポート、`--name "🤖ccmsg-verify-bang-exitcode"`。plugin は載せず、`hyoui input <id> 'text:!' 'wait:─\n!\x{a0}' 'text:<command>' key:Enter` で入力し、各コマンド後に始まるモデルリクエストを `Escape` で中断して次を実行した。

| コマンド | `<bash-input>` 行の `message.content` | 後続行の `message.content` | 画面 |
|---|---|---|---|
| `echo ok-0` | `<bash-input>echo ok-0</bash-input>` | `<bash-stdout>ok-0</bash-stdout><bash-stderr></bash-stderr>` | `⎿ ok-0` |
| `false` | `<bash-input>false</bash-input>` | `<bash-stdout></bash-stdout><bash-stderr></bash-stderr>` | `⎿ (No output)` |
| `exit 3` | `<bash-input>exit 3</bash-input>` | `<bash-stdout></bash-stdout><bash-stderr></bash-stderr>` | `⎿ (No output)` |
| `sh -c 'exit 3'` | `<bash-input>sh -c 'exit 3'</bash-input>` | `<bash-stdout></bash-stdout><bash-stderr></bash-stderr>` | `⎿ (No output)` |
| `ls /nonexistent` | `<bash-input>ls /nonexistent</bash-input>` | `<bash-stdout></bash-stdout><bash-stderr>ls: cannot access '/nonexistent': No such file or directory\n</bash-stderr>` | `⎿ ls: cannot access …` |

- いずれの行にも終了コードを示すフィールドはなかった。行のフィールドは `parentUuid` / `isSidechain` / `promptId` / `type` / `message` / `uuid` / `timestamp` / `userType` / `entrypoint` / `cwd` / `sessionId` / `version` / `gitBranch` と、出力行の `turnOrigin` / `turnPosition` のみ
- `false` / `exit 3` / `sh -c 'exit 3'` の行は出力なしの成功コマンドと区別できず、画面表示も同じ（`(No output)`）
- 同 transcript の `api-request` 行（モデル送信内容）にも終了コード記述はなかった（`Exit code` 文字列 0 件）
- 実環境 config dir の transcript で `<bash-stderr>` が非空の行（2.1.50〜2.1.317）にも終了コードフィールドはなかった（`python` が存在しないファイルを開けなかった行など）
- mod の event（`session.append` 等）に終了コードが載るかは未確認。`session.append` の `<bash-input>` 本文は transcript 行と同じ（上の 2026-11-06 節参照）
