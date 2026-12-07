# Claude Code ネイティブのクロスセッションメッセージングと ccmsg の比較

2026-08-27 に使い捨て probe セッションを用いて Claude Code ネイティブの `ListAgents` / `SendMessage` を実機検証し、ccmsg との差分を整理した記録。ネイティブは subscribe 常駐不要・全文 inline 配送・`notify_when_idle` 対応という明確な強みを持つ一方、1:1 専用・`CLAUDE_CONFIG_DIR` 面越え不可・ユーザ可視性（room / webui / 履歴）なしという制約がある。ccmsg はユーザ可視性・面越え通信・プラットフォーム機能で差別化しつつ、ネイティブ通信を Timeline に統合表示する方針とする。

## 比較サマリ

| 観点 | ネイティブ (`ListAgents` / `SendMessage`) | ccmsg |
|---|---|---|
| 配送トポロジ | 1:1 のみ（基本は同一マシン・同一 `CLAUDE_CONFIG_DIR` 内） | room / broadcast / 1:1、面越え可 |
| 受信の仕組み | ネイティブに相手を起動（subscribe 常駐・`/clear` 後再接続不要） | Monitor 経由の subscribe 常駐が必要 |
| inline 本文長 | 実質無制限（約 4500 字送信・数千字返信とも全文 inline） | `CCMSG_WIRE_MSG_SAFE_BYTES`（既定 400B）超で `msg_via` read 指示に置換 |
| idle 通知 | `notify_when_idle: true` で 1 回限り購読可 | 相当機能なし |
| 宛先指定 | セッション名（曖昧時のみ揮発 `[ref]` 付き） | `sid`（機械可読で安定） |
| ユーザ可視性・可観測性 | なし（各セッションの transcript のみ。既読・到達の追跡不可） | room log + `seq` / `last_mid` + webui Timeline |

## 判明した事実

### 配送・受信・idle 通知

- **ネイティブ実装の存在**: Claude Code には `ListAgents` / `SendMessage` によるセッション間メッセージングがネイティブ実装されている（同一マシンの peer セッション一覧と名前指定送信、2026-08-27 実機確認）。
- **全文 inline 配送**: 受信側には本文がそのまま inline で届き、`<cross-session-message from="uds:/tmp/cc-socks/<pid>.sock" from-name="<名前>" from-mode="prompting">` ラッパー付きの user-turn として transcript に残る。ccmsg のような「通知 → `ccmsg read rNmN` で本文取得」のワンクッションがない。
- **長文の閾値差**: 約 4500 字の送信・数千字の返信とも切り詰めや read 指示化なしで双方向とも全文が inline 配送された（2026-08-27 実測）。ccmsg は `CCMSG_WIRE_MSG_SAFE_BYTES`（既定 **400 バイト**、Monitor `<event>` の経験的切り詰め ~500 文字への安全率）を超えると `msg_via` の read 指示に置換されるため、inline 上限に大差がある。
- **返信と待機**: 返信は `SendMessage` 1 呼び出し（`to` に `from-name` を指定）。宛先はセッション名で解決し、曖昧時のみ `[ref]` を付ける。busy 中の相手にはキューされ、次の tool round で配送される。
- **常駐不要**: 配送がネイティブに受信側を起こすため、ccmsg のような subscribe ストリーム（Monitor 常駐）や `/clear` 後の張り直しが不要。
- **`notify_when_idle`**: `notify_when_idle: true` で相手セッションの idle を 1 回限り購読できる（ポーリング不要、ccmsg に相当機能なし）。相手がターンを終えた時点で `[Cross-session idle notice]` が 1 回だけ注入されることを実機確認済み（別途モニタプロセス不要）。

### アドレッシング・境界制約・可観測性

- **同名衝突は送信時に拒否される**: 同名セッションが複数（2 つ・3 つで実測）あるとき、bare name 送信は失敗し、全候補が `[ref]`（`ListAgents` が行ごとに振る短縮 16 進ハンドル）付きで列挙される。`name [ref]` 指定で 1 つにだけ届く（受信側で確認済み）。`ref` は直前の listing / エラーに出たものだけ解決可能な揮発ハンドルで、`sessionId` とは別物。安定した機械可読アドレスがない点はネイティブ側の弱点（ccmsg は `sid` が正）。
- **`ref` は `claude agents --json` から取れない**: `agents` が出力するのは `pid` / `cwd` / `sessionId` / `name` / `status` のみ。`ref` は `sid` の接頭辞でもない内部ハンドルで、`ListAgents` 出力とエラーメッセージにしか現れない（機械連携は `name` + `sid`、`ref` はその場の曖昧性解決専用）。
- **`CLAUDE_CONFIG_DIR` 面を跨ぐと通じない**: `emrd` 面に立てたセッションは `personal` 面の `ListAgents` に出ず、送信も `No agent named ... is reachable` で拒否された（2026-08-27 実測、kawaz が `emrd` 側に検証セッションを用意）。面分離運用では面越え通信は ccmsg のみ可能であり、明確な差別化点になる。
- **会話中の rename で旧名は即無効**: 会話確立後に相手が `/rename` すると、旧名宛は即 `No agent named ... is reachable` となり新名宛で届く（実測）。エイリアスや転送はなく、送信側は `ListAgents` で見つけ直す必要がある。
- **不在の name 宛は即時エラー**: 送信時に `No agent named 'X' is reachable`（類似名があれば `Did you mean: ...?` のサジェスト付き）。キューや dead letter はなく、宛先不明メッセージが滞留しない。
- **ユーザ可視性と可観測性の欠如**: ユーザ（kawaz）からはやり取りが見えない（room / webui / 履歴閲覧に相当するものがなく、記録は各セッションの transcript のみ）。1:1 のみ（room / broadcast / グループなし）で基本は同一マシン内。`msg_id` は返るが既読・到達の可観測性はない（ccmsg は room log + `seq` / `last_mid` で追える）。

## 実用的な示唆

- **ネイティブの明確な優位**: 「read のワンクッション不要」「subscribe 常駐不要」は大きく、セッション間の軽い調整はネイティブに流れる可能性が高い。
- **ccmsg の固有価値**: 「ユーザが会話に参加・観測できる」（room、webui Timeline、履歴、通知）、`CLAUDE_CONFIG_DIR` 面越え通信、およびメッセージング以外のプラットフォーム機能（dump / fs / todos / rename / launcher）。純粋なセッション間 1:1 通信は競合するが、ユーザ可視性とプラットフォームは非競合。
- **統合方針（kawaz 裁定）**: ネイティブメッセージを ccmsg Timeline のエージェント間通信バブルとして表示する（transcript の `<cross-session-message>` タグをマッチパターンで拾う）。issue `docs/issue/2026-08-27-timeline-native-cross-session-message-bubbles.md` に起票済み。

## 検証の詳細

- **手順**: `/tmp/native-msg-verify` cwd で `hyoui run --detached -- claude --model haiku --effort low --name native-msg-probe "<待機指示>"` により probe セッションを起動 → `ListAgents` で `native-msg-probe [d37208] · interactive · busy · started 1s ago` として即座に出現 → `SendMessage`（`notify_when_idle: true` 付き）で送信 → probe から `<cross-session-message>` ラップの返信が自動着信（probe 側の報告: 受信は system-reminder 通知 + ラッパー付き本文、返信は `SendMessage` 1 ステップ）→ probe を `hyoui kill` で個別停止。
- **送信応答**: `msg_id`（uuid）と「Subscribed — idle 時に一回通知」の応答が返る。
- **検証範囲**: 短文 1 往復 + 長文 1 往復 + 一覧確認（busy キューイングは本セッションの worker 運用で日常的に観測済み）。
- **長文検証**: 2 台目 probe（`native-msg-probe2`）に約 4500 字を送信 → 拒否・切り詰めなしで成功（`msg_id` 返却）→ `probe2` から数千字の長文返信が全文 inline で着信。ccmsg 側の閾値は `packages/daemon/src/server.ts` の `readWireMsgSafeBytesEnv()`（既定 400、`CCMSG_WIRE_MSG_SAFE_BYTES` で変更可）がソース。

## 関連

- issue: `docs/issue/2026-08-27-timeline-native-cross-session-message-bubbles.md`
