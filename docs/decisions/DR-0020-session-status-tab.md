# DR-0020: Status タブとセッションの状態の抽出 (workflow / background / TODO / context)

Status: Accepted (ST-Q1..2 裁定 2026-07-16)。§3.1 の fold が読む行の源 (tail から push へ) は [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §5 が定める
Date: 2026-07-16
Sponsor: kawaz

## 1. 背景

TUI の Claude Code は画面下部に workflow リスト・background タスク・TODO リストのステータスを常時表示するが、ccmsg webui にはこれに相当する表示がなく、セッションが「作業中なのか、idle で待ち状態なのか」が分かりにくい (kawaz)。

必要なデータは daemon が既に扱う transcript jsonl に tool call として記録されている (`Workflow` / `Agent` / `TaskCreate` / `TaskUpdate` / `Monitor` / `Bash` background)。不足しているのは daemon 側での抽出 (§3.1) と表示 UI である。

## 2. スコープ

### 2.1 やること

- **表示場所 (ST-Q2 裁定 = 両方、kawaz)**:
  - **Status タブ**: `SessionView` のタブ列に Status を追加する。中身はセッションの基本情報・現在の実行状態・セッション操作とする (Addendum 2026-11-09)
  - **TL 下余白の常駐ミニパネル**: 状態行と走行中 workflow の要約を表示し、タップで Status タブへ遷移する
- **抽出 (daemon 側、§3.1)**: transcript jsonl から status 関連イベントを全量抽出し、畳み込んで現在状態を導出する
  - **TODO リスト**: `TaskCreate` / `TaskUpdate` から `task id → {subject, status, owner}` を再生し、`pending` / `in_progress` / `completed` 別に集計する (TUI 同等)
  - **workflow**: `Workflow` tool call (起動) と `task-notification` (完了) を突合して走行中 / 完了を判定し、`meta.name` や `phases` を取得する
  - **background タスク**: `Monitor` / `Bash` (`run_in_background`) / `Agent` (background) の起動と完了通知を突合する
- **workflow / background / TODO の表示**: Status タブには一覧を出さない (Addendum 2026-11-09)。workflow と agent は Timeline の agent tree が担い、走行中の数はサイドバーのミニバッジと TL 下ミニパネルに表示する
- **サイドバー SESSIONS 行のミニバッジ** (Phase 分離): `wf:1 bg:2 todo:3/5` 程度の要約を表示する

### 2.2 やらないこと

- セッションへのタスク操作 (task 変更・workflow 停止等)。表示のみとする
- TUI との完全一致 (transcript に現れない内部状態は追わない)

## 3. 設計判断

### 3.1 データソース = daemon 側抽出 (ST-Q1 裁定、kawaz)

webui 側の transcript fold (読み込み済み範囲のみ) 案は棄却する。**daemon が transcript jsonl を grep 相当で絞り込み → jsonl parse → strict フィルタで status 関連イベント (`TaskCreate` / `TaskUpdate` / `Workflow` / `Monitor` / `Agent` / `task-notification`) のみを全量抽出**して返す。全走査でも対象行の抽出は一瞬で終わる見込みである (kawaz)。

- **初回取得 op** (`session_status`): 初回は全量スキャンして畳み込み済み状態または生イベント列を返す
- **追加分の逐次 push**: 新たな status イベントが現れたら購読中の webui へ push する。行の供給源は module から push される会話行である ([DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §5)
- **fold の保持対象**: fold を常時保持するのは live セッション (hooks module の run が名乗っているセッション) のみとする。live 化時に jsonl を先頭から 1 回読んで fold を構築し、購読の有無によらず維持する (購読は push 先を決めるだけ)。非 live セッションの `session_status` は 1 回のファイル走査で応答し、購読 push は行わない ([DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §3 / §5)
- **読み込み範囲問題の解消**: daemon 側で全量抽出するため、webui 側の読み込み範囲制限問題 (旧 ST-Q1) は消滅する。畳み込みを daemon / webui のどちらで行うかは Phase 1 実装時に判断する (protocol を薄く保つなら webui 側、転送量を絞るなら daemon 側)

## 4. Phase 分割

| Phase | スコープ |
|---|---|
| Phase 0 | 本 DR + ST-Q1 裁定 |
| Phase 1 | daemon 抽出 op + 逐次 push + fold (テスト込み) |
| Phase 2 | Status タブ UI |
| Phase 3 | サイドバー ミニバッジ |

## 5. 関連

- kawaz (要件、タブ配置の裁定)
- [DR-0009](./DR-0009-session-transcript-access.md) (transcript access) — データ経路の正本
- [DR-0010](./DR-0010-timeline-markdown-rendering.md) (timeline markdown) — transcript parse 層の前例

## Addendum 2026-07-18: model / effort 表示 (kawaz)

セッション自身とチームメイトの現在 model・effort を Status タブおよび TL ミニパネルに表示する (本 DR の延長として扱い、独立 DR は立てない)。

- **データ源**: transcript jsonl の assistant 行の `message.model` (`foldContextUsage` が既に採用) と top-level `effort` (実測: assistant 行のみに付き、Claude Code の版によっては欠落する optional 値)。チームメイトは `<sidDir>/subagents/agent-*.meta.json` の `model` (spawn 時固定、`[1m]` 付きの生値) を snapshot 時に読む。agent 側の実際の model と effort は agent tree ノードが保持する (Addendum 2026-11-06)
- **位置づけ**: 表示は「transcript 上の最新観測値」でありリアルタイム保証は持たない (context 表示と同じ扱い)
- **転送形式**: `SessionContextUsage.effort?` と `SessionTeammate.model?` を追加する (いずれも optional のため旧クライアント互換)

## Addendum 2026-08-12: subagent の TODO を task_reminder attachment から取る

§2.1 の「`TaskCreate` / `TaskUpdate` の tool call から再生 (TUI 同等)」は 1 セッション = 1 transcript jsonl を暗黙前提にしていたが、subagent (worker) の `TaskCreate` / `TaskUpdate` は `<sidDir>/subagents/*.jsonl` に書かれ main の jsonl には現れない。タスクストア自体は main / worker 共有 (実測: 単一カウンタ、双方向に `TaskGet` 可能) のため、従来の fold では worker 分のタスクが欠落していた。

- **データ源**: main の transcript にハーネスが注入する `{"type":"attachment","attachment":{"type":"task_reminder","content":[...]}}` 行。各 item は `{id, subject, description, activeForm, status, owner, blocks, blockedBy}` を持ち、worker タスクが main 側に現れる唯一の経路である
- **upsert のみで削除はしない**: `content` は全ストアの snapshot ではない (実測: 直近バッチのみ載り、全件 completed になると空になるが、それ以前の id は生存している)。空 `content` で既存タスクを消さないよう、削除は `TaskUpdate status:"deleted"` の専権とする (`deleted` は attachment に載らないため競合しない)
- **`blockedBy` / `blocks` は置換**: `TaskUpdate` は `addBlockedBy` による追加形式だが、attachment は双方向の完全リストを持つため、attachment 側を正として置換する
- **`subagents/*.jsonl` 全走査の不採用**: agent 数に比例した走査コストを避けつつ、attachment のみで受け入れ条件 (worker タスクが Status / dump に出る) を満たせることを実 transcript で確認した
- **既知の限界**: attachment は生成から注入までに遅延があるため、直後の `tool_use` が進めた status を一瞬巻き戻して見せうるが、次の reminder または `TaskUpdate` の後勝ちで収束する

## Addendum 2026-10-25: プロセスの稼働時間と Claude Code の版 (kawaz)

- **稼働時間**: プロセス起動からの経過時間。データ源は Claude Code の `sessions/<pid>.json` の `startedAt` (agents 行に既載、resume は新プロセスのため起算し直す)。書式は webui 既存の `formatDuration` (`5s` / `1m12s` / `5h12m` / `2d15h`) を共有する。Status タブの `UPTIME` 行 (タブを開いた時点の値で固定) と TL 下ミニパネルの ctx 行末尾に表示する
- **Claude Code の版**: 同じく `sessions/<pid>.json` の `version` (プロセス単位。2 つの config dir の全ファイルに存在することを 2026-10-25 に確認) を agents 行の optional `version` に載せる。TL 下ミニパネルの ctx 行末尾にそのプロセスの版を表示し、ホスト全体の版は [DR-0043](./DR-0043-sidebar-folds-and-globals.md) §5.3 (`GLOBALS`) に表示する (transcript 各行の `version` ではなく現プロセスの記録を優先)
- **ctx 行の書式** (kawaz 2026-11-06): `15% / fable-5-1[1m] / low / 51m37s / ccmsg v0.212.1 / claude v2.1.317` (区切りは ` / `):
  - **使用率**: 先頭に context 使用率を表示する。window 不明時 (hooks module 無し) はトークン数 (`120k`) で代替する。整数の % が 80 超で警告色 (`--warn`)、90 超で危険色 (`--danger`) とする (kawaz 2026-11-23。80% ちょうどは色なし、90% ちょうどは警告色)。判定関数 `contextFillTone` を単一化し、色は版の警告 (`ctx-part-warn` / `ctx-part-danger`) と共有する (window / 使用量不明時と Status タブの CONTEXT ゲージには色を付けない)
  - **model と window**: transcript 最新の assistant 行 (非 sidechain・非 synthetic) の `message.model` から `claude-` を除いた実 model ID (`fable-5-1`) を表示し、直後に角括弧で context window (`[1m]` / `[200K]`) を添える (hooks module の起動時別名 `fable[1m]` は使わない。window 不明時は角括弧なし)
  - **effort・稼働時間**: model の次に effort、稼働時間を並べる
  - **`ccmsg v<版>` / `claude v<版>`**: それぞれ peer 行の `ccmsg_version` と agents 行の `version` (不在時は省略)。どちらも該当版の CHANGELOG 節を新規タブで開くリンク ([DR-0048](./DR-0048-changelog-and-version-links.md) §5) とし、hover の説明にはプロセス / セッションの版である旨、`claude` については `GLOBALS` のホスト版との比較 (`the host has v2.1.318 installed` / `the host has the same version installed`)、最終行にリンク先を記載する
  - **欠損と折り返し**: assistant 行がまだ無い間も稼働時間と版だけの行を出す。幅に収まらない場合 (iPhone 等) は省略せず ` / ` 区切りでのみ折り返す
- **repo / workspace / セッション名の段** (kawaz 2026-11-18「TLの下にパス表示してもらったが、パス不要。`[owner/repo](ghurl) (@branch)?` にして」、kawaz 2026-11-23「`@` 手前のスペース無しに。右側に session.name を表示して」):
  - ctx 行の次段に `kawaz/claude-ccmsg@main fix the parser` 形式で 1 行配置し、パスは出さない
  - `owner/name` (peer 行の `repository`) は `repository.url` への新規タブリンクとする (URL が無い、または `http:` / `https:` でない場合はテキストのみ)。直後に空白なしで `@<ws>` (`vcs.workspace`、無ければ `vcs.branch`、どちらも無ければ省略。リンクにしない)、さらに空白 1 つ挟んでセッション名 (Status タブの `NAME` と同じ値・出どころ: live agent の `name`、無ければブックマークの `title`) を置く
  - `repository` 不在時や peer 行未着時はリポジトリ / workspace 部を省き、セッション名のみあれば名前だけの段にする (パスや「—」に落とさない)。名前も無ければ段を出さない。ctx 行が無い間も段を出さない
  - hover 説明は付けない。文字スタイルは ctx 行に揃え、幅超過時は折り返さず末尾省略する。パネル自体は `pointer-events` を取らずリンクのみクリック可能とする。agent の TL でも親セッションのリポジトリと workspace を表示する
- **右下 FAB との重なり回避** (kawaz 2026-11-18): 入力欄 FAB が表示中の間 (隠れておらず入力欄が閉じている間) のみ、パネル右側に FAB 幅と余白 (`--composer-fab-*`) を確保し、ctx 行はその幅で折り返し他行は手前で省略する (制御はパネル単位の 1 か所に集約)

### 状態行の class と `data-part` (外から名指しするための名前。userscript や CSS が使う前提で、変えない)

TL 最下部の状態行部品は、class で識別できるものは class のまま、区別できない部品にのみ `data-part="<名前>"` を付与する (二重付与せず、見た目にも影響させない)。

| 部品 | 名指しの仕方 |
|---|---|
| 状態行の入れ物 | `.tl-status-mini` |
| 行 | `.tl-status-mini-line` と `.tl-status-mini-<kind>` (`context` / `repo`。走っている workflow 名と teammate 名の行は出さない、kawaz 2026-11-24) |
| repo 行の `owner/repo` | リンクなら `.tl-status-mini-repo a.ctx-link`、非リンクなら `span[data-part="repo"]` |
| repo 行の `@<ws>` (`@` を含む) | `[data-part="ws"]` |
| repo 行のセッション名 | `[data-part="session-name"]` |
| context 行の各部品 | `.ctx-part[data-part="fill"]` (使用率) / `model` / `effort` (不在時は非表示) / `uptime` (稼働時間) / `ccmsg` (ccmsg の版) / `claude` (Claude Code の版) |

## Addendum 2026-11-09: Status タブの中身と見せ方 (kawaz)

Status タブは「セッションが何で、今何で動いているか」と「セッション操作」に絞り、参照頻度の高い順に上から配置する:

1. **計器** (見出しなし、背景色を変えた 1 区画): `LIVE` / `MODEL` / `EFFORT` を同じ行に並べ、その下に区画全幅で `CONTEXT` を置く
   - `LIVE`: 大きい文字と状態ドット (応答中は塗り + 明滅、`waiting` は警告色、`idle` は灰色塗り、hooks module 未接続は中抜き)
   - `MODEL` / `EFFORT`: クリックで変更可能な選択 UI ([DR-0041](./DR-0041-request-model-effort-override.md) §6.4)
   - `CONTEXT`: 使用率テキストと `<meter>` のみ (window / 使用量不明時は非表示。model / effort は上段に出るため併記しない。hover 説明は ctx 行と同一)
   - `LIVE` / `MODEL` / `EFFORT` の 3 セルはラベル同士・値同士の高さを揃える (`LIVE` の文字サイズや 📌 / ⏱️ 絵文字の行高で高さがぶれないようにする)
2. **セッション情報** (見出し付き区画): 1 つの表に `NAME` (常時入力欄、[DR-0047](./DR-0047-session-rename-via-command-run.md) §4) / `CWD` / `REPOSITORY` / `HYOUI_SESSION_ID` / `SESSION_ID` / `PID` / `BOOTSESSIONUUID` / `ASID` / `CCMSG` / `KIND` / `ENTRYPOINT` / `STARTED` / `UPTIME` をこの順で並べ、続けて `ENV` の折りたたみ (展開時に取得、機微値は伏せ字) を置く
   - `BOOTSESSIONUUID` / `ASID`: セッションのプロセスが属する macOS のログイン (peer 行の `login`、無ければ `—`)。現在のログインと異なる場合のみ、2 つの値を `--danger` にし、表の直後に警告を表示する ([DR-0074](./DR-0074-macos-login-identity.md) §14)
   - `ENTRYPOINT`: `<config dir>/sessions/<pid>.json` の `entrypoint` (`cli` / `claude-desktop` / `claude-vscode` 等、未知値も原文のまま、無ければ `—`)
   - `REPOSITORY`: peer 行の `repository.url` (GitHub / GitLab / Bitbucket / 自前等の forge 非依存) をそのままリンク表示する。daemon がセッションの cwd から導出する (origin または唯一の remote から認証情報・`.git`・末尾 `/` を除き、ssh / git / scp 形式は `https://<host>/<path>` へ変換。ssh port は除外、ssh config 別名は維持。remote 不在時は `repos/<host>/<owner>/<repo>` から生成。いずれも無ければ `—`)
3. **セッション操作** ([DR-0028](./DR-0028-session-kill.md) の restart 等)
4. **危険ゾーン**

#### レイアウト・一覧除外・終了済みセッションの扱い

- **区画と折りたたみ**: 計器以外の見出し付き区画は横線で区切らない。`ENV` 折りたたみも上に線を引かず (表の続き)、開閉印 (▶ / ▼) は固定幅ボックスに描き、中身はその幅だけ字下げして見出し「ENV」の先頭位置へ揃える
- **一覧の除外**: background タスク・TODO・workflow・agent 一覧は Status タブに出さない (kawaz「ステータス画面で邪魔に感じる以外の気持ちで見たことが一度もない」)。agent の TL 入口は Timeline の agent tree、走行中数はサイドバーのミニバッジが担う (`session_status` 購読自体は context・subagents・touched_files のため継続)
- **表の列とコピーボタン**:
  - セッション情報表は「名前・コピー・値」の 3 列 (`subgrid`) で単一テーブルとする (分割すると境目に余計な隙間が出る)。値を持つ全項目に小さなコピーボタン (重なった 2 枚の紙、成功時 ✓) を値の左に置き、値が `—` の行は空白を保つ。計器は別操作を持つためコピーボタンを置かない
  - `ENV` は「名前・値」の 2 列 (`subgrid`、ヘッダ行なし)。名前列は最長名幅 (表幅の 30% 上限、超過時は横スクロール)、値列は残り全幅とする。検索絞り込み中のみ「N 件中 M 件」を表示する。各値の左にコピーボタンを置き (独立列ではない)、伏せ字行も実値をコピーする。名前・コピー・値は縦中央揃えとする
  - 狭い画面でも名前と値を 1 行に並べる (kawaz 2026-11-24)。値が長いだけのセル (`CWD`、`SESSION_ID`、`ENV` 等) は折り返さずスクロールバー非表示の横スクロールとし、行高を一定に保つ。意味のある改行 (`ENV` の「コロンを改行で表示」、値自身の改行、stdout / stderr 行) は維持する
- **タブ順と色**: セッションタブは Files / Timeline / Status / Terminal (端末あり時のみ) の順。色はすべて `app.css` のトークン (`--success` / `--fg-success` / `--warn` / `--fg-warn`) を使う
- **終了済み・状態取得不能セッション** (kawaz 2026-11-24):
  - Status タブは常に同じ枠 (計器・セッション情報・シークレット・セッション操作・危険ゾーン) で描画し、エラー文や説明文に置き換えない
  - 稼働中セッション (`peers` または `agents` に存在) の購読が拒否された場合のみ、枠の先頭に「Status を読み込めません: <理由>」を併記する。終了済みセッションの購読拒否では警告を出さない。取得できない値は空の既定 (`—` や空入力欄) とし、終了済みでも使える操作はそのまま表示する。「読み込み中…」は購読応答待ちの間のみ表示する
  - 同じセッションの購読を張り直す間 (セッションの URL を直接開き、`peers` の応答でセッションが名乗る transcript が確定した場合等) は、保持している状態を表示したまま新しい応答で置き換え、「読み込み中…」に戻さない。保持している状態を削除するのは、購読を終了する場合 (Files / Status / Timeline 以外のタブへの切り替え、別のセッションへの移動、接続の切断) と購読が拒否された場合のみとする
  - `peers`・`agents`・ブックマーク・Session Search ヒットのいずれにも無いセッション (終了後に消えた場合や表示中に終了した場合) は、webui がその `sid` で `session_search` を 1 回実行し (期間絞り込みなし)、見つかったヒットを `searchHit` として取り込む。これにより Status の transcript fold 購読、`NAME` / `CWD` の補完、「新セッションを起動」・fork の利用、Timeline 閲覧を自動で維持する

## Addendum 2026-11-06: agent tree のノードの名前・実際の model・effort (kawaz)

Timeline の 🤖 バブル (`SendMessage` / spawn / relay) は、名前の右にその agent の実稼働 model と effort を `(fable-5-1/low)` 形式で表示する。バブルが名前引きできるよう、`AgentTreeNode` に以下 3 つの optional フィールドを持たせる:

- `name`: `meta.json` の `name` (`Agent` call の `name`)。kind を問わず載せる (`teammate_name` は teammate TL リンク識別子として別保持)
- `running_model`: agent の transcript (`agent-<agentId>.jsonl`) の最新非 `<synthetic>` assistant 行の `message.model` (`meta.json` の `model` は subagent では spawn 時エイリアス `sonnet[1m]` のままのため、実稼働値はこちらを取る)
- `effort`: 同じ assistant 行の top-level `effort`

transcript は末尾 128 KiB のみ読んで最後の assistant 行を探し、見つからなければ両方省略する (agent 数分の毎 snapshot 読みコストを抑える)。結果は transcript の `mtime` / `size` でメモ化する。

webui は agent tree から `名前 → 表示表記` マップを作成する。model は `running_model` → `meta.json` の `model` → spawn の `Agent` call 引数 `model` の優先順、effort は `running_model` と同一行の値のため `running_model` 存在時のみ付与する。表記は ctx 行と同じ `shortModel` とし、同名 agent が複数ある場合は `last_activity_ms` が新しい方を採用する。

Timeline の agent tree パネルの行・並び・表示の切り替えは [DR-0072](./DR-0072-agent-tree-one-tree.md) が定める。

## Addendum 2026-12-11: background の task と workflow の終了を読む行

fold は background の task (`Monitor`・`Bash` の `run_in_background`・非同期の `Agent`) と workflow の終了を、`<task-notification>` の `<task-id>` と `<status>` (`running` 以外。`<summary>`・`<event>`・`<result>` より前のタグだけを読む) から読む。

- **読む行**: Claude Code が 1 つの通知を書く次の 3 種類の行。1 つの通知は、どの行にも同じ文字列で書かれる
  - `queue-operation` の行で `operation` が `enqueue` のもの (`content`)
  - `user` の行で `origin.kind` が `task-notification` のもの (`message.content`)
  - `attachment` の行で `attachment.type` が `queued_command`、`commandMode` が `task-notification` のもの (`prompt`)。`origin.kind` が `human` のものは除く
- **印の読み方**: `origin.kind` と `commandMode` の値は protocol のスキーマ (`TaskNotificationUserRowSchema`・`TaskNotificationQueuedCommandSchema`) で読む
- **読まない行**: 印の無い `user` の行 (Claude Code の古い版の形)、`origin.kind` が `human` の `user` の行と `queued_command` の行 (`commandMode` に依らない。分類器 `queuedPersonPrompt` が人の入力とする行で、同じ順で判定する)、`commandMode` が `prompt` の `queued_command` の行。文字列が通知の形でも、利用者が入力した文字列と区別できないため読まない
- **印の根拠** (2026-12-11、3 つの設定ディレクトリの transcript 4,073 件、subagent の transcript を除く):
  - `origin.kind` が `task-notification` の `user` の行は 19,634 件で、うち 19,608 件が通知の文字列で始まり、残り 26 件は `<task-notification>` を含まない (fold は読み飛ばす)。利用者の入力 (`origin.kind` が `human`) で `<task-notification>` を含む行は 1 件で、文字列の途中に含む
  - `commandMode` が `task-notification` の `queued_command` の行は 9,962 件で、うち 9,961 件が通知の文字列で始まる。`commandMode` が `prompt` の行で `<task-notification>` を含むものは 2 件 (印の無い利用者の入力の途中に含む 1 件と、Claude Code 2.1.163 の `origin.kind` が `task-notification` の 1 件)
- **同じ通知の行と別の終了**: fold は task の起動ごとに、その起動で読んだ通知の文字列の SHA-256 の集合を持つ (1 つの起動に届く終了の通知は数個なので、保持は起動の数に比例する)
  - その起動で既に読んだ通知の行 (文字列が同じ) は、後の行でも、別の通知を挟んだ後でも、`ended_at` を含めて何も変えない。最初に読んだ行が status と時刻を決める
  - その起動でまだ読んでいない通知は同じ task id の別の終了 (再開した agent がまた終わった、kill の後に stop した等) で、後に読んだ方の status にする
  - `ended_at` は後戻りさせない。別の通知で置き換える時も、その行の時刻が前の `ended_at` より早ければ前の時刻を保つ (`queued_command` の行は transcript で後に書かれても、timestamp が前の行より早いことがある)
  - 同じ task id の新しい起動 (起動の時刻の違う起動の結果) は、通知の集合を空から始める。前の起動と同じ文字列の通知も、新しい起動の終了として読む
  - 根拠 (2026-12-11、同じ transcript): 印の付いた行のうち、同じ task id と status の `queue-operation` の行があるもの 10,882 件は、すべてその行と同じ文字列だった。`queue-operation` の行だけでも、同じ task id と status で文字列の違う通知が 359 組ある。`origin.kind` が `human` で `commandMode` が `task-notification` の `queued_command` の行は 0 件
- **起動の結果より前の通知**: `workflows` と `background` のどちらにも無い task id の通知は、新しい順に `MAX_EARLY_TASK_ENDS` (64) 件まで保持し、起動の結果で task を加える時 (`running` になる場合) に適用する。保持の間も、読んだ通知の集合と `ended_at` を後戻りさせない規則は起動の後と同じに働き、適用した時の集合がその起動の集合になる
- **書き直された起動の行**: Claude Code は会話の以前の行 (同じ uuid と timestamp) を transcript の下流に書き直す。起動の結果が、既にある entry と同じ起動の時刻 (`started_at`) を持つ時は entry を変えない。起動の時刻が違う結果は、同じ task id の新しい起動とする
- **既知の限界**: 通知が印の無い `user` の行にだけある task は `running` のまま残る (2026-12-11 の実データで 2 件、いずれも 2026-01 の transcript)
