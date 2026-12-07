# daemon の transcript relay が `gave up waiting` を出す原因と webui TL 未更新の調査

- Date: 2026-11-05
- 対象: Claude Code 2.1.318、ccmsg v0.212.0（daemon と module）
- 動機: kawaz 2026-11-05 の報告。module 付きセッションの Timeline で、新しい prompt も応答も別 URL へ移って戻るか reload するまで表示されない。実 daemon の `daemon.log` には 11-05 05:40 までに 5 セッション計 67 回の `transcript relay: gave up waiting sid=<sid> rows=N after 5000ms` が出ていた（push で受けた uuid の行が 5 秒待っても jsonl に現れない）
- 方法:
  - 実データ: 実 daemon の `daemon.log` と `trace.jsonl`（読み取り専用）を、gave up したセッションの jsonl と突き合わせた
  - 再現: 作業コピーの daemon を隔離起動し（verify skill の手順）、`transcript_push` 受信口で受けた行の `uuid` / `door` / `message` 先頭と、gave up ログに待った uuid を出力する一時的な計装を入れた（確認後に戻した）。試験セッションは以下の 2 種:
    - 隔離 config home + Messages API モック（reference `claude-mods/lab-setup`）。モックは prompt 内の印に応じて、block 間に 0.5 秒間隔の delta を 16 回（約 8 秒）挟んだ応答を返す。settings の hook に出力ありの PreToolUse / PostToolUse / UserPromptSubmit と、出力なしの PreToolUse / Stop を配置した
    - 実 config home（信頼済み cwd プール）+ 実モデル（sonnet、auto mode）。インストール済みの ccmsg / ccmsg-v1 は `--settings` で無効化し、`--plugin-dir` で作業コピーの module を読み込んだ
  - jsonl への各行の書き込み時刻は `fs.watch` で観測した

## 判明した事実

### 1. append と書き込みのタイミング（gave up の原因）

Claude Code は assistant 応答（1 つの API response）の content block を、block 完了ごとに `session.append` へ流す。一方、jsonl への書き込みは response の stream 終了時にその response の全行をまとめて行う。

| 応答の形（モック） | 先の block の append | その行の書き込み | gave up した uuid |
|---|---|---|---|
| thinking → 8 秒かけて stream する text | 05:56:17.917 (thinking) | 05:56:26.058（後の text と同時） | thinking の行 |
| 短い text → 8 秒かけて stream する text | 05:56:43.8 頃（先の text） | 05:56:51.988（後の text と同時） | 先の text の行 |
| 短い text → 8 秒かけて入力を stream する tool_use | 05:56:57.920 (text) | 05:57:04.597（tool_use と同時） | text の行 |

- 応答の最終 block は完了（= stream 終了）とほぼ同時に append・書き込みされるため待たない
- 段階 0 の観測（[2026-10-28-session-append-vs-jsonl](2026-10-28-session-append-vs-jsonl.md) §3「200 ms 後には全部」）では、モックが応答を一括返却していて block 間に時間差がなかったためこの現象が現れなかった
- 即時応答、出力ありの hook（`hook_success` / `hook_additional_context`）、実 config + 実モデルの短い turn（thinking + Bash + text）では、push された uuid が全件 jsonl に存在し gave up は 0 件だった

### 2. 実データとの一致

個人面セッション 69e680c7（opus、effort high）の 1 例:

| 時刻 | 出来事 |
|---|---|
| 01:05:14.085 | thinking 行の `timestamp`（= append 時刻） |
| 01:05:19.110 | `gave up waiting ... rows=1`（= push + 5.03 秒） |
| 01:05:23.105 | 同一 response の text 行の `timestamp` |
| 01:05:23.289 | daemon の `transcript_read`（offset 2431776 → 2446009、4 行）。thinking 行はここで初めて読まれた |

gave up の 4.9〜5.3 秒前に `timestamp` を持つ assistant 行の内訳（11-05、4 セッション）:

| sid | gave up | thinking | tool_use | text |
|---|---|---|---|---|
| 69e680c7 | 23 | 19/75 | 5/114 | 0/25 |
| 05aa030f | 16 | 3/20 | 10/72 | 3/14 |
| 7ab56c6d | 16 | 8/26 | 8/66 | 0/21 |
| 1989c09d | 11 | 8/25 | 1/55 | 3/26 |

gave up 直前には後続 block が続く行（thinking、並列 tool_use の先行分）が多い。

### 3. gave up 後の行の扱い

- gave up は待機を打ち切るだけで行を破棄しない。response の最終 block の push を契機に daemon が続きを読み取り、先行 block の行もまとめて relay される（§2 の 01:05:23.289 の read）
- したがって行が webui へ届くタイミングはファイル書き込み時点（response 終了時）と一致する。隔離環境の playwright でも、§1 の 3 パターンの応答を TL を開いたまま流し、全件 reload なしで表示された

### 4. TL がライブ更新されない件（原因は未特定）

隔離環境で TL を開いたまま新規 prompt を投入し、reload なしで prompt と応答が表示されるか確認した。

| 条件 | 結果 |
|---|---|
| 単純な turn / §1 の 3 パターンの応答 | 表示された |
| 行位置 URL（`/s/<sid>/timeline/<uuid>`）で開いた TL | 表示された |
| 別セッションへ SPA 遷移して戻った後 | 表示された |
| 隔離 daemon を再起動した後（module と webui が再接続した後） | 表示された |
| 58 MB の transcript を resume したセッションで older を 3 回読んだ後 | 表示された |
| 同セッションで turn の stream 中に older を連続押下した後 | 表示された |

実 daemon の trace から分かったこと:

- 購読タブが存在する間、daemon は読み取った全行を連続した byte 範囲で送信していた（7ab56c6d / 69e680c7 / 1989c09d の 11-05 の `wire_write` に購読中の欠落なし。欠落は購読者不在の区間のみ）
- 7ab56c6d では 05:27:44〜05:28:45 に `transcript_read` が 13 回発生しているにもかかわらず `wire_write` が 0 件（購読者 0）だった。該当 webui 接続（c20）は閉じておらず、05:29:50 に kawaz がその TL を reload した（`GET /s/7ab56c6d…/timeline/<uuid>`、`nav=reload`）。reload 後の 05:35 の 4 回の read でも `wire_write` はなかった
- タブが受信して描画しなかった push は、後の描画時に大きな `elapsed_ms` を持つ client trace として記録される（`trace.ts` は `dom_commit` で end までの保留分を全報告する）。11-02 以降の `dom_commit` で `elapsed_ms` が 1 秒超のものは 1 件のみであり、タブ側の取りこぼしではなく daemon が送信していない（該当タブの購読が存在しない）側を示す
- daemon は `transcript_subscribe` / `transcript_unsubscribe` をログ出力しないため、購読者不在の区間にタブが TL を表示していたのか別画面にいたのかは判別できない

## 結論

- gave up は Claude Code のファイル書き込みタイミング（response 終了時）に起因するものであり、TL 表示には影響しない。行は response 最終 block の push で読み取られ、欠落も重複もなく届く
- TL がライブ更新されなかった原因は、0.211 未満の旧 module（push 非対応）で稼働していたセッションだったこと（kawaz 2026-11-05 裁定。新 module のセッションでは即時反映されることを kawaz が確認）。daemon の relay 側（読み取りファイル、offset、uuid 照合、gave up 後の回収）に問題はない

## 未検証

- 7ab56c6d の購読者 0 区間に kawaz のタブがどのような状態だったか（older 後のフリーズと reload の可能性。[older の計測](2026-11-05-older-tab-freeze.md)）
- `transcript_subscribe` 失敗時の挙動（webui は失敗を握りつぶして再試行しない。`session_not_found` / `not_found` が返るのはセッション未登録時と transcript 未登録時）
- interrupt（Esc）や API error で途中終了した response で、append 済み block の行がファイルに書き込まれるか
