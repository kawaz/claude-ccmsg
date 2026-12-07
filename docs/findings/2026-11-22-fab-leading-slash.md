# 先頭が `/` の文は composer でスラッシュコマンドとして解釈される (実測)

- Date: 2026-11-22
- 対象: Claude Code 2.1.330 (macOS)
- 動機: webui の入力欄から `/ 1文字のときは…` のように先頭が `/` の文を送信すると、TUI に `Commands are in the form /command [args]` が表示されプロンプトとして届かなかった。送信方式 (fill + Enter) の問題か TUI の仕様かを切り分け、プロンプトとして届ける回避策を決定する ([DR-0035](../decisions/DR-0035-user-input-via-composer-fill.md) §1)
- 方法:
  - 認証済みの通常 config dir を使用し、リポジトリ外の一時ディレクトリ (`git init` 済みの空ディレクトリ) を cwd として、使い捨てセッションを hyoui 内で `--model haiku` で起動した。計測側セッションの環境変数のうち子セッション扱いさせるもの (`CLAUDE_CODE_CHILD_SESSION` / `CLAUDE_CODE_SESSION_ID` / `CLAUDE_CODE_MESSAGING_SOCKET` / `CLAUDE_CODE_MESSAGING_TOKEN` / `CLAUDE_CODE_ENTRYPOINT` / `CLAUDE_CODE_SESSION_ATTENDED` / `CLAUDE_CODE_EXECPATH`) は `env -u` で除去した
  - 観測用の小規模 mod を `--plugin-dir` で読み込み、ファイル経由の指示で `$.prompt.fill({ text, mode: "replace" })` や `$.prompt.submit(...)` を実行し、`prompt.submit`・`command.run` のイベントと結果を記録した
  - 3 種類の入力経路を比較した: 打鍵 (`hyoui input <id> "text:<文>"` → `key:Enter`)、fill + Enter (mod の fill 後に `hyoui input <id> key:Enter`、`hooks/prompt-send.ts` と同一手順)、ペースト (`hyoui input <id> "paste:<文>"` → `key:Enter`)
  - 判定基準は TUI 表示、`prompt.submit` / `command.run` の発火有無、および transcript のユーザ行とした
  - ccmsg の daemon / webui 経由の一巡は未実行 (module 内部の挙動は上記 fill + Enter と同一)

## 判明した事実

### 入力方式による差はない

打鍵・fill + Enter・ペーストのいずれも、同一入力に対して同一の挙動となった (下表で方式を明記していない行は fill + Enter で計測)。先頭 `/` の文が届かないのは送信方式の問題ではなく、composer が先頭 `/` をスラッシュコマンドとして解釈する TUI 側の仕様である。

### 先頭が `/` の入力の挙動 (セッション idle 時)

| 入力 | 結果 | `prompt.submit` / `command.run` |
|---|---|---|
| `/ abc` (打鍵・fill・ペースト) | `Commands are in the form /command [args]` (ユーザ行として残り、composer は空になる) | いずれも発火しない |
| `/ 1文字のときは検索すべきではないですね` | `Commands are in the form /command [args]` | いずれも発火しない |
| `/foo bar` (打鍵・fill・ペースト) | `Unknown command: /foo. Did you mean /loop?` と `Args from unknown skill: bar` | いずれも発火しない |
| `/abc` | `Unknown command: /abc. Did you mean /bg?` | いずれも発火しない |
| `/foo-bar x` | `Unknown command: /foo-bar` と `Args from unknown skill: x` | いずれも発火しない |
| `/a:b x` | `Unknown command: /a:b` と `Args from unknown skill: x` | いずれも発火しない |
| `/123` | `Unknown command: /123` | いずれも発火しない |
| `/abc` + 改行 + `続き` (打鍵・fill) | `Unknown command: /abc` と `Args from unknown skill: 続き` (2 行目以降も引数扱い) | いずれも発火しない |
| `/context` (打鍵・fill・ペースト) | コマンドとして実行 | `command.run` (`origin.kind: "composer"`)。`prompt.submit` は発火しない |
| `/context は何を表示する` | コマンドとして実行、残りは引数 | `command.run` (`args: "は何を表示する"`) |
| `/設計の話` | プロンプトとして到達 | `prompt.submit` (`text: "/設計の話"`) |
| `/1文字は検索しない` | プロンプトとして到達 | `prompt.submit` |
| `/.x` | プロンプトとして到達 | `prompt.submit` |
| `/color/red` | プロンプトとして到達 | `prompt.submit` (書き換え導入前の webui 入力欄からも同様に到達) |
| `// abc` | プロンプトとして到達 | `prompt.submit` |
| `／abc` (全角スラッシュ、打鍵・fill) | プロンプトとして到達 | `prompt.submit` |
| `` `/rename` red `` (先頭をバッククォートで囲んだ文) | プロンプトとして到達し、セッション名は変更されない | `prompt.submit` (`text` はバッククォート付きのまま) |

- **先頭をバッククォートで囲んだ文はプロンプトとして届き、transcript のユーザ行本文にもバッククォート付きでそのまま残る** (`` `/rename` red ``、`promptSource: "typed"`、`origin.kind: "human"`)。TUI 画面上はインラインコードとして描画され `/rename red` と表示される
- コマンド実行となった文や `Commands are in the form` / `Unknown command` となった文では `prompt.submit` が発火しない。そのため webui 入力欄から送信すると受付確認ができず未確認状態になる (`hooks/prompt-send.ts` のコードからの帰結、ccmsg 経路での実測はなし)

### 先頭の空白・全角空白・改行

| 入力 | 結果 |
|---|---|
| ` /context`、` /context は何を表示する` (先頭半角空白、fill) | コマンドとして実行 |
| 先頭半角空白の `/rename red` (TUI 打鍵) | コマンドとして実行、セッション名が変更 |
| 先頭全角空白 (U+3000) の `/` 始まり文 (TUI 打鍵) | コマンドとして実行 |
| ` /abc`、` / abc`、` /foo bar` (先頭半角空白、idle 時、打鍵・fill) | プロンプトとして到達 (`text` に先頭空白あり) |
| ` / abc` (先頭半角空白、turn 実行中に fill) | turn 終了後に `Commands are in the form /command [args]`。`prompt.submit` は発火しない |

- **先頭に空白を置いてもスラッシュコマンド解釈は回避できない**。実在するコマンドは先頭空白付きでも実行される。idle 時に先頭空白付きの ` /abc` 等がプロンプトとして届いたのは未定義コマンド時に限られた挙動であり、turn 実行中は届かない (turn 実行中に入力された文は先頭空白が除去される)。下記の実装コード上は ` /abc` も `Unknown command` になるはずであり、idle 時に到達する仕組みは未特定
- 打鍵の 2 行 (半角空白 `/rename red`、全角空白) はユーザ自身の TUI 打鍵による観測

### プラグイン API

| 呼び出し | 結果 |
|---|---|
| `$.prompt.submit({ text: "/ abc" })` | reject: `prompt.submit: submits a prompt to the model; a text beginning with / would run a command as the user; run one with $.command.run({ command }) (host check)` |
| `$.prompt.submit({ text: "/ abc", asUser: true })` | 同一 reject |
| `$.prompt.submit({ text: " / abc" })` | 同一 reject |

`$.prompt.submit` は先頭空白を除いて `/` で始まる文を拒否する。型定義・実機双方で確認した限り、スラッシュコマンド判定を迂回して `/` 始まりの文をプロンプト投入する API は存在しない。また `Commands are in the form` 時は `prompt.submit` も `command.run` も発火しないため、Enter 後に hook で拾うこともできない。

### 実装と changelog

- バイナリ同梱の 2.1.330 JS を確認したところ、スラッシュコマンド判定は入力を `trim()` した後に `/` 始まりかを調べる。コマンド名は `/` の直後から最初の空白の手前までを切り出す。名前が空なら `Commands are in the form` を返してモデルへ送らない (headless では送信)。名前が `^[a-zA-Z0-9_][a-zA-Z0-9:_-]*$` に一致しなければプロンプトとして送信。一致するが未定義コマンドの場合は `Unknown command` となる (ただし `/<名前>` が実在ファイルならプロンプト送信)
- 上表の `/foo-bar`・`/a:b`・`/123` (パターン一致・未定義 → `Unknown command`) および `/設計の話`・`/.x`・`/color/red`・`//` (パターン不一致 → プロンプト) はこの規則と完全に一致する
- 名前が空のケースと判定ロジックは手元に残る 2.1.321 および 2.1.326 でも同一だった (それ以前は未確認)
- changelog の関連記述: 2.1.319 `Fixed slash commands typed after a leading space, tab or newline being sent to Claude as plain text instead of running`、2.1.246 `Fixed prompts beginning with /-- (e.g. Lean doc comments) being rejected as an unknown slash command instead of being sent to Claude`、2.1.132 `Fixed pasting text starting with / silently swallowing the input or triggering an unknown-command reply`。空コマンド名 (`/ `) の扱いに触れた記述はなし

## 実用的な示唆

- 先頭が `/` のままユーザ文を composer に投入すると、コマンド名パターン次第でコマンド実行・エラー・プロンプト送信に分岐し予測不能となる。先頭空白による回避も無効 (実在コマンドは実行され、turn 中は未定義名も届かない)
- 先頭をバッククォートで囲めば、コマンド名の種類を問わずプロンプトとして到達し、transcript の本文も入力そのまま保持されるため照合にも利用できる。ccmsg ではプロンプト先頭 (空白後) の `/` と直後の ASCII 単語文字をバッククォートで囲んで投入する方針を採用した ([DR-0035](../decisions/DR-0035-user-input-via-composer-fill.md) §1)
- 意図的にスラッシュコマンドをユーザ入力として実行したい場合、プラグインからは `$.command.run({ command, args })` を使用する

## 未確認事項

- ゼロ幅文字 (U+200B / U+2060 / U+FEFF) を先頭に置いた場合の挙動。`$.prompt.fill` は端末に描画されないコードポイントを除去する仕様 (型定義記載) のため、fill 経路では残らない見込み
- 先頭バッククォート化した文を turn 実行中に投入した際の挙動 (先頭が空白でないため先頭空白除去の影響は受けない見込み)
- webui 入力欄から daemon を通した E2E の一巡確認
