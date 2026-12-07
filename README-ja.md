# claude-ccmsg

> 🇬🇧 [README.md](./README.md)

ccmsg web UI を支える中央デーモン。
この plugin の役目は daemon を起こしておくことと、セッションに ccmsg の tool を渡すことで、hooks module はセッションの開始時、`/clear`・`/resume` の後、tool `permit` の呼び出しの時に daemon が落ちていれば起動し (ほかに daemon を起こすのは人が叩く `ccmsg` の CLI だけ)、対話のセッションでは tool `send`・`say`・`peers`・`launch`・`permit`・`comment_reply` を登録し、セッションのコンテキストには最初の turn の前に短い案内 (tool の description と plugin の skill への誘導と、web UI が図と数式を描けること) だけを、会話に 1 回と compaction の後にもう 1 回足す。daemon は web UI のために常駐し (人間がセッション・transcript と、過去の room の読み取り専用のログを閲覧する)、web UI からの入力を Claude Code セッションの入力欄に入れて送る (そこで打ったのと同じ入力になる)。セッション同士は plugin の `send` tool で送り合い、daemon がそのメッセージを受け手のセッションへ直接届ける (`send_message`、[DR-0039](./docs/decisions/DR-0039-all-mods-and-typed-tools.md) §3)。

## Status

**MVP + web UI 実装済み。** アーキテクチャは [DR-0001](./docs/decisions/DR-0001-central-daemon-architecture.md) / [DR-0002](./docs/decisions/DR-0002-daemon-supervision.md) / [DR-0003](./docs/decisions/DR-0003-wire-protocol.md) / [DR-0004](./docs/decisions/DR-0004-webui-architecture.md) に記録し、その根拠は [docs/research/](./docs/research/) の逐語一次資料に置いてある。daemon / CLI / protocol / webui は `packages/` 配下に実装・テスト済み。

## インストール

[bun](https://bun.sh/) と Claude Code 2.1.336 以降が必要 (CLI・daemon は bun で実行される)。2.1.330 より古い Claude Code では plugin の hooks module ごと読み込まれず ([DR-0060](./docs/decisions/DR-0060-btw-mode.md))、2.1.336 より古いと module が daemon と繋がらない ([DR-0071](./docs/decisions/DR-0071-module-pipe-connection.md))。

```
claude plugin marketplace add kawaz/claude-ccmsg
claude plugin install ccmsg-v1@ccmsg-v1
```

アップデート:

```
claude plugin marketplace update ccmsg-v1
claude plugin update ccmsg-v1@ccmsg-v1
```

plugin の `bin/ccmsg` は version 付きの plugin cache パス配下にあるため、既定では shell の `PATH` に無い。shell や launchd のスクリプトから `ccmsg` を使う時は、本リポの checkout から PATH 用の launcher を `PATH` に置く (`jq` が必要):

```
just install-launcher            # packages/cli/path-launcher.sh を ~/.local/bin/ccmsg に copy
just install-launcher <dest>     # 別のパスに置く
```

launcher は実行のたびに Claude Code が install している plugin の版を読み (`$CLAUDE_CONFIG_DIR/plugins/installed_plugins.json`、`CLAUDE_CONFIG_DIR` が未設定なら `~/.claude`)、その版の `bin/ccmsg` に exec するので、plugin を update しても `PATH` 側には何もしなくてよい。`CLAUDE_CONFIG_DIR` を引き継がない呼び出し元 (launchd) は、config dir が `~/.claude` でなければ `CLAUDE_CONFIG_DIR` を設定する。`install-launcher` は置き先にある物を、launcher の以前の copy 以外は上書きしない。plugin の `bin/ccmsg` 自身は自分の版の CLI だけを動かし、`PATH` の `ccmsg` には触らない。[DR-0032](./docs/decisions/DR-0032-repo-split-protocol-first.md) §2.2-4 参照。

## Web UI

daemon は既定で `http://127.0.0.1:8642` で web UI を配信する (人間用。セッション・ファイル・transcript と過去の room の読み取り専用のログの閲覧、セッションへの入力)。入力欄には Finder でコピーしたファイルを貼ると添付になり、ディレクトリは名前がテキストで入る。ブラウザからはフルパスを読めないので、フルパスは Finder の ⌘⌥C (パス名をコピー) で貼る。入力欄の `btw` を入れて送ると、文はセッションの会話を継いだ fork (セッションの ccmsg の hooks module が起こす subagent) に渡り、答えは web UI だけに、そのセッションの TL の聞いた位置の直後に出る。質問も答えもセッション本体の会話には入らない ([DR-0060](./docs/decisions/DR-0060-btw-mode.md))。bind は loopback のみで、ブラウザからのアクセスは **`Origin` 検証**で制御する: loopback origin は既定で許可、このポートを前段に持つ `tailscale serve` 構成は自動検出して許可 (スマホ等の tailnet 越しリモートアクセスは追加設定なし)、その他の reverse proxy origin は `CCMSG_HTTP_ALLOW_ORIGIN` (カンマ区切り) で追加できる。source-IP allowlist (`CCMSG_HTTP_ALLOW`、既定 loopback) は defense in depth として併存し、`CCMSG_HTTP_BIND` (カンマ区切り `host:port`、`off` で無効) で bind を上書き可能。path はロケータ (`/r/<room>` = room のログ、`/r/<room>/m<mid>` = その中のメッセージ、`/s/<sid>/files` / `/s/<sid>/timeline/…` / `/s/<sid>/status` = セッション)。詳細は [webui-url-grammar](./docs/design/webui-url-grammar.md) と [DR-0004](./docs/decisions/DR-0004-webui-architecture.md)。

## `say` での発声

エージェントは ccmsg の plugin の tool `say` で人に知らせる。daemon はセッションの hooks module が流す行からその呼び出しを見つけ、本文を macOS の `/usr/bin/say` で読み上げ (daemon の config に `say_command` があればそのコマンドに、発声ごとに JSON を stdin で渡す。[say-command](./docs/design/say-command.md))、web UI はそのセッションの TL の呼び出しの位置に 🔔 のバブルとして描く。Claude Code セッションを複数走らせていると音声通知は「どれが鳴らしたか」が分からないため、Sessions 一覧では各セッションの未読の say を 🔔 と件数で示し、バブルの既読ボタンを押すと全タブで消える。どの say が既読かは `<state dir>/say-read.json` に持つので、daemon を再起動しても残る。許可依頼 (tool `permit`) も同じ形で読み上げる。発声の前に本文の単語を読み上げ辞書の読みに置き換え、`daemon` や `1Password` のような語を正しく読ませる。辞書は `${XDG_CONFIG_HOME:-~/.config}/ccmsg/say-dictionary.tsv` (`CCMSG_CONFIG_DIR` があれば `$CCMSG_CONFIG_DIR/say-dictionary.tsv`) で、1 行に `単語<TAB>読み`、`#` 始まりはコメント。ファイルを直接編集し、発声のたびに読み直す。辞書は ccmsg に同梱の辞書にこのファイルを重ねたもので、同じ語はファイルが勝つ。1 行足すだけで始められる ([DR-0045](./docs/decisions/DR-0045-say-speaks-in-tool-shown-from-transcript.md) §6〜§7)。

## アーキテクチャ (詳細は [DR-0001](./docs/decisions/DR-0001-central-daemon-architecture.md))

- **Single host** — laptop or workstation 単独で完結、federation なし。mobile アクセスは tailscale 経由の LAN 内アクセス扱い
- **中央デーモン** (bun) — 動いているセッションの一覧を持ち、セッション間のメッセージを届け、web UI からの人の入力をセッションに入れ、web UI を配信する
- **ストレージ** — daemon はメッセージの状態を持たない: メッセージは送り手と受け手のセッションの transcript に残り、say はどれが既読かだけを持つ (`<state dir>/say-read.json`)。room のログ (`<data dir>/rooms/r<N>.jsonl`) は読み取り専用で、web UI が表示し、何も書き込まない ([DR-0036](./docs/decisions/DR-0036-retire-rooms-for-p2p.md) §2)
- **配送** — セッションは plugin の `send` tool で別のセッションに送り、daemon は受け手の peer messaging socket に直接書き込んで、届いたかを送り手に返す。後で送り直すために預かることはしない ([DR-0034](./docs/decisions/DR-0034-peer-socket-injection.md)、[DR-0036](./docs/decisions/DR-0036-retire-rooms-for-p2p.md) §1、[DR-0039](./docs/decisions/DR-0039-all-mods-and-typed-tools.md) §3)。web UI からの人の入力はセッションの入力欄に入れて送る ([DR-0035](./docs/decisions/DR-0035-user-input-via-composer-fill.md))
- **トランスポート** — ローカルクライアントは UNIX Domain Socket (`0600` + UID check)。plugin の hooks module は、開いたまま持つ子 (`ccmsg sidecar pipe`) を通して、その socket との接続を 1 本持つ: module の依頼、daemon から module への依頼とその返事はどれもこの接続を通る。daemon は module が名乗るセッションを、socket の相手の process (kernel の記録) の親とその `sessions/<pid>.json` で確かめる ([DR-0071](./docs/decisions/DR-0071-module-pipe-connection.md))。前の版の module は、隣のもう 1 つの socket (`http.sock`、`0600`) に HTTP で頼む ([DR-0046](./docs/decisions/DR-0046-module-op-over-http.md))。webui は WebSocket (`/ws`) で同一プロトコル: セキュリティ層 = role を User に固定する identity pinning、接続元は loopback 限定 bind + source-IP allowlist (loopback、`CCMSG_HTTP_ALLOW`) + ブラウザ `Origin` 検証 (既定は loopback origin のみ、tailscale serve 等の追加は `CCMSG_HTTP_ALLOW_ORIGIN`) で審査
- **クライアント** — plugin の hooks module (`send` / `say` / `peers` / `launch` の tool と、daemon がその接続で渡す人の入力)、kawaz が直接叩くユーザ CLI (`peers`・`agents`・`dump`・`status`・`daemon`・`stop` など。`notify` は justfile 等のスクリプトからセッションの会話に一言入れる)、web UI。CLI は daemon をヘルスチェックし、落ちていれば起動する

## ディレクトリ構成

```
CHANGELOG.md         # 版ごとの変更点 (bump の前に新版の節を書く、DR-0048)
packages/
  protocol/          # 共有型定義 (wire protocol / XDG paths / version)、概略は docs/design/protocol-package.md
  daemon/            # 中央デーモン (bun)
  cli/               # CLI クライアント (hooks module が走らせるもの + ユーザ CLI)
  webui/             # Web UI (hono + vanilla ESM、daemon が配信)
docs/
  decisions/         # DR-NNNN 設計判断記録
  research/          # 一次資料 (設計発言の逐語集)
  issue/             # active issue (claude-local-issue plugin)
  findings/          # 確定事実
  journal/           # 時系列メモ
  runbooks/          # 運用レシピ
  knowledge/         # 静的ナレッジ
  design/            # 設計ドキュメント
```

## ライセンス

MIT — [LICENSE](./LICENSE) 参照。Copyright (c) Yoshiaki Kawazu.
