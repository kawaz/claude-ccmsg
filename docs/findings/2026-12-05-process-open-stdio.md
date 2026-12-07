# `$.process.open` (stdin を開いたままの子) の実測 — Claude Code 2.1.337

## 目的

hooks module から、stdin / stdout を開いたまま持つ子を起こせるか (2.1.336 で入った `$.process.open`) を今の版で確かめ、ccmsg のサイドカーと module → daemon の経路に使えるかの材料にする。

## 環境

- Claude Code 2.1.337 (`$.session.version()` の `{ version: "2.1.337", builtAt: "2026-12-04T04:46:11Z" }`)、macOS
- 隔離 `CLAUDE_CONFIG_DIR`、`env -i`、`claude -p hi --plugin-dir <probe> --model haiku < /dev/null` (未ログインでも `session.start` は走る)
- probe は `session.start` の hook で `next(e)` の後に試し、結果を `$.fs.write` で JSON に書く mod (`engines: { "claude-code": ">=2.1.336" }`)

## 結果

| 試したこと | 結果 |
|---|---|
| `$.process.open({ argv: ['cat'] })` | `{ token: 'tok_…', pid }` が返る |
| `send({ token, text: 'hello\n' })` → `read({ token })` | `"hello\n"` |
| `send` → 自分の行が返るまで `read` を 200 往復 | 73 ms / 93 ms (2 回)。1 往復 0.4〜0.5 ms |
| `end({ token })` の後の `read` | `{ exit: { code: 0, signal: null } }` |
| `open({ argv: ['nc', '-U', 's.sock'], cwd: <socket の dir> })` で Unix socket の server に繋ぐ | server が接続時に書いた `tick 0..2` を `read` で受け、`send('ping\n')` に server の `srv:ping` が返った。子を介して双方向の socket として使える |
| 同じく絶対 path (約 150 byte) を `nc -U` に渡す | `nc` が exit 1 (`sun_path` の長さ。cwd からの相対 path にすれば通る) |
| `close({ token })` の後の `read` | `HooksError: <plugin>: process.read: takes a token this hooks module holds open (host check)` |
| `open` した子 (`sh -c 'cat >/dev/null; echo eof > f'`) を持ったまま、claude の process を `kill -9` | 約 1 秒以内に子の stdin が EOF になり、子は自分で終わった (1 回)。子は claude と別の process group に居た (`ps -g <claude の pgid>` に出ない) |

### 追加の実測 (2026-12-07、同じ 2.1.337・同じ隔離環境、各 1〜2 回)

| 試したこと | 結果 |
|---|---|
| `open` した `sh` の `$PPID` と、`$.process.run` した `sh` の `$PPID` | 同じ値 (claude の pid)。`open` が返す `pid` は子自身の `$$` (2 回) |
| `-p` の自前の `/command` の `command.run` hook で `$.clock.sleep(12000)` | `command.run hook skipped: ran past its 10s budget` |
| 同じ hook で、別の async の読みのループ (`$.process.read`) が解く素の Promise を 12 秒待つ。読みのループは同じ hook の中で始めた | 最後まで走り、予算の超過は出なかった |
| 同じ hook で、hook 自身が `$.process.read` を 12 秒待つ | 最後まで走り、予算の超過は出なかった |
| `session.start` の hook で上の 2 つ | どちらも 12 秒待って最後まで走った |

上の 2 行目と 3 行目は、読みのループを待つ hook 自身の中で始めた条件で、中継プロセスの形 (読みのループは session.start の hook が始め、tool の hook がその返事を待つ) とは違う。中継プロセスの形の切り分けは 2026-12-07 に別に測った ([findings 2026-12-07-pipe-stage3](./2026-12-07-pipe-stage3.md)、対話のセッション、2.1.337、`command.run` の hook で 12 秒、各 1 回):

| 試したこと | 結果 |
|---|---|
| 別の hook (session.start) が始めた読みのループが解く Promise を待つ | 10 秒で `command.run hook skipped: ran past its 10s budget` |
| 同じ hook の中で `open` し、同じ hook の中で始めた読みのループが解く Promise を待つ | 12 秒で最後まで走った |
| 1 行目の待ちと並べて、同じ hook の中で `$.process.run(["/bin/sleep", …])` を未決にしておく (待つ・待たないのどちらも) | 12 秒で最後まで走った |

## 分かったこと

- 2.1.337 でも `$.process.open` と `send` / `end` / `read` / `close` は reference (claude-mods の dollar-api) の 2.1.336 の記述どおり動く
- mod の中に直接の socket の API は今も無い (`$.http.fetch` / `$.http.stream` は 1 回の要求と 4 MiB・timeout の枠)。ただし `open` した子を介せば、長く張る双方向の stream (Unix socket を含む) を持てる
- `open` した子の親は claude の process で、daemon は接続の相手の親の pid から claude に辿れる
- hook の 10 秒の予算は、その hook 自身の `$` の呼び出し (`$.process.read`、`$.process.run` 等) が未決の間は数えない (`$.clock.sleep` は数えられる)。別の hook が始めた読みのループが解く Promise を待つ時間は数えられる (2026-12-07 の切り分け)。DR-0071 Q12 はこれを受けて、tool の hook が待つ op を daemon が 8 秒までに答える形にした
- 親の claude が SIGKILL で死んでも、子は stdin の EOF で死を知れる。`$.process.spawn` の子は stdin が最初から閉じているので、今のサイドカーは stdout の socket の終わりで harness の死を知っている (DR-0035 §3)

## 未確認

- 対話のセッションで、hook が返った後に別の hook (`turn.start` / `tool.run`) から同じ token を使い続けること (reference は 2.1.336 の対話で確認済みと書く。2.1.337 では見ていない)
- 長時間 (数時間) 張った時の挙動、`send` の待ちが 256 件 / 16 MiB を超える時の reject
