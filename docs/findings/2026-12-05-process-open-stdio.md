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

## 分かったこと

- 2.1.337 でも `$.process.open` と `send` / `end` / `read` / `close` は reference (claude-mods の dollar-api) の 2.1.336 の記述どおり動く
- mod の中に直接の socket の API は今も無い (`$.http.fetch` / `$.http.stream` は 1 回の要求と 4 MiB・timeout の枠)。ただし `open` した子を介せば、長く張る双方向の stream (Unix socket を含む) を持てる
- 親の claude が SIGKILL で死んでも、子は stdin の EOF で死を知れる。`$.process.spawn` の子は stdin が最初から閉じているので、今のサイドカーは stdout の socket の終わりで harness の死を知っている (DR-0035 §3)

## 未確認

- 対話のセッションで、hook が返った後に別の hook (`turn.start` / `tool.run`) から同じ token を使い続けること (reference は 2.1.336 の対話で確認済みと書く。2.1.337 では見ていない)
- 長時間 (数時間) 張った時の挙動、`send` の待ちが 256 件 / 16 MiB を超える時の reject
