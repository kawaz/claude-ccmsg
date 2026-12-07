# `$.process.open` (常駐 stdio 子プロセス) の実測 — Claude Code 2.1.337

## 目的

Claude Code 2.1.336 で導入された `$.process.open` を用い、hooks module から stdin / stdout を開いたまま常駐する子プロセスを起動できるか検証する。ccmsg の sidecar および module → daemon 通信経路への採用可否を判断する材料とする。

## 環境

- Claude Code 2.1.337 (`$.session.version()` = `{ version: "2.1.337", builtAt: "2026-12-04T04:46:11Z" }`)、macOS
- 隔離 `CLAUDE_CONFIG_DIR`、`env -i`、`claude -p hi --plugin-dir <probe> --model haiku < /dev/null` (未ログインでも `session.start` は動作)
- probe mod (`engines: { "claude-code": ">=2.1.336" }`) が `session.start` hook の `next(e)` 後に検証を実行し、`$.fs.write` で JSON 出力

## 結果

| 検証項目 | 結果 |
|---|---|
| `$.process.open({ argv: ['cat'] })` | `{ token: 'tok_…', pid }` を返却 |
| `send({ token, text: 'hello\n' })` → `read({ token })` | `"hello\n"` |
| `send` → 応答行受信まで `read` を 200 往復 | 73ms / 93ms (2 回)、1 往復あたり 0.4〜0.5ms |
| `end({ token })` 後の `read` | `{ exit: { code: 0, signal: null } }` |
| `open({ argv: ['nc', '-U', 's.sock'], cwd: <ソケット dir> })` で Unix ソケットサーバへ接続 | サーバが接続時に送った `tick 0..2` を `read` で受信し、`send('ping\n')` に対し `srv:ping` を受信。子プロセス経由の双方向ソケットとして利用可能 |
| 絶対パス (約 150 byte) を `nc -U` へ指定 | `nc` が exit 1 (`sun_path` 長制限。`cwd` からの相対パスなら成功) |
| `close({ token })` 後の `read` | `HooksError: <plugin>: process.read: takes a token this hooks module holds open (host check)` |
| `open` した子 (`sh -c 'cat >/dev/null; echo eof > f'`) 稼働中に `claude` を `kill -9` | 約 1 秒以内に子の stdin が EOF になり自己終了 (1 回)。子は `claude` と別プロセスグループ (`ps -g <claude pgid>` に非出現) |

### 追加実測 (2026-12-07、同 2.1.337・同隔離環境、各 1〜2 回)

| 検証項目 | 結果 |
|---|---|
| `open` した `sh` の `$PPID` と `$.process.run` した `sh` の `$PPID` | 同一値 (`claude` の PID)。`open` 戻り値の `pid` は子自身の `$$` (2 回) |
| `-p` の自前 `/command` の `command.run` hook で `$.clock.sleep(12000)` | `command.run hook skipped: ran past its 10s budget` |
| 同 hook で、同一 hook 内で開始した別 async 読み取りループ (`$.process.read`) が resolve する素の Promise を 12 秒待機 | 予算超過なしで完了 |
| 同 hook で、hook 自身が `$.process.read` を 12 秒待機 | 予算超過なしで完了 |
| `session.start` hook で上記 2 項目 | いずれも 12 秒待機して完了 |

上記 2・3 行目は読み取りループを同一 hook 内で開始した条件であり、実際の中継プロセス構成 (`session.start` が読み取りループを開始し、別 tool hook が応答を待つ構成) とは異なる。中継プロセス構成での切り分けは 2026-12-07 に別途実測した ([findings 2026-12-07-pipe-stage3](./2026-12-07-pipe-stage3.md)、対話セッション、2.1.337、`command.run` hook 12 秒待機、各 1 回):

| 検証項目 | 結果 |
|---|---|
| 別 hook (`session.start`) が開始した読み取りループが resolve する Promise を待機 | 10 秒で `command.run hook skipped: ran past its 10s budget` |
| 同一 hook 内で `open` し、同一 hook 内で開始した読み取りループが resolve する Promise を待機 | 12 秒で完了 |
| 1 行目の待機と並行して同一 hook 内で `$.process.run(["/bin/sleep", …])` を未決にしておく (`await` 有無問わず) | 12 秒で完了 |

## 判明した事実

- 2.1.337 でも `$.process.open` / `send` / `end` / `read` / `close` はリファレンス (`claude-mods/dollar-api` 2.1.336) どおり動作する
- module 内に直接ソケット API は依然存在しない (`$.http.fetch` / `$.http.stream` は単発リクエスト・4 MiB・タイムアウト制約あり) が、`open` した子プロセス経由で常駐双方向ストリーム (Unix ソケット含む) を張れる
- `open` した子の親は `claude` プロセスであり、daemon はピアの親 PID から `claude` を特定できる
- hook の 10 秒予算は、その hook 自身の `$` 呼び出し (`$.process.read` / `$.process.run` 等) が未決の間は消費されない (`$.clock.sleep` は消費される)。一方、別 hook が開始した読み取りループの Promise 待ちは消費される (2026-12-07 切り分け)。これを受け DR-0071 Q12 では tool hook 待ちの op に daemon が 8 秒以内で応答する設計とした
- 親 `claude` が SIGKILL で異常終了しても子は stdin の EOF で検知できる (`$.process.spawn` の子は当初から stdin が閉じているため、現行 sidecar は stdout ソケットの切断で harness 終了を検知している: DR-0035 §3)

## 未確認事項

- 対話セッションで hook 返却後に別 hook (`turn.start` / `tool.run`) から同一 token を使い続ける挙動 (2.1.336 リファレンスでは確認済み記載、2.1.337 では後続 stage1 で確認)
- 長時間 (数時間) 接続維持時の安定性、および `send` 待ちキューが 256 件 / 16 MiB を超えた際の reject 挙動
