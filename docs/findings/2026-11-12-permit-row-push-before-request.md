# `permit` 呼び出し行の push は op `permit_request` より先に daemon へ届く

- Date: 2026-11-12
- 対象: Claude Code 2.1.322、ccmsg v0.258.0 作業コピー
- 動機: 許可依頼読み上げの起点を op `permit_request` 受信時から、module が push する `permit` 呼び出し（`tool_use`）行へ移す（DR-0040 §6）。発声コマンドに依頼バブルを開く URL（行 uuid 位置）を渡すためである。行 push が tool 実行（handler が起動する `ccmsg sidecar permit` → op `permit_request`）より遅れるなら読み上げが遅延するため、到達順と時間差を計測した
- 方法:
  - 隔離 daemon（作業コピーの `packages/daemon/src/index.ts --foreground`、`CCMSG_STATE_DIR` / `CCMSG_CONFIG_DIR` / `CCMSG_DATA_DIR` / `HOME` / `TMPDIR` を一時ディレクトリ、`CCMSG_CLAUDE_CONFIG_DIRS` に試験用 config home のみ指定）。config の `say_command` は stdin の JSON を時刻（ms）付きでファイル追記するだけのスクリプト（音声出力なし）
  - daemon の `transcript_push` に、受信行ごとの uuid と `tool_use` 名・id を `daemon.log` へ出力する一時計装を追加（計測後に削除）。`daemon.log` の時刻は書き込み時点
  - 試験セッション `🤖ccmsg-verify-permit-push-order`: 一時 config home（`.claude.json` に onboarding 済み・ダミー鍵承認・作業ディレクトリ trust）、`env -i`、専用ソケット tmux 内の対話セッション、`--plugin-dir <作業コピー> --permission-mode default --model haiku --debug-file <一時ファイル>`。ccmsg tool は対話セッションでのみ登録される（`-p` では `No such tool available`）
  - モデルは Messages API モック（`ANTHROPIC_BASE_URL`）。prompt に `PERMITPROBE` があり結果未返却のリクエストには text block（`asking`）と `mcp__ccmsg-v1__permit` の `tool_use`（`{ blocked, voice, intents }`）を返し、それ以外は `done` で `end_turn`
  - 1 回ごとに `/clear` で新規セッションにし、計 4 回計測した

## 結果

時刻は `daemon.log` と Claude Code の debug log（同一ホスト時計）。値は push を 0 とした相対 ms。

| 回 | push（permit 行） | `$.process.run`（`ccmsg sidecar permit`）起動 | `permit_request` | 発声コマンド起動（op 後、旧起点） |
|---|---|---|---|---|
| 1 | 0 | +25 | +93 | +474 |
| 2 | 0 | −2 | +69 | +83 |
| 3 | 0 | −2 | +66 | +79 |
| 4 | 0 | −2 | +69 | +83 |

- 4 回すべてで、`permit` 呼び出し行の push が op `permit_request` より 66〜93 ms 先に daemon へ到達した。push は handler が `ccmsg sidecar permit` を起動するのとほぼ同時（±25 ms）であり、op は CLI 起動と接続の分だけ遅れる
- push された行はいずれも `fresh`（relay がファイル未読の行）であり読み上げ対象になった（4/4）
- push 行の uuid は transcript jsonl 内の該当行 uuid と一致した（2 回照合）。webui は依頼バブルをこの uuid 位置で選択する（`toolUseRowUuid`）
- assistant の text と `tool_use` は別行（別 uuid）で push され、`tool_use` 行は text 行の後に届く
- 1 回目の発声コマンド起動が遅いのは、セッション初回発声で辞書読み込みや bun 起動が重なったためと見られる（未検証）

## 未検証

- subagent / teammate による `permit` 呼び出し行（module が拒否する）の push 順（読み上げ対象外のため順序は影響しない）
- 先行 push の応答待ちで後続行が滞留している場合（同一 turn に行が多い時）の時間差（module は push を直列化し待機中の行を次回へまとめる、DR-0045 §2）
- 実モデル（stream 速度がモックと異なる）での時間差
