# DR-0020: Status タブとセッションの状態の抽出 (workflow / background / TODO / context)

Status: Accepted (ST-Q1..2 裁定 2026-07-16)。§3.1 の fold が読む行の源 (tail から push へ) は [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §5 が定める
Date: 2026-07-16
Sponsor: kawaz

## 1. 背景

TUI の Claude Code は画面下部に workflow リスト / background タスク / TODO リストのステータスを常時表示するが、ccmsg webui にはこれが無く、セッションが「作業中なのか、idle で何かを待っているだけなのか」が分からない (kawaz)。

必要なデータは daemon が既に配信している transcript jsonl に tool call として全部記録されている (Workflow / Agent / TaskCreate / TaskUpdate / Monitor / Bash background)。
不足しているのは抽出と表示 UI のみ (抽出は daemon 側で行う、§ 3.1)。

## 2. スコープ

### 2.1 やること

- **表示場所 (ST-Q2 裁定 = 両方、kawaz)**:
  - **Status タブ**: SessionView のタブ列に Status を増やす。中身はセッションが何で、今何で動いているかと、セッションへの操作 (Addendum 2026-11-09)
  - **TL 下余白の常駐ミニパネル**: 走行中 workflow の要約。タップで Status タブへ遷移
- **抽出** (daemon 側、§ 3.1): transcript jsonl から status 関連イベントを全量抽出し、畳み込んで現在ステータスを導出
  - **TODO リスト**: TaskCreate / TaskUpdate の tool call から task id → {subject, status, owner} を再生。pending / in_progress / completed 別に表示 (TUI 同等)
  - **workflow**: Workflow tool call (起動) と task-notification (完了) を突合して走行中 / 完了を判定。meta.name / phases があれば表示
  - **background タスク**: Monitor / Bash run_in_background / Agent (background) の起動と完了通知を突合
- **workflow / background / TODO の表示**: Status タブには一覧を出さない (Addendum 2026-11-09)。workflow と agent は Timeline の agent tree、走行中の数はサイドバーのミニバッジと TL 下のミニパネルが出す
- **サイドバー SESSIONS 行のミニバッジ** (Phase 分離): `wf:1 bg:2 todo:3/5` 程度の要約表示

### 2.2 やらないこと


- セッションへの操作 (task の変更・workflow の停止等)。表示のみ
- TUI との完全一致 (transcript に現れない内部状態は追わない)

## 3. 設計判断

### 3.1 データソース = daemon 側抽出 (ST-Q1 裁定、kawaz)

webui 側の transcript fold (読み込み済み範囲だけ) 案は棄却。**daemon が transcript jsonl を grep 相当で絞り込み → jsonl parse → strict フィルタで status 関連イベント(TaskCreate / TaskUpdate / Workflow / Monitor / Agent / task-notification) だけを全量抽出**して返す。ファイル全走査でも対象行の抽出は一瞬で終わる想定 (kawaz)。

- 新 op (例 `session_status`): 初回は全量スキャンして畳み込み済み or 生イベント列を返す
- **追加分は逐次 push**: 新しい status イベントが現れたら subscribe 中の webui へ push する。行の源は module から push される会話の行 ([DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §5)
- **fold を持つのは live のセッション**: hooks module の run が名乗っているセッション。live になった時に jsonl を頭から 1 回読んで fold を作り、購読の有無にかかわらず保つ (購読は push の宛先を決めるだけ)。live でないセッションの `session_status` はファイルの 1 回の走査で答え、その購読には push が無い ([DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §3 / §5)
- これにより webui の読み込み範囲問題 (旧 ST-Q1) は消滅。畳み込み (イベント列 →
  現在状態) を daemon / webui どちらでやるかは Phase 1 の実装時判断 (protocol を薄く保つなら webui 側 fold、転送量を絞るなら daemon 側)

## 4. Phase 分割

| Phase | スコープ |
|---|---|
| Phase 0 | 本 DR + ST-Q1 裁定 |
| Phase 1 | daemon 抽出 op + 逐次 push + fold (テスト込み) |
| Phase 2 | Status タブ UI |
| Phase 3 | サイドバー ミニバッジ |

## 5. 関連

- kawaz (要件、タブ配置の裁定)
- DR-0009 (transcript access) — データ経路の正本
- DR-0010 (timeline markdown) — transcript parse 層の前例

## Addendum 2026-07-18: model / effort 表示 (kawaz)

セッション自身とチームメイトの現在 model・effort を Status タブ + TL ミニパネルに表示する (DR-0020 の延長、独立 DR は立てない)。

- データ源: transcript jsonl の assistant 行 — `message.model` (foldContextUsage が既に採用) と top-level `effort` (実測: assistant 行のみに付く。CC バージョンによっては欠落 = optional)。チームメイトは `<sidDir>/subagents/agent-*.meta.json` の`model` (spawn 時固定、`[1m]` 付きの生値) を snapshot 時に読む。agent 側の実際の model と effort は agent tree のノードが持つ (Addendum 2026-11-06)。
- 表示は「transcript 上の最新観測値」でありリアルタイム保証はない (context 表示と同じ位置づけ)。
- 転送形: `SessionContextUsage.effort?` を追加、`SessionTeammate.model?` を追加。
  いずれも optional なので旧クライアント互換。

## Addendum 2026-08-12: subagent の TODO を task_reminder attachment から取る

§ 2.1 の「TaskCreate / TaskUpdate の tool call から再生 (TUI 同等)」は「1 セッション =
1 transcript jsonl に全部載っている」を暗黙の前提にしていたが、subagent (worker) のTaskCreate / TaskUpdate は `<sidDir>/subagents/*.jsonl` に書かれ、main の jsonl には現れない。タスクストアは main / worker で共有 (実測: id は単一カウンタ、双方向にTaskGet できる) なので、TUI は worker 分も含めて表示する = 従来の fold は「TUI 同等」を満たしていなかった。

- **データ源**: main の transcript に harness が注入する`{"type":"attachment","attachment":{"type":"task_reminder","content":[...]}}` 行。
  item は `{id, subject, description, activeForm, status, owner, blocks, blockedBy}`。
  worker のタスクが main 側に現れる唯一の経路。
- **適用は upsert のみ、削除はしない**: content は全ストアの snapshot ではない(実測: 直近バッチだけが載り、そのバッチが全部 completed になると空になる。それ以前のタスクは content から消えても id は生きたまま)。空 content を「タスク無し」と解釈するとtool_use fold が正しく記録したタスクを消すため、削除は `TaskUpdate status:"deleted"` の専権のままとする (deleted は attachment に載らないので競合しない)。
- **blockedBy / blocks は置換**: TaskUpdate は `addBlockedBy` の「足す」形だが attachment は両方向の完全な list を持つ (addBlockedBy しか呼ばれていないタスクに逆向きの `blocks` が入る)。attachment 側を権威として置換する。
- **subagents/*.jsonl の全走査は採らない**: agent 数に比例した走査コストを毎 fold 払う必要がある一方、attachment だけで受け入れ条件 (worker タスクが Status / dump に出る) を満たせることを実 transcript で確認した。
- **既知の限界**: attachment は生成から注入までに遅延があり、直後の tool_use が進めたstatus を一瞬巻き戻して見せうる。次の reminder か次の TaskUpdate が後勝ちで正すため収束する。

## Addendum 2026-10-25: プロセスの稼働時間と Claude Code の版 (kawaz)

- **稼働時間**: そのプロセスの起動からの経過。データ源は Claude Code の `sessions/<pid>.json` の `startedAt` (agents の行に既に載っている)。resume は新しいプロセスなので、そこから数え直す。書式は webui が経過を出す既存の `formatDuration` (メッセージバブルの相対時間、応答中の経過と同じ `5s` / `1m12s` / `5h12m` / `2d15h`) に揃え、個別の書式を作らない。Status タブに `UPTIME` の行、TL 下ミニパネルの ctx 行の末尾に出す。Status タブはタブを開いた時点の値で、開いている間は更新しない。
- **Claude Code の版**: 同じ `sessions/<pid>.json` の `version` (プロセスごと。2 つの config dir の全ファイルにあることを 2026-10-25 に確認)。agents の行に optional の `version` として載せる。TL 下ミニパネルの ctx 行の末尾にそのセッションのプロセスの版として出し、ホストの版は DR-0043 §5.3 (GLOBALS) に出す。transcript の各行の `version` は採らない: プロセスの記録の方が「今動いているプロセスの版」を直接言う。
- ctx 行は `15% / fable-5-1[1m] / low / 51m37s / ccmsg v0.212.1 / claude v2.1.317` の形 (kawaz 2026-11-06)。区切りは ` / `。
  - 先頭は context の使用率。window が分からない間 (hooks module の無いセッション) は率の代わりに token 数 (`120k`)。
  - 次に model と、その直後の角括弧に context window の大きさ (`[1m]` / `[200K]`、window は model の属性)。model は transcript の最新の assistant 行 (非 sidechain・非 synthetic) の `message.model` から `claude-` を落とした実際に適用された model ID `fable-5-1` で、hooks module が名乗る起動時の別名 (`fable[1m]`) は使わない。window が分からない間は角括弧を付けない。
  - 次に effort、稼働時間。
  - `ccmsg v<版>` はそのセッションで動いている ccmsg の版で、peer の行の `ccmsg_version` (そのセッションの client が hello で名乗った版)。名乗っていなければ出さない。
  - `claude v<版>` はそのセッションのプロセスの Claude Code の版 (上の agents の行の `version`)。行に版が無ければ出さない。hover の説明に、これがプロセスの版であることと、GLOBALS のホストの版が分かればそれとの比較 (`the host has v2.1.318 installed` / `the host has the same version installed`) を書く。`ccmsg v<版>` の hover もそのセッションの ccmsg であることを書く。
  - 2 つの版は、その版の CHANGELOG の節を新しいタブで開くリンク ([DR-0048](./DR-0048-changelog-and-version-links.md) §5)。hover の説明の最後の行にリンク先を書く。
  - 使用率 (`15%`) は、表示する整数の % が 80 を超えたら警告色 (`--warn`)、90 を超えたら危険色 (`--danger`) で描く (kawaz 2026-11-23。80% ちょうどは色なし、90% ちょうどは警告色)。色を決める関数 (`contextFillTone`) は 1 つで、色は版の警告 (`ctx-part-warn` / `ctx-part-danger`) と同じもの。window か使用量が分からない時は色を付けない。Status タブの CONTEXT のゲージは色を付けない。
  - assistant 行がまだ無い間 (context の観測が無い間) も、残りの部分 (稼働時間と版) だけの行を出す。
  - 幅に収まらない時 (iPhone) は省略記号で切らず、` / ` の区切りでだけ折り返す (各部分の中では折り返さない)。
  - ctx 行の次の段に、そのセッションのリポジトリと workspace とセッションの名前を 1 行で置く (kawaz 2026-11-18「TLの下にパス表示してもらったが、パス不要。`[owner/repo](ghurl) (@branch)?` にして」、kawaz 2026-11-23「`@` 手前のスペース無しに。右側に session.name を表示して」)。パスは出さない。例 `kawaz/claude-ccmsg@main fix the parser`: リポジトリ名 (peer の行の `repository` の `owner/name`) がそのリポジトリのページ (`repository.url`) へのリンクで、新しいタブで開く (版のリンクと同じ作り)。その直後に空白を挟まず `@<ws>` (サイドバー SESSIONS 行と同じ語彙: peer の行の `vcs.workspace` = jj の workspace / git の worktree の名前、それが無ければ `vcs.branch` = checkout している branch / bookmark。リンクにしない)。どちらも無ければ `@…` を付けない。その右に空白 1 つを挟んでセッションの名前 (Status タブの NAME と同じ値と出どころ: 生きている agent の `name`、無ければブックマークの title)。名前が無ければ何も足さない。ページの URL が無い、または `http:` / `https:` でない時は名前を文字だけで出す。`repository` が無い (リポジトリの情報が取れない) 時や peer の行が未着の間は、リポジトリと workspace の部分を出さず、セッションの名前があれば名前だけの段にする (パスや「—」には落とさない)。名前も無ければ段を出さない。ctx 行が無い間は段を出さない。hover の説明は付けない。文字の大きさ・色・フォントは ctx 行に合わせ、幅に収まらない時は折り返さず末尾を省略する。パネル自体は pointer-events を取らず、リンクだけが押せる。agent の TL でもそのセッションのリポジトリと workspace を出す。
  - パネルの全部の行 (ctx 行、リポジトリの段) は、右下の入力欄の FAB と重ならない。FAB が出ている間 (隠れていない、入力欄を開いていない) だけ、パネルの右に FAB の幅と余白 (`--composer-fab-*`) を空け、ctx 行はその幅で折り返し、他の行はその手前で省略する。決めはパネルに 1 か所だけで、行ごとの幅は持たない (kawaz 2026-11-18)。

### 状態行の class と `data-part` (外から名指しするための名前。userscript や CSS が使う前提で、変えない)

TL の一番下の状態行の部品は、class で辿れるものは class のまま、class では区別できない部品にだけ `data-part="<名前>"` を付ける (同じ目的の印を 2 重に付けない。見た目には効かない)。

| 部品 | 名指しの仕方 |
|---|---|
| 状態行の入れ物 | `.tl-status-mini` |
| 行 | `.tl-status-mini-line` と `.tl-status-mini-<kind>` (`context` / `repo`。走っている workflow の名前の行と teammate の名前の行は出さない、kawaz 2026-11-24) |
| repo の行の `owner/repo` | リンクなら `.tl-status-mini-repo a.ctx-link`。リンクでない時は `span[data-part="repo"]` |
| repo の行の `@<ws>` (`@` を含む) | `[data-part="ws"]` |
| repo の行のセッションの名前 | `[data-part="session-name"]` |
| context 行の各部品 | `.ctx-part[data-part="fill"]` (使用率) / `model` / `effort` (無ければ出ない) / `uptime` (稼働時間) / `ccmsg` (ccmsg の版) / `claude` (Claude Code の版) |

## Addendum 2026-11-09: Status タブの中身と見せ方 (kawaz)

Status タブはセッションが何で、今何で動いているかと、セッションへの操作だけを持つ。上から次の順に置き、上ほどよく見るものにする。

1. **計器**: 地の色を変えた 1 つの区画に LIVE / MODEL / EFFORT / CONTEXT (この順。CONTEXT は 3 つの下に区画の幅いっぱいで置く)
   - LIVE は大きい字と点。点は応答中なら塗って明滅、待ち (`waiting`) は警告色、idle は灰色の塗り、hooks module の名乗りが無ければ中抜き
   - MODEL / EFFORT は押すと選べる値 ([DR-0041](./DR-0041-request-model-effort-override.md) §6.4)
   - CONTEXT は使用率の文字と、window に対する割合の `<meter>` (window か使用量が分からない間は出さない) だけ。model と effort はすぐ下の MODEL / EFFORT が出すので、meter の横には書かない。hover の説明は ctx 行と同じ
   - LIVE / MODEL / EFFORT は同じ行に並び、名前どうし・値どうしの高さが揃う (値のセルの高さを 3 つで同じにする。LIVE の字の大きさや、値の印 📌 / ⏱️ の絵文字の行の高さで、セルごとに高さが変わらない)
2. **セッション情報** (見出し付きの区画。セッション操作・危険ゾーンと同じ見出しの形): 1 つの表に NAME (最初から入力欄、[DR-0047](./DR-0047-session-rename-via-command-run.md) §4) / CWD / REPOSITORY / HYOUI_SESSION_ID / SESSION_ID / PID / CCMSG / KIND / ENTRYPOINT / STARTED / UPTIME (この順)、その下に ENV (畳み、開いた時に取得、機微な値は伏せ字)
   - ENTRYPOINT は何からそのセッションのプロセスが起動されたかで、Claude Code の記録 `<config dir>/sessions/<pid>.json` の `entrypoint` を agents の行に載せたものを Claude Code の綴りのまま出す (`cli` / `claude-desktop` / `claude-vscode` 等、知らない値もそのまま。記録に無ければ `—`)
   - REPOSITORY はリポジトリの web のページの URL をそのまま出し、そのページへのリンクにする。forge を問わない (GitHub / GitLab / Bitbucket / 自前のもの)。peer の行の `repository.url` で、daemon がセッションの cwd から求める: origin の remote (無ければ唯一の remote) の URL から認証情報・`.git`・末尾の `/` を除き、ssh / git / scp 形式は `https://<host>/<path>` に直す (ssh の port は web の port ではないので落とす。ssh config の host の別名はそのまま出る)。remote が無ければ checkout の置き場 `repos/<host>/<owner>/<repo>` から作る。どちらも無ければ `—`
3. セッション操作 ([DR-0028](./DR-0028-session-kill.md) の restart の webui)
4. 危険ゾーン

- 計器の区画は見出しを持たない (地の色の箱が区切り)。それ以外は見出し付きの区画で、区画どうしを横線で区切らない
- ENV の畳みは上に線を引かない (セッション情報の表の続き)。開閉の印 (▶ / ▼) は決まった幅の箱に描き、開いた中身はその幅だけ字下げして、見出し「ENV」の頭の字の位置から始める

- background タスク・TODO・workflow・agent の一覧は出さない (kawaz「ステータス画面で邪魔に感じる以外の気持ちで見たことが一度もない」)。agent の TL への入口は Timeline の agent tree が持ち、走行中の数はサイドバーのミニバッジが出す。`session_status` の購読は context・subagents・touched_files 等のために続ける
- セッション情報の表は「名前・コピー・値」の 3 列で、値の列は全行で揃う (subgrid)。表を分けない (分けると表の境目に行間より広い隙間が出る)。コピーは値の左の小さな四角 (重なった 2 枚の紙の絵、押すと ✓)。値を持つ全項目 (NAME / CWD / REPOSITORY / SESSION_ID / PID / HYOUI_SESSION_ID / CCMSG / KIND / ENTRYPOINT / STARTED / UPTIME) に付け、表示している文字列をコピーする。値が無い (`—`) 行は四角の場所を空ける。計器の値は押すと選べる等の別の操作を持つのでコピーを付けない
- ENV は「名前」と「値」の 2 列 (subgrid)。名前の列は最も長い名前の幅 (表の幅の 30% が上限、超える名前はその中で横スクロール)、値の列は残り全部。見出しの行 (「名前」「値」) は置かない。件数は検索で絞れている間だけ「N 件中 M 件」と出し、絞っていない間は出さない (pid は表の PID が出す)。各行の値のセルの中、値の左にコピーを付け (コピーは独立した列ではない)、伏せ字の行も実値をコピーする。名前・コピー・値は行の高さの中央に揃える (コピーの四角は文字の 1 行より背が高いので、上揃えだと文字だけ上に寄る)
- セッションのタブは Files / Timeline / Status / Terminal の順 (Terminal はそのセッションが端末を持つ時だけ出る)
- **終了済みのセッションと、状態を読めないセッション** (kawaz 2026-11-24): Status タブは常に上の枠 (計器・セッション情報・シークレット・セッション操作・危険ゾーン) で描く。生きているセッションの記録 (peers の行・agents の行) にも栞・Session Search のヒットにも無いセッション、状態の購読が断られたセッションでも、エラーや状況の説明の文に置き換えない。生きているセッション (peers か agents の行に居る) の購読が断られた時だけ、枠の頭に「Status を読み込めません: <理由>」を枠と一緒に出す (不具合を見えるままにするため)。終了済みのセッションの購読が断られた時は何も言わない。取れない値はそれぞれの空の時の決まりのまま (`—`、名前の入力欄は空) で、セッションが生きていなくても使える操作 (シークレット・セッション操作・危険ゾーンの各行) はそのまま出す。セッションが終わったことは値の空き (LIVE の中抜きの点と `—` 等) で分かるので、それを言う文は出さない。「読み込み中…」は購読して状態を待っている間だけ出す
  - 生きているセッションの記録にも栞・Session Search のヒットにも無いセッション (終わって peers の行と agents の行から消えたもの。開いたまま終わった時も) は、webui がその sid で `session_search` を 1 回引き、見つかったヒットを Session Search から開いた時と同じヒット (`searchHit`) として持つ (人に Session Search から開き直させない)。それで Status は transcript を畳んだ状態を購読し、NAME は transcript が記録する名前 (ヒットの title) になり、CWD はヒットの cwd になって「新セッションを起動」・fork がその cwd で使え、Timeline のタブも transcript を読む。見つからなければ枠のまま値は空で、cwd が無いので起動と fork は押せない (その行の既存の説明のとおり)。期間では絞らない (sid が 1 つの transcript を名指すので、daemon は sid でファイルを絞ってから読む)
- 値の長さでは折り返さない。1 つの値が長いだけのセル (CWD、SESSION_ID、ENV の名前と値など) は 1 行に置き、セルより長ければスクロールバーを出さずに横へスクロールする。値の長さで行の高さが変わらない (kawaz: 折り返しで表に縦の隙間が出るのを避ける)。意味のある改行は残す: ENV の「コロンを改行で表示」を選んだ時の各要素、値そのものが持つ改行、結果の stdout / stderr の行
- セッション情報の表は、タブの幅に依らず名前と値を 1 行に並べる (kawaz 2026-11-24。ENV と同じ並べ方で、狭い幅でも名前を値の上に置かない)。名前の列の幅は広い幅と同じで、長い値は上の決まりのとおり値の側が横にスクロールする
- 色はすべて app.css のトークンで塗る。状態の色は `--success` / `--fg-success` / `--warn` / `--fg-warn`

## Addendum 2026-11-06: agent tree のノードの名前・実際の model・effort (kawaz)

Timeline の 🤖 バブル (SendMessage / spawn / relay) は名前の右に、その agent が実際に動いている model と effort を `(fable-5-1/low)` の形で出す。バブルは agent を名前で引くので、agent tree のノード (`AgentTreeNode`) が次の 3 つを持つ。いずれも optional。

- `name`: meta.json の `name` (Agent call の `name`)。kind を問わず載せる。`teammate_name` は teammate の TL リンクの識別子として別に持つ
- `running_model`: agent の transcript (`agent-<agentId>.jsonl`) の最新の非 `<synthetic>` assistant 行の `message.model`。meta.json の `model` は subagent では spawn の alias (`sonnet[1m]`) のままなので、実物はこちら
- `effort`: 同じ行の top-level `effort`

transcript は末尾 128 KiB だけを読み、その中で最後の assistant 行を探す。見つからなければ両方とも無し (全文は読まない。agent の数だけ毎 snapshot 読むので読む量に上限を置く)。読んだ結果は transcript の mtime / size で memo する。

webui は agent tree を走査して 名前 → 表示の綴りを作る。model は `running_model`、無ければ meta.json の `model`、どちらも無ければ spawn の Agent call が渡した `model`。effort は `running_model` と同じ行の値なので、`running_model` がある時だけ付ける。綴りは ctx 行と同じ `shortModel`。同じ名前の agent が複数いれば `last_activity_ms` の新しい方。

## Addendum 2026-11-06: agent tree パネルの行 (kawaz)

TL 横の agent tree パネルの Agents の節は、teammate と subagent を分けずに 1 つに並べ (kawaz 2026-11-26「チームメート機能自体が legacy 扱いになって基本できることも変わらなくなるので、ccmsg でも区別不要」)、state ごとの区画 (`active (2)` / `idle (18)` など) に分ける。区画は上から次の 4 つで、行は自分の state、配下に働いている agent (`active` / `running` / `progress` / `spawned`) がいればその働いている state (実効の state) で入る。

1. `active`: `active`・`running`・`progress`・`spawned`。`spawned` (起動の指令で動いている teammate) は `active` (2 度目以降の指令で動いている) と同じ区画に入れ、行のドットも `active` と同じ色と動きにする。daemon の state の値は `spawned` のまま (kawaz 2026-11-24「区別する意味はほとんどないだろ」)
2. `idle`
3. `completed`: `completed`・`done`・`stopped`・`killed`・`failed`・`error`。失敗したものもここに入れ、行のドットは失敗の色 (`--danger`) のまま。失敗だけの区画は作らない
4. `unknown`: 上のどれでもない state

- 区画の中は model の見出しで分け、見出しの下に最上段の行を並べる (kawaz 2026-11-26「name にはほとんど興味がなく、model / effort の方が関心が高い」)。見出しは開閉しない小見出し
  - model は 🤖 バブルの `(model/effort)` (`agentEngineLabel`) と同じく、実際に答えている `running_model`、無ければ meta.json の `model`。見出しの語も同じ綴り (`shortModel`: `claude-` を落とし、`[1m]` は残す) で、綴りが違えば別の見出し
  - 見出しの並びは mythos・fable・opus・sonnet・haiku の系統 (語が系統の名前か `<系統>-` で始まる) の順、それ以外を名前の順、最後に model の分からないもの (見出しは `model 不明`)
  - 見出しの中は effort の高い順 (max・xhigh・high・medium・low・分からないもの)、同じ effort の中は daemon の並び (種類によらず `last_activity_ms` の新しい順、DR-0025 §2)
  - effort は `running_model` と同じ行の値で、`running_model` が無ければ分からないものにする (推測で埋めない)
- 空の区画は出さない
- 節の見出しは `Agents (N live / M)`。`N` は行の state が `active` / `idle` / `spawned` / `running` / `progress` のもの、`M` は最上段の行の数
- 最上段の行は `● [effort] 経過時間 名前` (kawaz 2026-11-30「[effort] 28m name のならびにして」)。model は見出しが示すので行に出さない。effort が分からなければ `[effort]` を出さない
- 配下の行 (子の agent) は見出しに入れず親の下に並べ、`● 経過時間 名前 (model/effort)`。`(model/effort)` は 🤖 バブルと同じ綴りで、同じ関数 (`agentEngineLabel`) が作る。effort が無ければ model だけを括弧に入れる
- 行に状態語は出さない。区画名が状態を示す。代わりに最終活動 (`last_activity_ms`) からの経過時間を、最も大きい単位 1 つ (切り捨て) の `28m` / `3h` / `2d` の形 (`formatCoarseDuration`、60 秒未満だけ `45s`) で薄い色で出す (kawaz 2026-11-30「時間は 1 ユニット分で良い」)。`last_activity_ms` が無い行は何も出さない。経過時間は応答中の経過時間と同じ 1 秒の tick で、パネルが 1 本だけ張って配る
- 字下げは親子の段差が見分けられる最小限にする (kawaz 2026-11-30「インデントが無駄にデカすぎる」)。model の見出しは区画の開閉ボタンと同じ左端に置き、その下の行は字下げしない (行の頭の caret の枠が見出しとの段差になる)。caret の枠は ▽ / ▶ がちょうど収まる幅、子の行は親の行から 0.5rem 下げる
- 区画の既定は、`active` と `idle` が開、`completed` と `unknown` が畳み。idle は使っていないだけで生きている agent なので開く
- Workflows の member 行は区画を持たないので、drilldown の state (done / running / error など) を行末に出す
- agy の会話 (DR-0066) は Agents とは別の `agy (N live / M)` の節のまま、中を同じ規則の model の見出しで分ける (kawaz 2026-11-30)。見出しは agy に渡した model id の系列名 (`gemini-4-neon-high` の `neon`)、行の `[effort]` は id の末尾の強さ、id に無い古い記録は記録の effort。id の読み方は agy の tool の status と同じ関数 (`agyModelView`、`@ccmsg/protocol` の agy) で、webui もそれを使う。行は `● [effort] 経過時間 名前`、見出しの中は effort の高い順、同じ effort の中は新しい順
