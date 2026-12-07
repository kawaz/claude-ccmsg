# agy 1.5.15 の `stream-json` 実測 (DR-0066: M1〜M9・M11・M15〜M17)

- Date: 2026-11-25 (18:11〜18:26 JST)
- 対象: agy 1.5.15 (`agy --version` 出力)、macOS (Darwin 25.5.0)。`agy` は Homebrew cask のラッパーであり、`AGY_CLI_DISABLE_AUTO_UPDATE="true"` を付与して本体 `antigravity` を `exec` する
- 出典: agy 調査担当の別セッションによる実測
- 動機: [DR-0066](../decisions/DR-0066-agy-conversation-tool.md) の「要る実測」のうち agy 側項目の検証
- 方法:
  - 特記ない限り起動構成は DR-0066 §5 に準拠: daemon 役プロセスが fork/exec し、子プロセスは独立プロセスグループ、stdin は daemon 役からのパイプ、stdout / stderr はそれぞれ個別ファイルへ直接リダイレクト。入出力は `stream-json`、依頼行は `{"event":"user","message":{"content":"…"}}`
  - 時刻は別プロセスが 50ms 間隔でファイルをポーリングし新規行を検出した時刻のため、ms 単位には ±50ms の誤差を含む
  - 実験ディレクトリはセッションの `$TMPDIR` 配下に配置。各回のラベル (`a1`、`b1` 等) は実験試行名

## 結論サマリ

| M | 結論 | 確度 |
|---|---|---|
| M1 | stdout をファイルへ直接リダイレクトしても行は逐次フラッシュされる。`init` は依頼送信前、起動から約 3.5〜5 秒で出力される | 高 (11 プロセス、逐次時刻は `a1` で詳測) |
| M2 | 親プロセスを SIGKILL しても正常終了させても、実行中ターンを完了し、stdin に書き込み済みで未着手の依頼もすべて処理した後に正常終了する | 高 (2 パターン各 1 回、各 4 依頼) |
| M3 | 本体 PID またはプロセスグループへの SIGINT で、数十 ms 後に `interrupted` の `result` を出力し終了コード 1 で終了する。`exec` しない bash の PID へ送っても届かないが、プロセスグループへ送れば届く | 高 (3 回) |
| M4 | `result` は依頼の書き込み順に出力される。依頼を識別するフィールドはない。SIGINT 時は未着手依頼の `result` は出力されない | 高 (順序: 3 プロセス 13 件、SIGINT: 2 回) |
| M5 | 未サインイン時は `init` 前に stdout へ `status:"ERROR"` の `result` 1 行、stderr へメッセージを出し約 0.2 秒で終了コード 1。クォータ超過は再現不可 | 未サインイン: 中 (1 回)、クォータ超過: 未取得 |
| M6 | 強度付きモデル名と矛盾する `--effort` はエラー (どちらも無視されず失敗)。強度なし系列名 + `--effort` は成功。未知モデル名もエラー。いずれも `init` 前に終了コード 1 | 高 (矛盾 4 パターン各 2 回) |
| M7 | `--conversation <ID>` 再開時の `init.conversation_id` は指定 ID と常に一致 (今回 12 回 + 既存 7 回 = 計 19 回すべて一致) | 高 |
| M8 | 2 種のバックグラウンド処理 (バックグラウンドコマンド、`schedule` タイマー) はいずれも `result` 出力前に完了待機された。`result` 後の追加出力や残存プロセスなし | 中 (裏コマンド 2 回、`schedule` 明示 1 回、agy 自発タスク化 3 回) |
| M9 | ターン実行中も stdin を読み進める。150KB・1.2MB の単一行とも即時書き込み完了・処理成功 | 高 (各 1 回) |
| M11 | `stream-json` の `result` に `structured_output` が含まれる。最終 `result` のみならず各 `result` に含まれた | 中 (2 モデル各 1 回、各 2 依頼) |
| M15 | シェル 1 回 + 300 語文章生成の 1 ターンで 16,816 bytes (`init` 1,391 / `step_update` 39 行 12,513 / `result` 2,912) | 中 (1 回) |
| M16 | `ps` で本体の全引数と起動時刻 (秒) を取得可能 (`proc_pidinfo` ならマイクロ秒)。`--conversation` なしプロセスの会話 ID は `lsof` のオープンファイル名から特定可能 | 高 (`ps` / `lsof` とも複数回) |
| M17 | 同一会話を 2 プロセスで同時に開いて双方書き込むと、終了順に関係なく後から依頼を書いた側 (C) の履歴が残り、先発側 (B) の依頼は消失する。後発側 (C) が依頼前に SIGINT された場合は B に影響なし。C が書き込み後に SIGINT されても C 分は残り B の先行分は消失する | 中 (4 パターン各 1 回、1 モデル) |

## 全般に効く発見: `result` の `usage`・`duration_seconds`・`num_turns` は会話累計

### 観測事実

- 1 プロセスへ 5 依頼を連続投入すると、`result` の `num_turns` は 1, 2, 3, 4, 5、`duration_seconds` は 37.6, 39.5, 40.7, 42.0, 43.5、`usage.input_tokens` は 9,932, 10,204, 10,401, 10,780, 11,070 と累積増加した (`claude-sonnet-5-5-low`、`b1`)。2 件目以降は `Reply only: ONE` 程度の短文だが `output_tokens` も 787, 797, 802, 807, 812 と加算された
- プロセスを跨いでも累計が引き継がれる (`gemini-3.8-flash-low`): 新規会話の `result` は `input_tokens` 8,909・`num_turns` 1・`duration_seconds` 3.0。42 分後に `--conversation` で再開したプロセスの `result` は `input_tokens` 18,039・`num_turns` 2・`duration_seconds` 2,520.6 だった。再開ターンの `agent_response` step の `usage.input_tokens` は 9,130 で、`8,909 + 9,130 = 18,039` と完全一致。`duration_seconds` の 2,520 秒も会話開始からの経過時間 (42 分) と一致する (2 分後再開の別会話も `num_turns` 2・`duration_seconds` 120.7)
- ターン単位の使用量は、`step_update` の `step_type:"agent_response"` かつ `state:"DONE"` 行の `usage` に記録される (1 回のモデル呼び出し分。1 ターン内に複数回出現しうる)
- 例外: SIGINT 中断時の `duration_seconds` は、依頼送信から 9 秒で止めたにもかかわらず 2.2 だった (`d1`)。計測対象は不明

### 未確認事項

- 1 依頼分の消費量が「当該 `result` と直前 `result` の差分」と「同ターンの `agent_response` step の `usage` 合計」で一致するか
- DR-0066 の A11 に記載された Claude 側数値が `result` 累計値かどうか (元記録未参照)

## M1: stdout ファイルリダイレクト時の逐次出力

### 観測事実

- `a1` (`claude-sonnet-5-5-low`、`--effort low --dangerously-skip-permissions`): 依頼「`echo STEP1; sleep 15; echo STEP2` を実行して待機し、300 語の文章を生成」を 1 件投入
  - 18:12:06.9 起動 → 18:12:12.1 `init` (依頼送信前) → 18:12:15.9 依頼書き込み → 15.94 `user_input` step → 18.30 `run_command` ACTIVE → 33.34 同 DONE (15 秒 sleep 後) → 43.72・49.45 に各数行 → 50.31〜50.80 に `text_delta` 断片が約 50ms 間隔で 16 行 → 50.805 `result` → stdin クローズで 51.6 に終了コード 0
  - 各 step 完了ごとに数行ずつ出力され、最終応答 step では `state:"ACTIVE"` の断片が逐次出力された。ターン末尾まで一括バッファリングされることはなかった
- 依頼送信前に `init` が出力される挙動は、ファイルリダイレクトで起動した全 11 プロセス (`a1`, `b1`, `b2`, `c1`, `c2`, `d1`, `d2`, `d3`, `g1`, `g2`, `g3`) で共通だった。起動から `init` までは 3.5〜5.2 秒
- `lsof` で確認すると、agy 本体は fd 1 / 2 を自身のログ (`~/.gemini/antigravity-cli/log/cli-<日時>.log`) へ付け替え、受け取った stdout / stderr ファイルを fd 5 / 6 で保持していた。`stream-json` 行は fd 5 側へ書き出される (ファイルサイズと行サイズが一致)

### 未確認事項

- パイプ出力との直接比較 (前実験ではパイプ出力を時刻付き読み取りしており同様に逐次だった)

## M2: 親プロセス終了・stdin クローズ後の挙動

### 観測事実

- `c1` (`claude-sonnet-5-5-low`、全許可): 依頼「`sleep 20; echo S1-DONE` を実行して出力を返す」および `Reply only: ONE / TWO / THREE` の計 4 件を連続書き込みし、4 秒後に daemon 役を SIGKILL した。1 秒後の `ps` で本体の ppid は 1 になり、シェル子プロセス (`zsh -c sleep 20…`) も生存していた。23 秒後から `S1-DONE`・`ONE`・`TWO`・`THREE` の `result` が順に出力され、最終 `result` の 2.4 秒後にプロセスが終了した
- `c2` (`gemini-3.8-flash-low`、全許可): 同一 4 件を書き込み、4 秒後に daemon 役を正常終了 (子を wait しない)。同様に 4 件の `result` が順に出力され、最終 `result` の 4.6 秒後にプロセスが終了した
- stderr は双方とも 0 bytes

### 未確認事項

- 親プロセス不在時の終了コード

## M3: SIGINT が本体へ到達する条件

### 観測事実

| 回 | モデル | 起動形態 | 送信先 | 結果 |
|---|---|---|---|---|
| `d1` | `claude-sonnet-5-5-low` | 直接 `exec` (PID = 本体) | PID | 36ms 後に `{"status":"ERROR","error":"interrupted","finished_reason":"interrupted",…}` の `result`。stderr に `error: interrupted`。終了コード 1 |
| `d2` | `gemini-3.8-flash-low` | `bash -c '"$@"; echo …'` (`exec` しない bash 経由) | bash の PID | 8 秒間出力なし、本体・シェル子プロセスとも生存継続 |
| `d2` | 同上 | 同上 | プロセスグループ | 46ms 後に `interrupted` の `result`。本体終了コード 1 (bash stderr に `child exited 1`)。bash 自体は後続 `echo` を実行して終了コード 0 |
| `d3` | `gemini-3.8-flash-low` | 直接 `exec` | プロセスグループ | 45ms 後に `interrupted` の `result`。終了コード 1 |

- agy が起動するシェルコマンド (`zsh -c …` と `sleep`) は本体とは別プロセスグループ (`pgid = zsh PID`) にある。プロセスグループ宛シグナルはシェル子へ直接届かないが、3 回とも本体終了 2 秒後の `ps` に残存はなく agy 側で後始末されていた
- stdin クローズによる正常終了は終了コード 0 (`a1`, `b1`, `b2`, `g1`, `g2`)、SIGINT 終了は 1

## M4: `result` の順序と依頼識別子

### 観測事実

- `b1` (`claude-sonnet-5-5-low`): `sleep 20` シェルターン実行開始の 4 秒後に、150KB 依頼 1 件と `ONE` / `TWO` / `THREE` 3 件を書き込んだ。`result` は `S1-DONE`, `BIG100K-OK`, `ONE`, `TWO`, `THREE` の順に出力された。`c1`・`c2` も `S1-DONE`, `ONE`, `TWO`, `THREE` 順であり、計 3 プロセス 13 件で順序逆転なし
- `result` のフィールドは `conversation_id`・`status`・`response`・`duration_seconds`・`num_turns`・`usage` (失敗時は `error`・`finished_reason`、`--json-schema` 指定時は `structured_output`・`json_schema`)。依頼を識別するフィールドはない。`num_turns` は会話累計ターン数で 1 件ごとに 1 増加する (前プロセス分も含む)
- SIGINT 時: `d1` (`sleep 30` 中に `ONE` / `TWO` / `THREE` 書き込み後 SIGINT)・`d3` (同様に書き込み後プロセスグループ SIGINT) いずれも `interrupted` の `result` 1 行のみが出力され、未着手の 3 件には `result` が出なかった
- `response` は当該ターンの全 `agent_response` テキストを連結したもの。途中の経過報告やバックグラウンドコマンド完了通知への返答も含まれる (`b1` 1 件目は `"The task is still running…\nStill running; waiting for the timer.\nS1-DONE\nS1-DONE\n"`)

## M5: 未サインイン時・クォータ超過時の出力

### 観測事実

- `e1` (`gemini-3.8-flash-low`、全許可なし): `HOME` を `$TMPDIR` 内の空ディレクトリにして起動 (実 `~/.gemini/` には未接触。agy が空 HOME 配下に `.gemini/` 一式を生成)
  - 起動 0.17 秒後に stdout へ 1 行出力: `{"event":"result","result":{"conversation_id":"","status":"ERROR","response":"","error":"authentication failed or timed out","duration_seconds":0,"num_turns":0,"usage":{…すべて 0},"finished_reason":"error"}}`。`init` は出力されない
  - stderr: `Error: authentication required. Run 'antigravity' to log in, then retry.` および `error: authentication failed or timed out`
  - 0.41 秒で終了コード 1 で終了 (依頼書き込み前に終了済み、後続書き込みは Broken pipe)
  - ブラウザは起動しなかった (画面未確認だがプロセス一覧に新規プロセスなし)

### ドキュメント記載のみ

- クォータ超過時の挙動は DR-0066 の A13 (`Individual quota reached … Resets in <時間>` と `AGY_ERROR: {…"error_code":429…}`、終了コード 3) および reference の `agy/headless` に記載があるが、いずれも `-p` や `json` 出力時の記述であり `stream-json` での出力先は未明記

### 未確認事項

- クォータ超過の再現 (残枠があるため未再現)
- 未サインイン `-p` 時の 60 秒待機 (DR-0066 A14) との差異が非 TTY stdin によるものか `stream-json` によるものかの切り分け

## M6: モデル名の強度指定と `--effort` の競合

### 観測事実

依頼は同一の算数問題 1 件 (正解 6)。

| 指定 | 結果 (試行回数) |
|---|---|
| `--model gemini-3.8-flash-low` | 成功。`thinking_tokens` 436, 672 (2) |
| `--model gemini-3.8-flash-high` | 成功。`thinking_tokens` 1,163, 949 (2) |
| `--model gemini-3.8-flash-low --effort high` | 失敗 (2) |
| `--model gemini-3.8-flash-high --effort low` | 失敗 (2) |
| `--model claude-sonnet-5-5-low` / `-high` | 成功 (各 2)。`thinking_tokens` は双方 0 (Claude では非出力)。`high` は答えのみ、`low` は途中式あり |
| `--model claude-sonnet-5-5-low --effort high` / `-high --effort low` | 失敗 (各 2) |
| `--model gemini-3.8-flash --effort high` | 成功。`init.model` は `gemini-3.8-flash`。`thinking_tokens` 1,144 (1) |
| `--model gemini-3.8-flash --effort low` | 成功。`thinking_tokens` 747 (1) |
| `--model gemini-3.8-flash --effort max` | 失敗: `gemini-3.8-flash has no "max" effort (available: low, medium, high)` (1) |
| `--model claude-sonnet-5-5 --effort low` | 成功。`init.model` は `claude-sonnet-5-5` (1) |
| `--model gemini-3.8-flash-medium --effort medium` | 成功 (1)。同一強度との併用は許容 (`a1` 等の `-low --effort low` も同様) |
| `--effort low` (モデル未指定) | 成功。`init` に `model` フィールドなし (1) |
| `--model gemini-9-nonexistent-low` | 失敗: `model gemini-9-nonexistent-low is not recognized as a known model or custom model in settings` と利用可能モデル一覧 (1) |
| `--effort bogus` | 失敗: `invalid --effort "bogus" (valid: low, medium, high, xhigh, max)` (1) |

- 失敗時はいずれも `init` 前に `error: invalid model selection (--model "<m>" --effort "<e>"): --model <m> conflicts with --effort=<e>` 行と `{"event":"result","result":{"conversation_id":"","status":"ERROR","response":"","error":"invalid model selection …","finished_reason":"error",…}}` 行を出力し終了コード 1 で終了する (stdout / stderr 混在採取のため `error:` 行の出力先は未分離だが M5 同様 stderr と推定)
- 許容される組み合わせは「強度付き名 + 同一 effort」「強度付き名のみ」「強度なし系列名 + effort」「effort のみ」
- 強度なし系列名 (`gemini-3.8-flash`、`claude-sonnet-5-5`) は `agy models` 一覧 (reference 表) には載らないが指定可能
- `thinking_tokens` は同一指定でもばらつきが大きく (`flash-low` で 436 と 672)、1〜2 回では「系列名 + `--effort low`」と `-low` の強度同一性は断定できない

## M7: 再開時の `init.conversation_id`

### 観測事実

- M17 の手順で `--conversation <ID>` 再開プロセスを 12 回起動した (`claude-sonnet-5-5-low`)。`init.conversation_id` は全回指定 ID と一致し、後続の `step_update` / `result` の `conversation_id` も一致した
  - 内訳: 同一会話の 2 プロセス同時オープン (B・C) が 4 組 8 回、検証用再開 (V) が 4 回
- 既存計測 7 回 (Claude Sonnet / Opus、Gemini Flash) と合わせて計 19 回すべて一致
- 再開時の起動から `init` までの所要時間も約 3.5〜4 秒で新規会話と変わらない

## M8: `result` 出力後にバックグラウンド処理が残存するか

### 観測事実

- `g1`・`g2` (`claude-sonnet-5-5-low`、全許可): 依頼「`sleep 30 && echo BGDONE > bg-done.txt` をバックグラウンド実行し、完了を待たず即座に `STARTED` と返せ」
  - 双方とも `run_command` step が 30 秒完了するまで待機してから `STARTED` 応答・完了通知 `system_message`・追加応答が出力され、その後に `result` (起動から約 33 秒) となった
  - `result` 直後の `ps` に子プロセスなし。`g1` は `result` 後 45 秒間 stdin を開いたまま待機したが追加出力 0 行、後続依頼も正常処理。`g2` は `result` 直後に stdin を閉じ 1.4 秒で終了コード 0、ファイル書き込み完了
- `a1`・`b1`・`c1` (`sleep 15〜20` 待機依頼): agy が自発的に裏タスク化 (`manage_task`) + `schedule` タイマーで待機した。タイマーはいずれも `result` 前に発火・処理された (`b1` では裏タスク完了通知 `S1-DONE` がターン内に 2 度入った)
- `g3` (`claude-sonnet-5-5-low`、全許可): 依頼「`schedule` で 40 秒タイマーを仕掛け、待たずに即座に `SCHEDULED` と返せ」。`schedule` step が 40.3 秒 ACTIVE のまま待機して DONE になり、`SCHEDULED`・`system_message`・`TIMER-FIRED` が連続して単一 `result` (`"response":"SCHEDULED\nTIMER-FIRED\n"`) となった。`result` 後 60 秒 stdin 開放維持でも追加出力なし・子プロセスなし、次依頼も正常処理し stdin クローズ後 0.6 秒で終了コード 0
- 合計: 裏コマンド明示 2 回 (`g1`, `g2`)、`schedule` 明示 1 回 (`g3`)、agy 自発裏タスク + タイマー 3 回 (`a1`, `b1`, `c1`) のいずれも `result` 前に完了待機された

### 未確認事項

- `result` 後にバックグラウンド処理が残存するケースは上記 3 パターンでは発生しなかったが、発生しない保証ではない (モデルが「待たずに返す」指示を守らず待ってしまった可能性があり、`g1`・`g2` は実際に守らなかった)。残存時の出力挙動は未取得

## M9: ターン実行中の stdin 読み進めと大サイズ行

### 観測事実

- `b1`: `sleep 20` ターン実行開始 4 秒目に、150,064 bytes の 1 行 (JSON の `"event":"user",` 後に空白 150,000 個を挿入、本文 `Reply only: BIG100K-OK`) を書き込んだ。daemon 役の write は同一 ms 内に完了 (パイプ 64KB バッファ超でもブロックせず)。先行ターン完了後に処理され `BIG100K-OK` と応答した
- `b2` (`gemini-3.8-flash-low`): アイドル時に 1,200,062 bytes の 1 行 (同様に空白挿入) を書き込んだ。1ms で書き込み完了し `BIG1M-OK` と応答した。1 行サイズに 64KB 上限はなく、少なくとも 1.2MB まで読み取れる

### 未確認事項

- 空白パディングではなく実文章 100KB での検証 (クォータ消費を避けるため未実施。読み取り経路は同一のため差はないと推定)

## M11: `stream-json` の `result` への `structured_output` 出力

### 観測事実

- `--json-schema '{"type":"object","properties":{"first":…,"second":…},"required":[…]}'` を指定し 2 依頼 (日本とフランスの首都 / イタリアとスペインの首都) を送信
  - `gemini-3.8-flash-low`: 2 件とも `result` に `"structured_output":{"first":"Tokyo","second":"Paris"}` / `{"first":"Rome","second":"Madrid"}` および `"json_schema":{…}` が含まれた (1 件目の `response` は散文と JSON の 2 段構成で、ターン内 2 回応答)
  - `claude-sonnet-5-5-low`: 同様に 2 件とも含まれた (`response` は JSON のみ)

### ドキュメント記載との差異

- `--help` には `--json-schema … (for stream-json, only applicable to the final result)` と記載されているが、実測では最終 `result` に限らず各 `result` に含まれた

## M15: 標準出力のボリューム

### 観測事実

- `a1` (`claude-sonnet-5-5-low`): シェル 1 回 (15 秒) + 300 語文章の 1 ターンで stdout 41 行・16,816 bytes (内訳: `init` 1 行 1,391 bytes、`step_update` 39 行 12,513 bytes、`result` 1 行 2,912 bytes。`text_delta` 文字合計 2,629)
- 他試行: `b1` (シェル 1 回 + 短依頼 4 件) 47 行 14,475 bytes、`g1` (シェル 1 回 + 短依頼 1 件) 23 行 6,570 bytes、`b2` (短返答 1 件) 5 行 2,322 bytes
- `init` 行はツール一覧 (61 個) を含むため約 1.4KB

### 未確認事項

- 数百 KB 読み込みを伴う 10〜50 分規模の依頼 (クォータ消費のため未計測)。`step_update` はツール呼び出し 1 回あたり 2 行 (ACTIVE と DONE、DONE にツール出力を含む) であり、総量はツール出力サイズに依存すると推定

## M16: 稼働中 agy プロセスの外部観測

### 観測事実

- `ps` (`ps -axww -o pid,ppid,pgid,lstart,etime,command`): 本体行は `…/antigravity --input-format stream-json … --model … --effort …` として渡した全引数を取得可能 (ラッパー `agy` 名は残らない)。`lstart` は秒精度 (10 回以上確認)
- `proc_pidinfo(PROC_PIDTBSDINFO)` (Python `ctypes` で `/usr/lib/libproc.dylib` 呼び出し) により、同一 uid プロセスの起動時刻をマイクロ秒精度で取得可能 (`d1`: `start=1795598181.058342`、`ps` の `lstart` は 18:16:21)。PID 1 (root) は読み取り不可
- `lsof` (`a1`、`--conversation` 未指定起動): `init` 出力前から `~/.gemini/antigravity-cli/conversations/<ID>.db` (`-wal` / `-shm` 含む)、`~/.gemini/antigravity-cli/presence/<ID>.lock` (0 bytes、FD `83u`)、`~/.gemini/antigravity-cli/brain/<ID>/` を開いており、ファイル名から会話 ID を特定できた (ID は `init.conversation_id` と一致、ターン中・`result` 後も変化なし)
- ログ `~/.gemini/antigravity-cli/log/cli-<日時>.log` にも会話 ID が出力される (`Print mode: starting (… conversationID="<ID>")` / `GetConversationDetail: found conversation <ID>`)。本体が同ログを fd 1・2 で開いているため `lsof` からログ名も特定可能
- agy が起動したシェルコマンドは本体の子プロセスかつ別プロセスグループ (`pgid = zsh PID`)
- `lsof` による会話 ID 取得は内部ファイル配置に依存するため、agy のバージョンアップで変わるリスクがある

### 未確認事項

- `presence/<ID>.lock` が `flock` 等の排他ロックに使われているか (`lsof` の FD 欄にロック表示なし。macOS の `lsof` が `flock` を表示する仕様かも未確認)

## M17: 同一会話の 2 プロセス同時オープン

### 観測事実

- `claude-sonnet-5-5-low` で 4 パターン各 1 回実施。新規会話に `MAPLE-3` を覚えさせて閉じた後、同一会話を B (先発)・C (後発) の 2 プロセスで同時に開き (双方 `init` は指定 ID、M7)、B に `BIRCH-5`、C に `CEDAR-7` を覚えさせて終了手順を変えた後、第 3 プロセス (V) で再開して記憶している全単語を回答させた
- 2 プロセスによる同時オープン自体は拒否されない。双方とも `init` を出して依頼に応答し、`result.num_turns` は B・C とも 2 (互いの書き込みを認識しない)、`step_index` も双方 2, 3, 4 と重複採番された
- `lsof` (V1): B は `presence/<ID>.lock` を開いていたが、C のオープン一覧には含まれなかった (`conversations/<ID>.db` は双方オープン)。排他制御の有無は不明

| パターン | 操作手順 | V の回答 | 残存履歴 |
|---|---|---|---|
| V1 | B 書き込み → C 書き込み → C を先に終了、3 秒後に B を終了 | `MAPLE-3, CEDAR-7` | C |
| V2 | B 書き込み → C 書き込み → B を先に終了、3 秒後に C を終了 | `MAPLE-3, CEDAR-7` | C |
| V3 | B 書き込み → C オープン後、依頼前に C を SIGINT → B が `ASPEN-2` 書き込み後に終了 | `MAPLE-3, BIRCH-5, ASPEN-2` | B (C は未書き込み) |
| V4 | B 書き込み → C 書き込み → C を SIGINT → B が `ASPEN-2` 書き込み後に終了 | `MAPLE-3, CEDAR-7, ASPEN-2` | C + SIGINT 後の B (`ASPEN-2`)。B の `BIRCH-5` は消失 |

- V1・V2 で終了順を逆転しても結果は同一であり、終了順ではなく後発書き込み側 (C) が残った (ただし今回は C が後発起動かつ後発書き込みのため両者の切り分けは未実施)
- V3: 依頼前に SIGINT された C (終了コード 1、`result` は `status:"ERROR"` / `error:"stream input cancelled: context canceled"` / `finished_reason:"interrupted"`、stderr に同文) は未書き込みのため B の履歴を破壊せず、B の後続 `ASPEN-2` を含む全 3 件が残った
- V4: C の依頼 `result` は SIGINT 前に `SUCCESS` で出力済みであり、SIGINT 後に 2 つ目の `result` (`status:"ERROR"` / `response:"OK-C\n"` / `finished_reason:"interrupted"`、同文再掲) が出た。C を SIGINT しても C の書き込みは取り消されず、B の先行書き込み (`BIRCH-5`) は消失したまま、B の後続 `ASPEN-2` だけが積み上がった (B の `ASPEN-2` の `num_turns` は 3、V の `result` は 4)
- SIGINT 時の C の `duration_seconds` と `num_turns` は中断時点の会話値 (V3: 7.87 / 2、V4: 13.47 / 2)
- まとめ: 後発プロセスを依頼前に SIGINT すれば破壊を防げる (V3) が、すでに 1 回でも書き込んだ後 (V4) は SIGINT しても先発側の先行書き込みは戻らない

### 未確認事項

- 後発プロセスが未書き込みのまま正常終了した場合の挙動
- 先発 B が後から書き込み、後発 C が先に書き込んだ場合にどちらが残るか (「後書き込み優先」と「後起動優先」の切り分け)
- Claude Sonnet 以外のモデルおよび 2 回目以降の再現性

## 実験の後片付け

- 全実行終了後に `pgrep -fl 'antigravity|…'` で残存プロセスを確認し 0 件だった (各回終了時の `ps` でも残存なし)
- 実 `~/.gemini/` のサインイン状態には影響なし (M5 は `$TMPDIR` 内の空 HOME で実施し、その後の通常実行もサインイン維持を確認)
