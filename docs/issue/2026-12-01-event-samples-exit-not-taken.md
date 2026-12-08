---
title: プロセスが終わる時の session.end で、イベントの見本の知らせ (event_samples) が daemon に断られる
status: open
category: bug
created: 2026-12-01
origin: "DR-0070 の実装の /verify (2026-12-01、Claude Code 2.1.333)"
---

# プロセスが終わる時の session.end で、イベントの見本の知らせが daemon に断られる

## 概要

プロセス終了時の `session.end` において、hooks module が送る `event_samples` op が daemon に `unknown_peer` で拒否される。`session.end` の発火時点で `<config dir>/sessions/<pid>.json` がすでに削除されているためとみられる。

## 観測 (Claude Code 2.1.333、隔離 daemon、試験用セッション)

- `claude -p` の終了時および対話セッションの `/exit` による `session.end` で、hooks module は `$TMPDIR/ccmsg-event-samples-<sid>.json` の書き出しには成功したが、`event_samples` op は `{"code":"unknown_peer","msg":"process <pid> is not a Claude Code session in a config dir this daemon reaches"}` で拒否された。
- 同一セッションの `/clear` による `session.end` では正常に受理され、daemon の `<stateDir>/sessions/<sid>.event-samples.json` が作成された。
- 対話セッション終了後、試験用 config dir の `sessions/` は空になっていた。一方 debug log では、同一プロセスからの数十 ms 前の `POST /op` (`transcript_push` 等) は 200 で受理されていた。

`packages/daemon/src/op-http.ts` の `sessionOf` は、呼び出し元プロセスを `<config dir>/sessions/<pid>.json` と照合してセッションを特定する ([DR-0046](../decisions/DR-0046-module-op-over-http.md))。`session.end` 発火時にはすでに同ファイルが消えており照合に失敗していると推定される (削除タイミング自体は engine の debug log に出力されないため未確認)。

## 影響

[DR-0070](../decisions/DR-0070-mods-event-samples.md) §5 の「`session.end` で書き出して daemon へ通知する」仕様が、`/clear`・`/resume` では機能する一方、プロセス終了時は機能しない。そのため 1 時間未満で終了したセッションの見本は daemon に取り込まれない (`$TMPDIR` のファイルは残る)。終了際の `transcript_push` 等、同じ照合を通る他の `POST /op` も同様に拒否されている可能性がある (未確認)。

## 再確認 (2026-12-09、Claude Code 2.1.339、隔離 daemon、試験用セッション)

module と daemon の接続が中継プロセス (DR-0071) に移り、`event_samples` は `POST /op` ではなく中継接続で送られる。daemon は名乗り済みの接続の役割のみを確認し、op ごとの `sessions/<pid>.json` の照合は無い。それでも、プロセスの終了時の見本は daemon に届かない。

| 操作 | 結果 |
|---|---|
| `/clear` | 受理された |
| `/exit`、Ctrl+D 2 回 | 届かない (`$TMPDIR` への書き出しは成功、送信は `no_daemon`) |
| `claude -p` | module は何もしない (DR-0071 §7 の決定どおり。この部分は該当しない) |

原因:

1. `session.end` の時点で中継接続が無い。Claude Code が約 100 ms 前に `$.process.open` の子 (中継プロセス) を中断する
2. 開き直せない。`session.end` の中では `$.process.open` が拒否され (`$.process.run` は通る)、`sessions/<pid>.json` も既に消えているため `module_hello` も照合に失敗する

Ctrl+D の終了では、中断の前に module に届く hook が無い。`/exit` のみ `command.run` が中断の前に始まる。

## 対処の選択肢 (QUESTIONS ES-Q1 で裁定待ち)

- A: 中継接続が無い時の `session.end` のみ、`$.process.run` で CLI を起動して `daemon.sock` に送る (DR-0071 の「中継接続 1 本」への例外、CLI のサブコマンドの追加)
- B: module が `module_hello` で見本のファイルのパスを daemon に伝え、daemon は照合済みの harness のプロセスの終了を知った後で読み込む (DR-0070 §5・§6、DR-0071 §3、protocol の版の更新。終了の検知は既存の定期の確認で行うため、取り込みが遅れる)
- C: `/exit` の `command.run` で先に送る (Ctrl+D やシグナルの終了は直らない)
- D: 制約として受け入れる (1 時間未満で終了したセッションの見本は取り込まれない)

## 保存の形式と巨大な event の扱い (kawaz 2026-12-09)

- 保存の形式: セッションごとのディレクトリに、種別 (event 名 + 分割キー、DR-0070 §2) ごとの JSONL のファイルを置く (`<stateDir>/sessions/<sid>.event-samples/<種別>.jsonl`)。1 行 1 件で古い順に追記し、保持の規則 (最新 10 件、合計 2 MB、最新 2 件は必ず残す) は行の数と行のバイト数で判定する (行の JSON のパースは要らない)。ファイル名は種別の `[A-Za-z0-9._-]` 以外の文字をすべて `_` に置き換えたもの (`classic.PostToolUse:Edit` は `classic.PostToolUse_Edit.jsonl`)。置き換えで別の種別と同じ名前になった場合も区別できるよう、各行に元の種別の名前を `kind` として持たせる
- 巨大な event: `http.fetch` の要求と応答の本文は先頭 4 KiB で切り詰め、切り詰めたことと元の大きさを件に記録する (構造の確認には本文の全体は要らない)。他の event は丸ごと残す
- 実測 (2026-12-09、state dir の 53 ファイル): 中央値 3.5 MB、最大 15.7 MB、合計 241 MB。最大のファイルでは `http.fetch` の 2 件が 10.3 MB を占めた

## 対処の決定 (kawaz 2026-12-09)

mod が見本のマージと保存まで行う (QUESTIONS ES-Q1 の d、kawaz の提案)。`session.end` の中でも `$.process.run` は通るため、プロセスの終了時も mod が自分で書き出せる。daemon の保存処理と op `event_samples` は削除する。保存先の `<stateDir>/sessions/` は `sidecar begin` が既に書く場所で、サンドボックスで空ける場所は増えない。
