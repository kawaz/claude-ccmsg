# DR-0079: 版の古い、長く止まっているセッションを daemon が自動で再起動する

- Status: Accepted (2026-12-11、kawaz 裁定) — ⬜ 未実装
- Date: 2026-12-11

「Decision」の §1〜§5 は kawaz の裁定 ([issue 2026-12-11-auto-restart-stale-idle-sessions](../issue/2026-12-11-auto-restart-stale-idle-sessions.md)) を記載したもの。「判定の材料と載せ方」(§6〜§11) は、それを今の daemon と hooks module の仕組みで実現するために起草者が調べて設計したもので、その判断は「統括の確認が要る判断」(A1〜A22) に列挙する。

## Context

resume は prompt を与えなければ request を 1 度も送らないため、止まっているセッションを再起動しても、キャッシュの書き込みの費用は発生しない (issue の背景)。一方で、古い版の ccmsg の module や Claude Code で動いたまま放置されているセッションが多く、古い版の module のための互換の口 ([DR-0071](./DR-0071-module-pipe-connection.md) 段 6、issue `2026-12-07-dr0071-stage6-remove-old-ports`) を消せずにいる。

2026-12-11 の観測 (2 つの config dir の生きているセッションの `sessions/<pid>.json` と transcript を読み取りのみで、daemon の fold (`scanTranscript`) に通した):

- 生きているセッションは 32。Claude Code の版は 2.1.334〜2.1.345 で、PATH の `claude --version` は 2.1.345。2.1.345 で動いているのは 4 のみ
- `sessions/<pid>.json` の `status` は `idle` が 27、`busy` が 2、`shell` が 3。`idle` で `statusUpdatedAt` から 6 時間以上経っているものが 10 (どれも Claude Code の版が古い)、`shell` で 6 時間以上経っているものが 2
- 3 つの config dir の `plugins/installed_plugins.json` が記録する ccmsg の plugin の版は、どれも 0.516.0

### 既存の DR との関係

次の記述は、自動の再起動を行わないとしていた。本 DR は kawaz の裁定によりその範囲を狭め、DR-0074 が挙げた理由 (バックグラウンドの処理やエージェントの稼働) は §5 の除外で扱う。

- [DR-0018](./DR-0018-session-launcher.md) §2.3: 起動後の自動再起動は行わない
- [DR-0028](./DR-0028-session-kill.md) restart の却下した代替案: daemon が自動で不可逆操作をしない
- [DR-0074](./DR-0074-macos-login-identity.md) §5: 各セッションは自動では再起動しない

### 判定に使える今の仕組み (調査の結果)

| 情報 | 取れる所 | 注記 |
|---|---|---|
| セッションの module の版 | module の名乗り (`module_hello` の `ccmsg_version`、plugin の `package.json` の `version`)。DR-0071 より前の module は、サイドカーの接続の `hello` の `ccmsg_version` | daemon は名乗りの版を `SessionEntry.ccmsgVersion` に入れるが、この値は「その sid の最後の hello」であり、セッションの Bash から実行した `ccmsg` CLI (PATH ランチャー経由で、その config dir に入っている最新の版) の hello で上書きされる。run の記録 (`sidecar-runs.ts`) は版を持たない |
| 入っている最新の module の版 | `<config dir>/plugins/installed_plugins.json` の `plugins["ccmsg-v1@ccmsg-v1"]` の user scope の `version` | PATH ランチャー (`packages/cli/path-launcher.sh`) と同じ読み方。config dir ごとに違いうる |
| セッションの Claude Code の版 | `sessions/<pid>.json` の `version` (agents の poll の行 `AgentInfo.version`) | プロセスごと。resume した新しいプロセスはそのプロセスの版を書く |
| 入っている最新の Claude Code の版 | `claude --version` (daemon の PATH)。daemon の `claudeVersion` は `claude_update` の後にしか持たず、メモリのみ ([DR-0043](./DR-0043-sidebar-folds-and-globals.md) §5.3・§6) | DR-0043 §5.3 の表示は「最後に起動したセッションの版」と `claude_update` の観測の新しい方 |
| 最後の `turn.complete` | module の facts の `turn` (`{ state, since }`) | `idle` の `since` は、本体の `turn.complete` の時刻に加えて、`session.start` (起動と module の読み込み直し) と `/clear`・`/resume` でも更新される (`hooks/bus.ts`、`hooks/session-facts.ts` の `sessionBegan`)。daemon は名乗りごとに `session.facts` を依頼するため、daemon の再起動の後も module の値が戻る。module の無いセッションには facts が無い |
| Claude Code から見た状態 | `sessions/<pid>.json` の `status` (`idle` / `busy` / `waiting` / `shell` …) と `statusUpdatedAt` | `shell` は background の shell (Bash の `run_in_background`、Monitor) が動いている間 (`packages/protocol/src/session-files.ts`) |
| 再起動 | `restartSession` (`packages/daemon/src/session-restart.ts`、DR-0028 restart) | prompt を省くと prompt なしで resume する (DR-0028、kawaz 2026-12-08)。起動コマンドを通り、組み込みの起動コマンドは `hyoui run --detached` で開く (DR-0018 §3.1) |

## 目的

利用者の操作なしに、止まっているセッションを、入っている最新の ccmsg の module と Claude Code で動く状態に揃える。古い版の module のための互換の口を残す期間を短くする。

増やしたくないもの:

- **再起動による会話への追加とキャッシュの書き込み**: 再起動は prompt なしの resume に限り、resume の後に会話へ文が足されうるセッションは外す (§1、§5)
- **動いている作業の中断**: background の task、予定、teammate、subagent、`watch` の登録を持つセッションを止めない (§5)
- **利用者の設定**: 外したいセッションを指定する手段を設けない (§3)

## Decision

### 1. 見回りと対象 (kawaz 2026-12-11)

- daemon が 1 時間に 1 回くらいの頻度で見回り、次をすべて満たすセッションを再起動する (プロンプト無しの resume)
  - ccmsg の module の版か Claude Code の版の、どちらかが入っている最新より古い
  - 本体の最後の `turn.complete` から 6 時間以上経っている

### 2. 開く先 (kawaz 2026-12-11)

- 再起動したセッションは hyoui で開く (ccmsg は hyoui を前提にしてよい)

### 3. 外す指定 (kawaz 2026-12-11)

- 外したいセッションを指定する手段は設けない (resume はコンテキストに影響しないため)

### 4. 考慮しないもの (kawaz 2026-12-11)

- 確認のダイアログが出たまま止まっているセッション、端末の入力欄の打ちかけの文は考慮しない

### 5. 除外 (kawaz 2026-12-11)

次のものを持つセッションは、追えているなら自動の再起動から外す。

- background の task (`run_in_background` の Bash、Monitor)
- Cron / ScheduleWakeup の予定
- in-process の teammate、動いている subagent
- `watch` の登録 (`owner` によらない)。ずっと静かでキャッシュが切れている時に、resume の後に `watch` の通知がコンテキストに足されると、全部の書き込みが発生するため

## 判定の材料と載せ方

### 6. 見回り (A1、A2、A20)

- 60 分ごとに見回る。初回は daemon の起動から 60 分後とする (起動の直後は、module の名乗りと facts が揃っていない)
- 候補は agents の poll の行 (`kind` が `interactive` のもの) から作る。1 回の見回りで再起動するのは 1 つで、§8 の止まっている時間が最も長いものを選ぶ
- 選んだセッションは、再起動の直前に §7〜§9 の条件を読み直し、外れていればその回は再起動しない (選んでから止めるまでに turn が始まった場合)
- daemon の終了中、起動コマンドの設定 (`session_launcher`) が無い時、同時の起動の数が `launch_max_concurrency` に達している時は、その回は見送る

### 7. 版の比較 (A3〜A6)

- **module**: セッションの今の run の名乗りの版と、そのセッションの config dir の `installed_plugins.json` の版を比べる。run の記録に名乗りの版を持たせる (`SessionEntry.ccmsgVersion` は CLI の hello で上書きされるため使わない)。daemon 自身の版とは比べない (その config dir の plugin が古いと、再起動しても版が上がらない)
- **Claude Code**: `sessions/<pid>.json` の `version` と、見回りごとに読む daemon の PATH の `claude --version` を比べる
- 版は `@ccmsg/protocol` の `compareVersions` で比べ (DR-0002 §4 と同じ)、どちらかが読めない軸は「古い」としない
- 自動の再起動の後も同じ軸で古いままのセッションは、その軸の入っている最新の版が変わるまで対象にしない (起動コマンドが別の claude を使う場合、その config dir の plugin が更新されない場合の繰り返しを止める)

### 8. 止まっている時間 (A7、A8)

- 本体の最後の `turn.complete` の時刻は、module の facts の `turn` が `idle` の時の `since` とする。`turn` が `responding` のセッションは対象にしない
- `since` は起動・module の読み込み直し・`/clear`・`/resume` でも更新されるため、turn が 1 度も無いセッションは、起動 (または module の読み込み直し) から 6 時間で対象になる
- facts の無いセッション (module が無い、名乗る前、古い版の口を消した後の古い版の module) は対象にしない

### 9. 除外の条件ごとの追い方 (A9〜A14、A17〜A19)

| 条件 | 追い方 | 追えるか | 根拠と漏れ |
|---|---|---|---|
| background の Bash・Monitor | `sessions/<pid>.json` の `status` が `shell` なら外す。加えて、fold の `state.background` の `kind` が `bash` / `monitor` で `running` のもののうち、`started_at` がそのプロセスの `startedAt` 以降のものがあれば外す | 追える | `shell` は Claude Code 自身の値で、fold の取りこぼしを受けない。2026-12-11 の観測では、`shell` の 3 つはどれも fold でも Bash か Monitor が `running` だった。fold だけで `running` の Monitor が 2 つあり子プロセスの無いセッションは `status` が `idle` だった。fold の値をプロセスで区切らないと、30 日以内に Claude Code の版が変わった transcript 44 のうち 8 で、最後に版が変わるより前 (前のプロセス) に始めた Monitor 134 が `running` のまま残り、そのセッションは永久に外れる。issue `2026-12-10-task-notification-without-queue-operation` の取りこぼしは、今のプロセスの task を `running` に残すだけで、外す側に倒れる (再起動されないだけ) |
| Cron (`CronCreate`) | transcript から生きている予定を組み立てる。`CronCreate` の結果 (`toolUseResult` の `id`・`recurring`・`nextFireAt`) を足し、`CronDelete` の入力の `id` と、one-shot では発火の行 (`type: "system"`、`subtype: "scheduled_task_fire"`、`taskId`) で消す。recurring は結果の文の `Auto-expires after N days` の期限まで生きているとみなし、読めなければ削除まで生きているとみなす。生きている予定があれば外す | 追える (組み立て) | 予定はディスクに書かれず、resume の時に Claude Code が transcript から同じ id で復元する ([findings 2026-10-25-cron-schedule-persistence](../findings/2026-10-25-cron-schedule-persistence.md))。予定の一覧が出る口は `Stop` hook の入力の `session_crons` のみで、module は `classic.*` を使わない ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §1)。期限の日数は版で違う (3 日と 7 日を観測)。subagent の `CronCreate` (subagent の transcript に書かれる) が本体の予定になるかは未確認 |
| ScheduleWakeup | 判定しない (§1 の 6 時間の条件に含まれる) | 6 時間の条件で足りる | `delaySeconds` は Claude Code が [60, 3600] に丸める (2.1.345 の tool の説明、結果の `clampedDelaySeconds`)。予定は turn の中で登録され、発火すると turn を始めるため、最後の turn から 6 時間経っていれば生きている予定は無い。resume は ScheduleWakeup の予定を復元しない (findings 2026-10-25) |
| 動いている subagent | module の facts の `subagents` (turn を実行中の subagent) が空でなければ外す。加えて、fold の `state.background` の `kind` が `agent` で `running` のうち、`started_at` がそのプロセスの `startedAt` 以降のものがあれば外す | 追える | facts は module の `$.agent.list()` と turn の event から作る |
| in-process の teammate | fold の `state.teammates` に、そのプロセスの `startedAt` 以降に spawn し `stopped` でないものがあれば外す | 外す側に倒して追える (生存は追えない) | fold の teammate の状態は生存を表さない (shutdown や終わりの通知を読まない)。teammate を spawn した transcript 232 で、spawn した 2768 のうち 2311 が transcript の終わりで `stopped` でない。生存は module の `$.agent.list()` (teammate は終了から数秒で消える) で分かるが、今の facts には turn を実行中のものしか載らない |
| `watch` の登録 | Status の一覧と同じ範囲 (`watchesOfSession`: そのセッションの run が実行している登録と、そのセッションの cwd の `owner: "cwd"` の登録) が空でないか、そのセッションに待機の登録がある (`parkedSessions`) なら外す | 追える | 登録簿は daemon が持つ (`watch-registry.ts`)。cwd の登録を外す理由: 再起動したセッションは、その cwd の登録の後に起動した最も新しいセッションになり、`handoff_delay` の後に登録が移ってくる ([DR-0077](./DR-0077-watch-tool.md) §8) |
| model の文脈接尾辞 | 外さない (kawaz 2026-12-11、A17)。resume の起動の入力の `model` は簡易名のみで接尾辞は落ちるが、起動の側 (利用者の起動コマンド) で `[1m]` を付ける仕組みがあり困らない | — | DR-0028 restart の Consequences |
| 別のログイン | run の `asid` が現在のログインと違うセッションは外す | 追える | DR-0074 §7・§9 |
| 2 つのプロセス | 同じ sid が 2 つのプロセスで動いているセッションは外す | 追える | DR-0077 §9 |

### 10. 再起動の仕方 (A15、A16)

- DR-0028 restart の手順 (`restartSession`) を、prompt・model・effort を指定せずに使う。model と effort は今の手順どおりセッションの値を引き継ぎ、停止と起動の前の検証もそのまま通す
- 開く先は起動コマンドに委ねる。組み込みの起動コマンドは hyoui で開く (DR-0018 §3.1)。自前の起動コマンドで hyoui に載せるかは、その起動コマンドの責務とする
- hyoui に居ないセッション (run が `hyoui_session_id` を名乗っていないもの) も対象にする。その端末では claude が終了し、resume したセッションは hyoui の新しい端末に載る

### 11. 記録 (A21)

- daemon.log に、再起動ごとに 1 行 `auto_restart: session_id=<sid> reason=<module|claude|both> module=<今の版>-><入っている版> claude=<今の版>-><入っている版> idle_hours=<N>` を記録する (続いて DR-0028 の `session_restart:` の行も出る)。外した理由は記録しない
- daemon はセッションごとに最後の自動の再起動 (時刻と理由) をメモリに持ち、`session_status` に載せる。Web UI の Status 画面は、DR-0028 の再起動の結果と同じ場所に「自動で再起動しました (時刻、理由)」を表示する

## 統括の確認が要る判断

issue に無く、起草者が決めた載せ方の判断。各行の状態の列に、確定・確認待ち・裁定待ちを書く。

| # | 判断 (推し) | 根拠 | 状態 |
|---|---|---|---|
| A1 | 見回りは 60 分ごとで、初回は daemon の起動から 60 分後 (§6) | §1「1 時間に 1 回くらい」。起動の直後は facts が揃っていない | 確定 (統括 2026-12-11) |
| A2 | 1 回の見回りで再起動するのは 1 つで、止まっている時間の最も長いものから (§6)。全部を一度に再起動する案もある | 端末が一度に開くことと、起動コマンドの失敗の影響を 1 つに留める。2026-12-11 の観測では候補が約 10 あり、全部が新しい版になるまで約 10 時間かかる | 確定 (統括 2026-12-11) |
| A3 | module の「入っている最新」は、セッションの config dir の `installed_plugins.json` の user scope の版 (§7) | daemon 自身の版は、版の新しい client が接触した時に上がる (DR-0002 §4) ため、plugin を更新していない config dir では再起動しても版が上がらない | 確定 (統括 2026-12-11) |
| A4 | セッションの module の版は今の run の名乗りの版で、run の記録に持たせる (§7) | `SessionEntry.ccmsgVersion` は CLI の hello で上書きされ、古い module のセッションでも最新の版に見える | 確定 (統括 2026-12-11) |
| A5 | Claude Code の「入っている最新」は、見回りごとに読む daemon の PATH の `claude --version` (§7)。DR-0043 §5.3 の「最後に起動したセッションの版」を使う案もある | 起動コマンドが起こす claude に最も近い。後者はメモリの値が daemon の再起動で消え、別の claude で起動したセッションが混ざる | 確定 (統括 2026-12-11) |
| A6 | 自動の再起動の後も同じ軸で古いままのセッションは、その軸の入っている最新の版が変わるまで対象にしない。記録は daemon のメモリ (§7) | 無いと、起動コマンドが別の claude を使う場合 (cwd ごとに claude を切り替える起動コマンド等) に、6 時間ごとに再起動を繰り返す (再起動で `since` が起動の時刻になるため)。メモリなので daemon の再起動の後に 1 回余分に起きうる | 確定 (統括 2026-12-11) |
| A7 | 最後の `turn.complete` は facts の `turn` の `idle` の `since` とし、turn が 1 度も無いセッションは起動または module の読み込み直しから 6 時間で対象にする (§8) | facts は `turn.complete` と起動・読み込み直しを区別しない。区別するには module の facts を変える | 確定 (統括 2026-12-11) |
| A8 | facts の無いセッションは対象にしない (§8)。そのため、DR-0071 段 6 で古い版の口を消すのは、本 DR の実装で古い版のセッションを再起動した後にする | 古い版の口を先に消すと、古い版の module は facts を送れず、本 DR の対象から永久に外れる。代わりに `sessions/<pid>.json` の `statusUpdatedAt` を使う案もあるが、§1 の `turn.complete` と意味が違う | 確認待ち |
| A9 | background の Bash・Monitor は、`status` の `shell` と、今のプロセスで始めた fold の `running` のどちらかがあれば外す (§9) | fold の値を transcript 全体で使うと、前のプロセスの Monitor が残り永久に外れる (観測 8/44)。`shell` は Claude Code 自身の値 | 確定 (統括 2026-12-11) |
| A10 | §4 の「考慮しない」は、ダイアログが出ているセッションを特別に扱わないと読む。`status` の `waiting` だけでは外さない | ダイアログの多くは turn の中で出て、その間 `turn` は `responding` のため §8 で対象にならない | 確定 (統括 2026-12-11) |
| A11 | Cron は transcript から生きている予定を組み立てる (§9)。`CronCreate` を 1 度でも呼んだプロセスを外す案もある | Claude Code も resume の時に transcript から予定を復元する。保守側の案は、one-shot が発火した後も外れ続ける | 確定 (統括 2026-12-11) |
| A12 | ScheduleWakeup は判定しない (§9) | 予定は最長 3600 秒で、発火が turn を始めるため、6 時間の条件で足りる | 確定 (統括 2026-12-11) |
| A13 | 動いている subagent は facts の `subagents` と、今のプロセスで始めた fold の `agent` の `running` で外す (§9) | facts は turn を実行中のもののみ。background の agent は turn の合間を fold で補う | 確定 (統括 2026-12-11) |
| A14 | in-process の teammate は、今のプロセスで spawn し fold で `stopped` でないものがあれば外す (§9)。生存を正確に追うには、module の facts に `$.agent.list()` の終わっていない teammate を足す (protocol の変更) | fold は teammate の終わりを読まない (観測 2311/2768)。プロセスで区切れば、次の再起動で外れなくなる | 確定 (統括 2026-12-11、保守側で始める) |
| A15 | 再起動は DR-0028 restart の手順を prompt・model・effort なしで使い、依頼者は daemon とする (§10) | §1「プロンプト無しの resume」。検証・停止・起動の順序を共有する | 確定 (統括 2026-12-11) |
| A16 | hyoui に居ないセッションも対象にする (§10) | §5 に外す条件が無く、§2 は開く先のみを定める。その端末のタブでは claude が終了する | 確定 (kawaz 2026-12-11「する」) |
| A17 | model の文脈接尾辞 (`[1m]` 等) を持つセッションも外さない (§9) | kawaz「今困ってないので問題ない。僕の場合はかってに `[1m]` をつける仕組みがある」 | 確定 (kawaz 2026-12-11) |
| A18 | 別のログインのセッションは外す (§9) | daemon のログインで起動し直すことになり、DR-0074 §5 が自動の再起動を避けた場面に当たる | 確定 (統括 2026-12-11) |
| A19 | 同じ sid が 2 つのプロセスで動いているセッションは外す (§9) | どちらのプロセスを止めるかを restart の手順が選ばない | 確定 (統括 2026-12-11) |
| A20 | 候補は agents の poll の行の `kind` が `interactive` のもの (§6) | `-p` で起動したセッションは ccmsg で管理しない (DR-0071 kawaz 2026-12-07) | 確定 (統括 2026-12-11) |
| A21 | 記録は daemon.log の `auto_restart:` の行と、メモリに持つ最後の自動の再起動を `session_status` に載せて Status 画面に出す (§11) | 利用者が「なぜ端末が変わったか」を後から確かめられる。protocol の minor を上げる | 確定 (統括 2026-12-11) |
| A22 | DR-0018・DR-0028・DR-0074 §5 の「自動で再起動しない」記述に、本 DR への参照を足す | 既存の DR の記述と本 DR が食い違って読める | 確定 (統括 2026-12-11) |

## 実装の段階

段 2 は `restartSession` と `session_restart` の handler を変えている作業 (tool `session` と古い版の口の削除) の合流の後に始める。段 1 はそれに依らない。

| 段 | 内容 |
|---|---|
| 1 | 判定の材料: run の記録に名乗りの版を持たせる。`installed_plugins.json` と `claude --version` の読み取り。§7〜§9 の判定を純粋な関数にする |
| 2 | 見回りと再起動: 60 分の見回り、候補の選択と直前の読み直し、`restartSession` の呼び出し (`session_restart` の handler と依存の組み立てを共有する)、daemon.log の行 |
| 3 | Web UI: `session_status` の最後の自動の再起動と、Status 画面の表示 |

### 段 1: 判定の材料

- **完了条件**:
  - run の記録が名乗りの版を持ち、同じ sid の CLI の hello で変わらない
  - 版の比較が、片方の軸が読めない時に「古い」としない
  - §9 の各条件が、プロセスの `startedAt` より前に始めた task・teammate を数えない
  - Cron の組み立てが、one-shot の発火、`CronDelete`、recurring の期限 (3 日と 7 日の文) で予定を消す

### 段 2: 見回りと再起動

- **完了条件**:
  - 1 回の見回りで再起動するのは 1 つで、直前の読み直しで外れたものを再起動しない
  - A6 の繰り返しの防止が効く (再起動の後も古いセッションを、入っている版が変わるまで選ばない)
  - daemon の終了中・起動コマンドの設定の無い時・同時の起動の上限で見送る

### 段 3: Web UI

- **完了条件**: 自動で再起動したセッションの Status 画面に、時刻と理由が出る

### 実装の時に確かめること

- prompt なしの resume が request を送らないこと (issue の前提。hooks module の `session.start` の処理と、他の plugin の `SessionStart` が会話に文を足しても request は起きないこと)
- 待機中の main で background の subagent が動いている時の `sessions/<pid>.json` の `status`
- in-process の teammate が resume で戻るか (戻らなければ、プロセスで区切る A14 の前提が成り立つ)

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| 外したいセッションを指定する手段を設ける | resume はコンテキストに影響しない (kawaz 2026-12-11) |
| module の版を daemon 自身の版と比べる | plugin を更新していない config dir のセッションは、再起動しても版が上がらず、繰り返し再起動される |
| module の版に `SessionEntry.ccmsgVersion` を使う | セッションの Bash から実行した CLI の hello で、その config dir の最新の版に上書きされる |
| fold の background・teammate の値を transcript 全体のまま除外に使う | 前のプロセスの Monitor と、終わった teammate が残り、そのセッションが永久に外れる |
| Cron を `Stop` hook の入力の `session_crons` で知る | module は `classic.*` を使わない (DR-0039 §1)。組織管理下の環境では user tier の `classic.*` が読まれない |
| 1 回の見回りで対象を全部再起動する | 端末が一度に開き、起動コマンドの失敗が一度に広がる (A2) |

## Consequences

- 自動で再起動したセッションの端末は閉じ、resume したセッションは起動コマンドが開く新しい端末 (組み込みでは hyoui) に載る。hyoui に居なかったセッションでは、その端末のタブで claude が終了する (A16)
- 起動時の引数のうち起動の入力に無いもの (`--settings`、`--plugin-dir`、permission mode 等) は起動コマンドの既定になる (DR-0028 restart の Consequences と同じ)
- 古い版のセッションは、版が古くなってから最大で「最後の turn から 6 時間」と「見回りの順番待ち」の後に新しい版になる。1 回に 1 つのため、候補が多いと全部が終わるまでその数の時間かかる (A2)
- fold が終わりを読まない background の task (issue `2026-12-10-task-notification-without-queue-operation`) と終わった teammate を持つセッションは、今のプロセスの間は外れ続ける。次に手で再起動すると外れなくなる
- facts を送れないセッション (module が無い、古い版の口を消した後の古い版の module) は自動で再起動されない (A8)
- 起動コマンドが別の claude を使うセッションと、plugin を更新していない config dir のセッションは、1 度再起動された後、入っている版が変わるまで再起動されない (A6)
- 再起動の間 (停止から resume の名乗りまで) は、そのセッションの登録が外れ、Status 画面が一度消える (DR-0028 restart と同じ)

## 関連

- [issue 2026-12-11-auto-restart-stale-idle-sessions](../issue/2026-12-11-auto-restart-stale-idle-sessions.md): 本 DR の決定の元
- [DR-0028](./DR-0028-session-kill.md): restart の手順と結果の表示
- [DR-0018](./DR-0018-session-launcher.md): 起動コマンドと組み込みの起動コマンド (hyoui)
- [DR-0043](./DR-0043-sidebar-folds-and-globals.md) §5.3・§6: Claude Code の版と `claude_update`
- [DR-0071](./DR-0071-module-pipe-connection.md): module の名乗りと古い版の口 (段 6)
- [DR-0074](./DR-0074-macos-login-identity.md): ログインと「各セッションは自動で再起動しない」
- [DR-0077](./DR-0077-watch-tool.md): `watch` の登録簿と `owner: "cwd"` の移動
- [findings 2026-10-25-cron-schedule-persistence](../findings/2026-10-25-cron-schedule-persistence.md): Cron / ScheduleWakeup の予定と resume
- issue `2026-12-10-task-notification-without-queue-operation`: fold の background の取りこぼし
