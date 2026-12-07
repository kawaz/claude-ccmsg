# direct-delivery-migration: メッセージ配送を subscribe 常駐から単体 ccmsg の peer socket 注入へ移行

- Date: 2026-09-26

## 概要

Claude Code の Monitor tool から `persistent` オプションが廃止され、`ccmsg subscribe` を Monitor で常駐させてメッセージを受信する経路が使えなくなった。代替として、単体 ccmsg (別リポ) が Claude Code の peer messaging socket (`<config home>/sessions/<pid>.json` の `messagingSocketPath`) へ auth フレームと user フレームを直接書き込む配送経路へ移行した。この方式は受け手側の常駐プロセスを不要とし、配送内容がそのまま Claude Code の transcript に残る。

## ハマり所と解決策

### 配送形式が subscribe の `<task-notification><event>` と異なる

- **現象**: 単体 ccmsg 経由の受信は、`type:"user"` 行 (`isMeta:true`, `promptSource:"system"`, `origin.kind:"peer"`) の文字列 `content` に `<cross-session-message ccmsg-mid=… ccmsg-from=…>` 封筒として載る。TL (transcript viewer) と daemon (`session-user-input` / `session-dump`) はこれを room 経由なしでそのまま解釈・描画する必要がある。
- **原因**: 配送経路の変更に伴い、受信側の照合パターンも刷新が必要になった。
- **解決**: 照合パターンを `packages/protocol/src/ccmsg-direct-transcript.ts` の 1 モジュールに集約し、webui と daemon の双方から参照する構造にした (change id `vxovmvlkppkv`)。封筒仕様の正本は [DR-0027](../decisions/DR-0027-tl-ccmsg-canonical-lookup.md) §6 Addendum (2026-09-26)。

### daemon が接続断をセッション終了と誤認する

- **現象**: 常駐前提が崩れ、セッション側の接続断と実際のセッション終了を区別する必要が生じた。
- **原因**: 旧経路では接続の有無が生存と同義だったが、新経路では受け手が常駐しないため接続断が通常動作となる。
- **解決**: 接続の有無を生存判定に使わない設計へ改め、切断ではエントリを削除せず `session_kill` の終了確認時のみ忘却するようにした (change id `pyzsnznxrltq`)。

### hooks / SKILL の案内が旧経路のまま

- **現象**: `hooks/session-start.ts` と `SKILL.md` に「`subscribe` を常駐させて Monitor で受ける」前提の案内と検査が残っていた。
- **解決**: 送受信案内を peer 注入経路へ更新し、`subscribe` 常駐の案内・検査を削除した (change id `ollsvxmwzvzs`)。併せて `say` shim を launcher 絶対パス埋め込みへ変更し、`SessionStart` で daemon 自体も起動するようにした (change id `ptuxutxrpwwz`)。

### `hooks/session-start.ts` の doc comment のジョブ数ずれ

- **現象**: 冒頭コメントが `"Three jobs:"` のまま項目が (a)〜(d) の 4 件へ増えていた。
- **解決**: `"Four jobs:"` に修正した。

## 議論の要点

単体 ccmsg 経由の送受信と PushNotification の TL / daemon 反映は、Bash `tool_use` の command 文字列パターンマッチ (`ccmsg post|reply|notify` の検出) と `tool_result` 形状 (`{}` / `{"delivered":…}` は送信済み、`{"ok":…}` は room CLI 応答のため対象外) に依存する設計とした。DR-0027 §4 Addendum で「パターンマッチは壊れやすい」と振り返った経緯を踏まえ、照合ロジックを 1 モジュールへ集約し、形式変更時の修正箇所を局所化する構造で同じ轍を避けた。

## 続報 (2026-09-28)

- `u1` の webui 投稿 (= room msg 一般) を宛先セッションへ届ける注入を daemon 本体に実装した (change id `qwyqnpovmmtp` / `sqmvystxqsyz`)。`deliver` / `deliverNewRoom` が結果を待たずに `peer-inject.ts` の `PeerInjector` を呼び、成否はログにのみ記録する (`subscribe` 配信とは独立して並行動作)。詳細は [DR-0034](../decisions/DR-0034-peer-socket-injection.md)。
- `say` shim と `bin/say` は復旧せず削除する方針に変更した (change id `vuwqmxlv`)。音声通知が Claude Code の PushNotification を別 plugin の hook で扱う形へ統一されたため。既存の `~/.local/bin/say` 旧 shim は不要であり、ユーザ側で削除対象となる。

## 次にやること

- [ ] daemon 再起動まで、`session_kill` されずに終了したセッションが一覧に残り続ける問題への対処

## 関連

- [DR-0027-tl-ccmsg-canonical-lookup.md](../decisions/DR-0027-tl-ccmsg-canonical-lookup.md) §6 Addendum 2026-09-26 (受信封筒の正本)
- [DR-0034-peer-socket-injection.md](../decisions/DR-0034-peer-socket-injection.md) (daemon 自身の注入の正本)
- change id: `ollsvxmwzvzs` / `ptuxutxrpwwz` / `pyzsnznxrltq` / `vxovmvlkppkv` / `qwyqnpovmmtp` / `sqmvystxqsyz` / `vuwqmxlv`
