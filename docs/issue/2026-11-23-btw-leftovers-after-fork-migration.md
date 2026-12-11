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

2026-12-09 に、実環境に残っている実データだけで確認した (daemon と Claude Code には接続していない)。見たもの:

- daemon の `daemon.log` (2026-11-19〜2026-12-09。fork 方式の btw はすべてこの期間に入る): `comment_btw` 12 件 (2026-11-23〜2026-12-07、5 セッション、Claude Code の設定ディレクトリ 2 種)。内訳は `done` 11 件・`canceled` 1 件・`failed` 0 件、model は Fable 10 件・Opus 1 件 (いずれも 1M コンテキスト)
- 各セッションのコメント記録 (`sessions/<sid>.comments.jsonl`) の回答の行 (`author: "btw"`) 12 件
- 各セッションの transcript の `subagents/` のうち meta.json が `agentType: "fork"`・`description: "ccmsg btw"`・`pluginSteered: true` の fork 12 件。fork の最終の応答文のバイト数が `comment_btw_end` の `body_bytes` と 11 件すべてで一致し (残る 1 件は取り消しで本文 0)、開始時刻も `comment_btw` と 0.2 秒以内で並ぶため、1 対 1 に対応付けた
- 各セッションの本体の transcript

項目ごとの判定:

- [x] btw の回答が親への報告ではなく、質問への直接の回答文として返るか
  - 2026-12-09 確認できた: 回答した 11 件すべてで、fork が受けた指示に前置き (`<btw>`) が付き、最終の応答は 1 つの文の塊で、質問した人の言語 (日本語) で質問に直接答える書き出しだった。課題の言い直しの行・英語の報告の体裁は 0 件。見出しを含むものが 1 件あるが、一覧と使い方の説明を求められた答えの本文の節分けで、報告の見出しではない
- [x] fork 内でツール (ファイル読み取り・編集) を利用できるか
  - 2026-12-09 確認できた (1 件): 12 件中 1 件の fork が `Bash` (ディレクトリの一覧) と `Write` (issue のファイルの新規作成) を使い、どちらの tool_result もエラー無しだった。作られたファイルはその後リポジトリに commit されている。他の 11 件は tool を使っていない。`Read`・`Edit` の利用は実データに無く、未観測
- [x] 本体セッションの TL や会話に fork 終了通知が残らないか
  - 2026-12-11 確認できた: kawaz が btw を出したセッションの TL を webui で見て、btw の問答は出て fork の終了の行は出ないこと、リロードしても問答が TL に残ることを確かめた (QUESTIONS BT-C1 b)。同じセッションの新しい btw 2 件でも、本体の transcript に fork の agentId は現れない (調べるコマンド自身の行を除く)
  - 2026-12-09 本体の会話は確認できた・TL の表示は実データでは判定できない: 12 件 (取り消しの 1 件を含む) すべてで、本体の transcript に fork の agentId と起動の toolUseId が 1 度も現れない (`task-notification`・`queue-operation` の行を含む)。fork の実行中の時間帯に本体へ書かれた行は、本体自身の応答と無関係な別セッションからのメッセージの 2 行のみ。本体の transcript に残る `tools-used` の行はセッション累計の tool 名の集合で、fork 固有の行ではない。TL は transcript から描くため残らないはずだが、webui の画面は見ていない。判定するには、btw を 1 件出したセッションを webui で開き、TL に fork の終了の行が無いことを目視する
- [x] 長いセッション (Opus / Fable) で吹き出し足元の usage の cache 書き込みが小さく、`daemon.log` に `comment_btw_cache_miss` が出ないか
  - 2026-12-09 確認できた: `daemon.log` (2026-11-19〜2026-12-09) と `daemon.log.1` に `comment_btw_cache_miss` は 0 件。回答した 11 件の usage (コメント記録の回答の行と `comment_btw_end` で同じ値) は cache 読み込みが 125,395〜467,108 token に対し cache 書き込みが 1,168〜4,655 token。最大の 4,655 は tool を使った 1 件 (複数 request の合計)。Opus は 1 件 (読み込み 398,834・書き込み 1,282) のみ
  - 2026-12-11 追記: `comment_btw_cache_miss` が 1 件出た (Opus、cache 書き込み 418,406 token)。その btw の前の本体の最後の応答は約 14 時間前で、本体の prompt の cache が期限切れだったためと見られる (本体が長く止まっていた後の btw では、fork が本体の cache を使えないのは仕組みどおり)。本体が動いている間の btw (同じセッションのもう 1 件) は cache 書き込み 1,901 token
- [x] 取り消し操作で fork が停止するか
  - 2026-12-09 確認できた (1 件): 取り消しは 12 件中 1 件。`comment_btw_cancel` の 35ms 後に fork の transcript に `[Request interrupted by user]` の行が書かれ、その 27ms 後に `btw_fork_stop` (`why=canceled outcome=stopped`) が記録された。以後 fork の応答の行は無く、meta.json は `finished: true`、回答の行は `canceled`・usage 無し
- [ ] `/compact`・`/clear` 直後の btw が「本体が次に応答した後にもう一度」でブロックされるか
  - 2026-12-09 実データでは判定できない: `failed` の回答は 0 件で、btw のあった 5 セッションの本体の transcript に `compact_boundary` の行も `/compact`・`/clear` の実行も無い。判定するには、隔離したセッションで `/compact` (または `/clear`) の直後、本体が次に応答する前に btw を出し、回答が `failed` で「本体が次に応答した後にもう一度」の文になること、本体が 1 回応答した後の btw が回答されることを確かめる
- [ ] hooks module の再読み込み後、実行中だった fork の終了通知が本体へ流れないか (`$.agent.list()` の `spawnedBy` に依存しており、根拠は型定義のみ)
  - 2026-12-09 実データでは判定できない: 12 件の fork はいずれも 1.2〜19 秒で終わり、その間に該当セッションの module / sidecar の行が `daemon.log` に 1 行も無い (実行中に再読み込みが起きた例が無い)。判定するには、隔離したセッションで tool を何度も使う長い btw を出し、実行中に hooks module を再読み込みして、回答が届くこと、本体の transcript に fork の agentId の `task-notification` が書かれないことを確かめる
- [x] 既存の `<sid>.btw.jsonl` が、該当セッションを開いたときにコメント記録へ移行され、過去の問答が TL に表示されるか
  - 2026-12-11 確認できた: kawaz が旧方式のファイルの残るセッションの 1 つを webui で開き、過去の問答が TL に出ることを確かめた。`daemon.log` に `btw_copy` (btws=3、records=6) が出て、そのセッションの `<sid>.btw.jsonl` は消え、コメント記録に btw の回答の行が 3 件入った (QUESTIONS BT-C1)
  - 2026-12-09 実データでは判定できない: 旧方式の `<sid>.btw.jsonl` は 3 セッションぶん残っている (旧方式の btw は 2026-11-22 の 5 件)。`daemon.log` に `btw_copy` と `btw copy:` の行は 0 件で、3 セッションとも `daemon.log` に最後に現れるのは 2026-11-22 であり、写す処理の入った v0.359.0 の daemon (2026-11-23 起動) はまだどのセッションも読んでいない。判定するには、3 セッションのいずれかを webui で開き、`daemon.log` に `btw_copy` (btws と records の数) が出ること、`<sid>.btw.jsonl` が消えること、TL に過去の問答が質問と回答として出ることを確かめる
