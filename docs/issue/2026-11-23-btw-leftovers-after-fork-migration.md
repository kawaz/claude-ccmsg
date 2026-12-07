---
title: btw を module の fork に替えた後に残った小さい後片付け
status: open
category: task
created: 2026-11-23
---

# btw を module の fork に替えた後に残った小さい後片付け

## 概要

v0.352.0〜v0.359.0 で btw の fork を、セッションの hooks module が Claude Code の `$.agent.spawn` で fork を起こす方式へ移行し、旧別プロセス経路を削除した ([DR-0060](../decisions/DR-0060-btw-mode.md))。その際に挙動や protocol の変更を伴うため先送りした細部の後片付けと、実環境での未確認項目をまとめる。

## 残っている後片付け

- **`btw_launch_unavailable` の名称**: `BtwStartReason` に残っている。現在は fork 依頼時の例外でのみ出る値であり、「起動コマンド」の意味は失われている。実態に合う名称へ改める (protocol 変更を伴う)。
- **未使用フィールドの削除**: `UserComment.effort` (`comment_add` は btw の effort を保存するが fork は未使用、FAB も btw 中は effort 選択不可) と `BtwAnswer.tool` (逐次読み取り廃止によりセットされない) を定義および送受信箇所から削除する。
- **`btwTargetOf` の cwd 確認**: 現在はセッションの cwd を `realpath` で確認し、不明なら `session_not_found` で拒否している。`fork.ask` に cwd は不要なため、不要な確認であれば外す。
- **DR-0062 の Status 更新**: 実装段階 1〜5 は完了済み。未決の U と「測ること」の残項目を確認し、Status を更新する。

## 実環境での確認項目 (2026-11-23 時点で未確認)

実物の Claude Code での hooks module 経由 fork は未検証 (モック module のテストと使い捨てセッションでの測定 [2026-11-23-btw-via-agent-fork.md](../findings/2026-11-23-btw-via-agent-fork.md) のみ)。

- [ ] btw の回答が親への報告ではなく、質問への直接の回答文として返るか
- [ ] fork 内でツール (ファイル読み取り・編集) を利用できるか
- [ ] 本体セッションの TL や会話に fork 終了通知が残らないか
- [ ] 長いセッション (Opus / Fable) で吹き出し足元の usage の cache 書き込みが小さく、`daemon.log` に `comment_btw_cache_miss` が出ないか
- [ ] 取り消し操作で fork が停止するか
- [ ] `/compact`・`/clear` 直後の btw が「本体が次に応答した後にもう一度」でブロックされるか
- [ ] hooks module の再読み込み後、実行中だった fork の終了通知が本体へ流れないか (`$.agent.list()` の `spawnedBy` に依存しており、根拠は型定義のみ)
- [ ] 既存の `<sid>.btw.jsonl` が、該当セッションを開いたときにコメント記録へ移行され、過去の問答が TL に表示されるか
