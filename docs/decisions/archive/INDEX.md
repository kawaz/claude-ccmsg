# 退避した Decision Records

後続の DR に全面置換された設計判断。各ファイルの `Status: Superseded by DR-NNNN` を正本とし、現行文書からは原則として本ディレクトリではなく置き換え先の DR を参照する。

| DR | 概要 | 置き換え先 |
| --- | --- | --- |
| [DR-0006](DR-0006-id-scheme-v2.md) | ID 体系 v2 (room の member id を `u` / `a` 名前空間に分離) | [DR-0076](../DR-0076-remove-room-code.md) |
| [DR-0011](DR-0011-to-delivery-filter.md) | room メッセージの `to` 配信フィルタとドラッグ＆ドロップ招待 | [DR-0036](../DR-0036-retire-rooms-for-p2p.md) §2 |
| [DR-0012](DR-0012-room-archive-and-kick.md) | room のアーカイブと admin によるメンバー強制退出（kick） | [DR-0036](../DR-0036-retire-rooms-for-p2p.md) §2 |
| [DR-0013](DR-0013-broadcast-room.md) | 全セッション自動参加の broadcast room | [DR-0036](../DR-0036-retire-rooms-for-p2p.md) §2 |
| [DR-0014](DR-0014-1on1-room-and-reply-via.md) | ユーザとセッションの 1on1 room と返信経路指定（`reply_via`） | [DR-0035](../DR-0035-user-input-via-composer-fill.md) §2 / [DR-0036](../DR-0036-retire-rooms-for-p2p.md) §2 |
| [DR-0016](DR-0016-storage-event-seq.md) | room 全イベント横断の連番 `seq`（再接続カーソル） | [DR-0036](../DR-0036-retire-rooms-for-p2p.md) §2 |
| [DR-0017](DR-0017-reply-command.md) | daemon 組み立てによる room 返信コマンド `ccmsg reply rNmM` | [DR-0036](../DR-0036-retire-rooms-for-p2p.md) §1 / §2 |
| [DR-0037](DR-0037-agent-messages-ride-sendmessage.md) | `SendMessage` 経由の `ccmsg:` 横取り配送 | [DR-0039](../DR-0039-all-mods-and-typed-tools.md) §3 / §4 |
| [DR-0042](DR-0042-say-reading-dictionary.md) | CLI 側での `say` 読み上げ辞書適用 | [DR-0045](../DR-0045-say-speaks-in-tool-shown-from-transcript.md) §6 |
| [DR-0064](DR-0064-btw-through-launch-command.md) | 起動コマンドの `-p` 起動による `btw` fork 実行 | [DR-0060](../DR-0060-btw-mode.md) §2 |
