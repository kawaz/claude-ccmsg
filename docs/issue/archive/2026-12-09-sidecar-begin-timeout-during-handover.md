---
title: "sidecar begin が hooks の BEGIN_TIMEOUT_MS (25 秒) で打ち切られると、begin 自身が開始した daemon の入れ替わりで後継を起動する者が居ない"
status: resolved
category: bug
created: 2026-12-09
close_reason: implemented
---

# sidecar begin が hooks の BEGIN_TIMEOUT_MS (25 秒) で打ち切られると、begin 自身が開始した daemon の入れ替わりで後継を起動する者が居ない

## 概要

hooks module はセッションの開始・`/clear`・`/resume` で `ccmsg sidecar begin` を `$.process.run` の `timeoutMs: BEGIN_TIMEOUT_MS` (25 秒、`hooks/session-lifecycle.ts`) で実行する。`sidecar begin` は `ensureDaemon` を通り、稼働中の daemon が古い版 (または別のログイン) であれば `shutdown` を送って入れ替えを開始する。

`ensureDaemon` は旧 daemon の退去を待機する。退去待ち (`waitDaemonGone`、約 6 秒) の後に旧 daemon が終了の処理中であれば、`hello` の拒否 (`daemon_shutting_down`) を受けて旧 daemon の終了まで最長 120 秒待機する ([DR-0002](../../decisions/DR-0002-daemon-supervision.md) §4 の「終了の処理中の `hello` の拒否と待機」)。この待機は 25 秒を超えうる。

begin が待機の途中で打ち切られると、入れ替えを開始した begin 自身が後継の daemon を起動しない。module の中継プロセスは daemon を起動しない (DR-0002 §2) ため、後継の起動は次の CLI の接触 (次のセッションの開始、ユーザの CLI の実行) まで遅れる (コードで確認、未実測)。

## コメントとの不一致

`hooks/session-lifecycle.ts` の `BEGIN_TIMEOUT_MS` のコメントは、予算を「新しい daemon の待機は最大約 10 秒、別の版の daemon を入れ替える場合はその 2 倍」とし、「打ち切られた begin も daemon の起動を残す (detached)」とする。実際の入れ替えは、退去待ち 約 6 秒・終了の処理中の待機 最長 120 秒・起動の後の接続の再試行 約 10 秒からなり、打ち切りが起動の前であれば daemon の起動は残らない。

## 未確認

- `$.process.run` の `timeoutMs` の超過で、子プロセス (`ccmsg sidecar begin`) が終了させられるか (終了させられない場合、begin は待機を続けて後継を起動する)
- 実際の入れ替わりで終了の処理が 25 秒を超える頻度

## 対処の選択肢 (起票時)

- `BEGIN_TIMEOUT_MS` を待機の上限に合わせて延ばす (begin は待たれずに実行されるため、セッションは止まらない)
- begin の打ち切りの後に、後継の起動を別の経路で保証する

## 確認の結果 (2026-12-09、Claude Code 2.1.339)

### 一次資料

plugin-authoring の skill が書き出す型定義 (`types/claude-code.d.ts`) の `ProcessRunInit.timeoutMs` は「How long the child may run before it is killed and the call rejects, in milliseconds; 30 seconds when absent, ten minutes at most.」であり、timeout を超えた子プロセスは終了させられる。

### 観測

実物のセッションと daemon には接続せず、認証情報の無い隔離した `CLAUDE_CONFIG_DIR` の `claude -p` に、観測用の mod を `--plugin-dir` で読み込ませて観測した。mod は `session.start` から `$.process.run` を実行し、子プロセスと孫プロセスが時刻付きでファイルに記録する。

| 子プロセス | `timeoutMs` | 結果 |
|---|---|---|
| sh (SIGTERM で終了)、孫は SIGTERM を無視 | 1000 / 3000 (各 1 回)、await する場合とされない場合 | 呼び出しから約 `timeoutMs` で子に SIGTERM が届いて終了。孫は SIGTERM の約 2 秒後に終了 (SIGKILL と推定)。その直後に `aborted: still running after <timeoutMs>ms` で reject |
| sh (SIGTERM を無視) | 1500 | 子は SIGTERM の約 2 秒後に終了し、reject |
| bun (SIGTERM で終了)、`detached: true` で起動した孫 (別のプロセスグループ、SIGTERM を無視) | 1500 (2 回) | 子は SIGTERM で終了。別のプロセスグループの孫も終了 (1 回目は子の終了の約 0.1 秒後、2 回目は SIGTERM の約 2 秒後) |
| bun (SIGTERM を無視)、上と同じ孫 | 1500 | 子と孫は SIGTERM の約 2 秒後に終了 |
| bun (300 ms で exit 0)、上と同じ孫 | 1500 | resolve (exit 0)。孫は親の終了の後も生存 (ppid 1) |
| sh (4 秒後に exit 0)、`session.start` の hook は await せず return | 8000 | hook の return の後も実行が続き、4 秒後に resolve。その間に後続のイベント (`prompt.submit`) も発火した |
| `true` | 600000 / 600001 / 3600000 | 600000 は resolve。600001 以上は `init.timeoutMs is a whole number of ms, 1 to 600000 (host check)` で reject |

### 結論

- `timeoutMs` を超えると、Claude Code は子プロセスとその配下のプロセスをすべて終了させる。`detached` で別のプロセスグループにした孫も、親が生きている間は対象になる。`bin/ccmsg` は `exec bun run` であり、`sidecar begin` に SIGTERM の handler は無いため、begin は SIGTERM で終了する
- したがって、待機の途中で打ち切られた begin は後継の daemon を起動しない。加えて、起動の後の接続の再試行の途中で打ち切られた場合は、begin が起動した daemon も終了させられる。`BEGIN_TIMEOUT_MS` の旧コメントの「打ち切られた begin も daemon の起動を残す」は誤りだった
- begin は await されずに実行され、hook の return の後も実行が続くため、`timeoutMs` を延ばしてもセッションは止まらない

## 対処

`BEGIN_TIMEOUT_MS` を `timeoutMs` の上限の 600000 (10 分) にした (`hooks/session-lifecycle.ts`)。begin 自身の待機はそれぞれ固有の上限を持ち、最長の経路 (VCS の参照 1 秒、接続と `hello` の 3 回分 (起動の後の接続の再試行 約 10 秒 × 2 と終了の処理中の待機 120 秒)、退去待ち 約 6 秒 × 2) でも約 7 分 12 秒であり、timeout はこれを打ち切らない。timeout は応答の無い daemon で begin が止まった場合の上限としてのみ働く。

begin の打ち切りの後に後継の起動を別の経路で保証する案は採らなかった。module の中継プロセスや終了の処理中の daemon に起動させる案は DR-0002 §2 (daemon を起動するのは CLI の `ensureDaemon` のみ、中継プロセスは起動しない) と矛盾し、begin が待機を別のプロセスに渡して即座に終了する案は、begin の失敗を exit 1 と標準エラーで module のデバッグログへ残す DR-0002 §5 の経路を失うためである。

判断の記録は DR-0002 §4 の「module の `sidecar begin` の timeout」に追加した。テストは `hooks/register.test.ts` の「the begin's timeout covers the longest wait of the begin for a daemon shutting down」で、`packages/cli` の待機の定数から begin の最長の待機を算出し、timeout を超えると reject する engine の代役でこれを満たすことを確認する。

## 未確認

- 実際の入れ替わりで終了の処理が 25 秒を超える頻度 (不具合の発生頻度)
- module の再読み込み (hot reload) の時点で実行中の `$.process.run` の子プロセスが終了させられるか (型定義は `$.process.spawn` について module の unload で子を終了させると書くが、`$.process.run` については記載が無い)
- 実物の `ccmsg sidecar begin` が待機の途中で終了させられる様子は直接観測していない (上の bun の子プロセスで代替した)
