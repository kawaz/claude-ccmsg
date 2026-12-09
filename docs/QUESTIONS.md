# 裁定・確認待ち一覧 (ユーザ用)

## 運用規約

<details>
<summary>ゼロコンテキストエージェント向け（本セクションは消さない）</summary>

- 裁定・確認待ち項目は「1 項目 = 1 ラベル = 1 セクション」で記載する
- ラベル形式: `XX-Q1`（バッチやセッション内で一意な短いプレフィクス。`Qn` 単独の使い回し禁止、長期一意性は不要）
- 依頼形式: 「👺XX-Q1 の裁定お願いします」（参照用途ではラベルに 👺 を付けない。誤陽性でユーザのハイライト／アラームを汚さないため）
- チャット提示と同一ターンで本ファイルへ記録し、パス指定コミットする（push はリリース窓に同乗）
- 裁定が下りたら該当セクションを即削除し、内容を正規の記録先（DR / issue / journal / close_reason）へ反映する。本ファイルは常に「現在待ち」のみを持つ
- 確認系 (C) も滞留させない: チェックが揃ったら即削除、放置が続く低リスク項目は登録ごと落とす (kawaz)
- 参照は Markdown リンク `[]()` で提示する（リポジトリ内は相対パス、リポジトリ外はフルパス）
- 初版質問・依頼は短く書く（ユーザから詳細を求められたら本ファイルに追記し、チャットで 👺 ラベルを付けて再依頼する）
- **選択肢・確認項目は `- [ ] a: …` 形式（チェックボックス + ラベル）で書く**（Q / C で記法を分けない）。回答はチェックを付ける方法でも「XX-Q1a」と文字で返す方法でも受け付ける（複数まとめてチェックし「チェックしたよ」の一言で済ませる運用を想定）
- **選択肢のラベルは半角英小文字と数字のみ**（`a`, `b`, `c` …）。掘り下げる場合は親ラベルにハイフンで子を付け、英字と数字を交互に使う（例: `a1` の子は `a1-a`, `a1-b`、`a1-b` の子は `a1b-1`, `a1b-2`）。`α β γ` や丸数字など、回答で入力しにくい文字は使わない

</details>

## 裁定待ち

### WT-Q6 `when: always` のコマンドが異常終了した時の次の起動

通知の tool ([issue](issue/2026-12-08-watch-tool-command-output-to-context.md)) で、`restart.when: always` (定期実行) のコマンドが終了コード 0 以外で終わった時に、次の起動をいつにするか。`on_error` の異常終了は「1 秒から倍々、上限 5 分」で決定済み。

- [ ] a: `interval` のまま次を起動する (推し)。定期実行は次の回がそのまま再試行になり、続く失敗は `fail_after` で通知されるため、別の間隔の規則を足す理由が無い
- [ ] b: `on_error` と同じく 1 秒から倍々に延ばし、上限を `interval` にする。失敗が続く間も `interval` より頻繁には起動しないが、直後の再試行が速くなる。規則が 2 種類混ざる

### WT-Q7 項目と値の名前の最終確認

通知の tool のスキーマの項目と値を、次の名前で DR にする。変えたいものがあれば指定してほしい。

| 項目 | 値 |
|---|---|
| `op` | `run` / `abort` / `status` |
| `restart.when` | `never` / `on_error` / `always` |
| `restart.scope` | `process` / `session` / `cwd` |
| `restart.handoff_delay` / `interval` / `timeout` | 期間 (`5m` 等) |
| `message.unit` | `chunk` (実行中の出力を随時) / `run` (1 回の実行の出力全体) |
| `message.notify` | `changed` / `nonempty` |
| `message.matcher` / `ignores` | 正規表現の配列 |
| `message.debounce` | 期間 |
| `message.queue` | `all` / `last` |
| `message.fail_after` | 回数 |

- [ ] a: このままでよい
- [ ] b: `message.unit` の `chunk` を `stream` にする。`chunk` は出力の切れ目の大きさに見えるが、実際は「実行中に届いた出力を debounce で区切って随時通知する」動作で、`run` との対比は「流れながら / 実行ごと」であるため (統括はどちらでもよいが、b の方が意味が伝わると考える)

### NS-Q1 エージェントツリーで、subagent が動作中か・終了したかを何で決めるか

孫以下の subagent が、時間のかかる tool の実行中に 2 分で「終了」と表示される問題 ([issue](issue/2026-12-08-nested-subagent-stopped-by-mtime.md))。イベントを確認した結果 ([findings](findings/2026-12-09-subagent-start-stop-events.md))、`SubagentStop` は kill で届かず 1 回の run で 2 回来ることもあるため終了の合図に使えない。一方、module は既に「いま turn を実行中の subagent」の一覧 (agentId 付きの `turn.start` / `turn.complete` から作る。kill でも外れる) を daemon に送っており、エージェントツリーだけがそれを使っていない。

- [ ] a: 動作中かは module が送る実行中の一覧だけで決め、transcript の更新時刻は使わない。一覧に無い agent は、終了の記録 (meta.json の `finished`、`<task-notification>` の状態、深さ 0 は fold の background の状態) があれば終了 (灰色に打ち消し線)、無ければ inactive (灰色のみ)。完了の後に再開した agent は一覧に戻るので動作中になる。深さ 0 も同じ規則にする (推し)。「いま動いているか」はイベント、「どう終わったか」は記録と、問いごとに正しい情報源が 1 つずつで、新しい合図を足さずに既存の経路だけで済む。module の無いセッションでは動作中を示せない (module 前提の方針どおり)
- [ ] b: a に加えて、module の一覧が無いセッションだけ transcript の更新から 2 分を動作中とみなす。module の無いセッションでも動作中が出るが、そこでは今回の誤表示がそのまま残り、判定の経路が 2 つになる
- [ ] c: 終了の状態もイベントから取る (module が送る一覧に終了の状態を足す)。記録より数秒早く反映されるが、module と facts の型の変更が要り、workflow の member と teammate では終了の状態のイベントが来ないため記録も結局要る

### HP-Q1 接続相手の pid の再利用による、セッションの取り違えへの対処

daemon は接続相手の pid (またはその親の pid) を `sessions/<pid>.json` と突き合わせて、どのセッションからの接続かを決めている。終了したセッションの記録が残ったまま、同じ pid が別のプロセスに再利用されると、悪意が無くても別のセッションと取り違えうる ([issue](issue/2026-11-27-http-op-peer-pid-reuse.md))。古い版の口 (`http.sock`) だけでなく、今の版の module の接続 (`module_hello`) も同じ突き合わせをしている。

- [ ] a: プロセスの開始時刻が記録の作成時刻より前であることを確かめ、満たさない記録は使わない (推し)。偶発の取り違えを止める最小の追加で、macOS と Linux の両方で取れる。`pidversion` (b) は記録に入っていないため、b でも結局この比較が要る
- [ ] b: macOS では `LOCAL_PEERTOKEN` の audit token から pid と `pidversion` の組を取り、照合の基準も別に決める
- [ ] c: 対処しない。頻度が低いとみなし、DR-0046 §5 の守れない範囲として記録する

## 確認待ち

### BT-C1 btw の過去の問答の写しと TL の表示

btw の実環境の確認項目 ([issue](issue/2026-11-23-btw-leftovers-after-fork-migration.md)) のうち、実データでは判定できず、実物の daemon の状態を変える (または画面を見る) 必要がある 2 点。旧方式の btw を使ったセッションが 3 つ残っている (2026-11-22 に btw を使ったもの)。

- [ ] a: 2026-11-22 に btw を使ったセッションのどれかを webui で開くと、過去の btw の問答が TL に質問と回答として出る (開いた後に統括が `daemon.log` の `btw_copy` と `<sid>.btw.jsonl` の削除を確かめる)
- [ ] b: btw を使ったことのあるセッションの TL に、btw の fork の終了の行 (task-notification 等) が出ていない
