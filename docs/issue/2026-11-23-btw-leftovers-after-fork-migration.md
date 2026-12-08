---
title: btw を module の fork に替えた後に残った小さい後片付け
status: open
category: task
created: 2026-11-23
---

# btw を module の fork に替えた後に残った小さい後片付け

## 概要

v0.352.0〜v0.359.0 で btw の fork を、セッションの hooks module が Claude Code の `$.agent.spawn` で fork を起こす方式へ移行し、旧別プロセス経路を削除した ([DR-0060](../decisions/DR-0060-btw-mode.md))。その際に挙動や protocol の変更を伴うため先送りした細部の後片付けと、実環境での未確認項目をまとめる。

## 後片付け (2026-12-09 に消化済み)

- [x] **`btw_launch_unavailable` の名称**: `BtwStartReason` の値を `btw_start_failed` に改めた。fork の依頼の開始 (daemon の `startBtw`) が例外で終わった時にのみ出る値であり、`BtwStartReason`・daemon の `#startBtw` の名に合わせた。daemon の `startBtw` は断る時に reject する形に統一した (`BtwStart` は開始した fork のみを表す)
- [x] **未使用フィールドの削除**: `UserComment.effort` と `comment_add` / `comment_update` の `effort`、`BtwAnswer.tool` を protocol・daemon・webui から削除した。rg で、webui の `commentAdd` の呼び出し元 (FAB とコメントのフォーム) は effort を渡しておらず、daemon は `tool` を設定していない (保存時に落とす処理と、実行中の行の表示のみがあった) ことを確認した。保存済みの記録や古い webui の要求に残る `effort` / `tool` は、未知の field として落として読む (protocol と daemon のテストで固定)
- [x] **`btwTargetOf` の cwd 確認**: 外した。`askBtwFork` が `fork.ask` に渡す引数は `key` と `prompt` のみで、run の選択は `runs.liveOf(sid)` によるため cwd を使わない。live な run が無いセッションは回答が `failed` (`no_module` / `session_changed`) になる。これにより `BtwStartReason` の `session_not_found` は出なくなったため削除した。保存済みの記録の `send_error` にこの版が知らない語 (削除・改名した語を含む) があっても、行を捨てず `send_error` 無しとして読む
- [x] **DR-0062 の Status 更新**: 段階 1〜6 の実装済み、U3・U7・U8 の仮実装、U5・U11 の未決、「測ること」4・5 の未測定の範囲を Status に記した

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
