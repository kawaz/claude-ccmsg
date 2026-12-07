# DR-0008: Workspace file access (fs_list / fs_read op)

- **Status**: Accepted (2026-07-10、kawaz 裁定「どんどん進めてくれて構わないです」による一任)
- **Date**: 2026-07-10
- **Author**: AI agent (一次資料の kawaz 発言に基づく)
- **一次資料**: 本セッション 2026-07-10 の kawaz 発言 (優先順位表明、下記 Context に逐語転記)
- **前提 DR**: DR-0004 (webui architecture、trust model 全般)・DR-0005 (frontend architecture)

## 記述規約 (attribution)

DR-0001 と同じ: **[kawaz]** = 一次資料に逐語あり / **[提案]** = エージェント由来 / **[保留]** = 意図的に未決。

## Context

webui workspace UI の Phase 1 スコープ確定にあたり、kawaz が優先順位を明言した [kawaz、逐語]:

> 優先順位はセッションリスト、ルームリストは必須でしょ。ルームリストのチャットはシンプルなのならコンポーネントは作ないからサクッといけるかな。セッションリストの方は、セッション選んだらまずファイルツリーとコードビューアが欲しいな。リモートからだとファイルが見れないのが辛い。pushしてくれたらghじょうでみれはするんだけど。てことでプロジェクト内ファイルビューアが個人的に優先度高いです。でも並列で進められるのもどんどん進めてくれて構わないです。

この発言から確定する事項:

- ルーム一覧 + チャットは「シンプルなら専用コンポーネント不要」= 既存の room view 実装で要件を満たしている。本 Phase での変更なし [kawaz]
- セッションリスト選択後の**ファイルツリー + コードビューア**が個人的最優先 [kawaz]。動機は「リモート (tailscale 経由スマホ等) からだと push 前のファイルが見れない」という具体的な不便の解消
- 「並列で進めてくれて構わない」= 具体設計は一任 [kawaz]。以下の Decision は全て [提案] 起点

## Decision

### 1. ファイルアクセスは WS op (fs_list / fs_read)、REST エンドポイントは生やさない [提案]

- DR-0004 §2 の「同じプロトコル」原則 (socket と web は同一 line protocol を喋る) をそのまま踏襲する。`fs_list` / `fs_read` を通常の op として追加し、`hello` → `fs_list`/`fs_read` の呼び出し順は他 op (`rooms`/`read`/`peers`) と同じ形
- REST (`GET /api/fs?...`) を別途生やす案は DR-0004 が既に「不採用」とした「REST API 変換層」パターンの再演になる。op が増えるたびに二重メンテになるため見送り

### 2. browsable universe = 「現在接続中セッションの cwd」のみ、任意 root 指定は許可しない [提案]

- クライアントは `sid` (peers に出る session id) + 相対 `path` を指定する。FS root を直接指定する手段は無い (`FsListRequest`/`FsReadRequest` に絶対パスやルート指定フィールドを持たせない)
- 任意パス API (例: `{"op":"fs_read","path":"/etc/passwd"}` のような絶対パス許可、または env で許可 root を追加登録する方式) は不採用: browser 経由でホスト全体の任意ファイルへの到達路を作ることになり、DR-0004 が確立した trust model (「webui から到達できるのは kawaz 本人の操作範囲に限る」) を再び壊す。DR-0004 Critical trust-model 修正の教訓 (source-IP allowlist だけでは reachable == user を保証できない) と同種の失敗パターンを、機能追加のたびに再導入しないための制約
- 「現在接続中セッションの cwd」に絞ることで、閲覧可能な範囲は「kawaz が既に実際に Claude Code セッションを走らせているディレクトリ」に自動的に一致する — 新たな許可設定を用意しなくても安全側に閉じる

### 3. 読み出しは要求の相対パスの字面で、書き込みは realpath で root の中を検証する [kawaz]

kawaz 2026-12-02「プロジェクト内のディレクトリパスでアクセス可能な限りはプロジェクト内ファイルとして見れてください」(例: `$TMPDIR` = `<repo>/tmp.local/<id>` が root の外の一時ディレクトリを指す symlink)。

- **読み出し** (`fs_list` / `fs_read`、`fs_list_workspace` / `fs_read_workspace`、画像の serve、sandbox、`fs_stat_batch`): 要求の `path` を root (workspace の節は各 folder) に対して字面で正規化し、その結果が root の中なら読む。途中の symlink の解決先が root の外でも拒まない。絶対パス (contained の場合) と、正規化で root の外に出る `..` は `path_forbidden` で拒否する。`..` はファイルシステムに問い合わせる前に字面で畳むので、`link/..` は常に root を指す
- **書き込み** (`fs_create` / `fs_edit` / `fs_delete`) と `fs_find` の起点: realpath を取ってから root prefix 一致を検証し、解決先が root の外なら `path_forbidden` で拒否する
- 読み出しで symlink の先を問わない理由: webui を見るのは kawaz だけで、root の中に symlink を置けるのは kawaz とそのエージェントであり、どちらも symlink の先のファイルを直接読める。読み出しを字面で判定しても、到達できる範囲は既に読める範囲を越えない
- `fs_list` の返す `path` は要求の綴り (root からの相対の字面) で返す。realpath から取ると root の外では `../..` になるため
- `fs_list` の一覧で symlink は `FsEntry.type: "symlink"` のまま返し、指す先が解決できる時は `FsEntry.target` に種別 (`dir` / `file` / `other`) を付ける。壊れたもの・循環するものには付けない。webui は `target: "dir"` を symlink の印を付けたディレクトリとして展開し、`target: "file"` をファイルとして開き、それ以外 (`target` が無い・`other`) は開けない行として出す
- `fs_find` は symlink のディレクトリに降りない (循環の回避)。ツリーの展開は 1 段ずつの遅延読みなので、循環する symlink を開いても 1 回の要求で 1 段しか進まない

### 4. hello を fs_list / fs_read の必須前提にする (IDENTITY_OPS へ追加) [提案]

- 現行 `IDENTITY_OPS` (`post`/`create_room`/`next_room`/`subscribe`/`notify`/`leave`) に `fs_list`/`fs_read` を追加し、hello なしでの到達を `hello_required` で拒否する
- DR-0004 追補の Critical 修正で `rooms`/`read`/`peers`/`shutdown` を hello 必須化 **しない** 判断をした理由 (「Origin 検証で reachable == user が既に回復しているため追加防御効果が薄い」「`shutdown` は CLI の `connectIfRunning` 経路と衝突する」) は fs 系には当てはまらない: fs_list/fs_read は新規 op であり、CLI の既存呼び出し経路と衝突する事情が無い。二重の防御層 (Origin 検証 + hello 必須) をコストなく積める場面で積まない理由が無い。よって fs 系だけ既存 4 op と異なり hello 必須にする

### 5. fs_read は FS_READ_MAX_BYTES で truncate、先頭 8KiB の NUL で binary 判定 [提案]

- 512 KiB (`FS_READ_MAX_BYTES`) を超えるファイルは切り詰めて `truncated: true` を返す。webui のコードビューアが単一ファイルで無制限にメモリ・帯域を消費しないための上限
- 先頭 8 KiB に NUL バイトが 1 つでもあれば binary と判定し、`content` を空にして `binary: true` のみ返す。テキストビューアに任意の binary データを流し込んで表示崩れ・意図しないレンダリングを起こさないための簡易判定 (完全な MIME 判定は行わない — ビューア用途には十分)

### 6. ビューア v1 はプレーンテキスト + 行番号、シンタックスハイライトは持たない [提案]

- Phase 1 のスコープは「リモートからファイルが読める」の解消。シンタックスハイライトは強く欲しい機能ではあるが、`packages/webui` は DR-0004 §4 で「vanilla ESM JS + CSS、フレームワーク・bundler なし」と定めており、monaco / highlight.js 等の同梱は bundle サイズと依存追加を伴う
- 素のビューア (行番号付きプレーンテキスト) で「読める」要件は満たせるため、ハイライトは後続 issue として切り出す
- 着色は `highlight.ts` (Shiki の細粒度 bundle) で入った。編集モードの着色は [DR-0051](./DR-0051-file-editor-syntax-highlight.md)
- Files はセッションごとに最後に開いたファイルと md の表示 (コード / プレビュー) を localStorage (`ccmsg.filesView.<sid>`) に覚え、パス無しの Files に戻った時にそのファイルを開く (kawaz 2026-11-25)。記録は peers に居ないセッションと 10 日動いていないセッションの分を掃除で消すが、今画面で見ているセッションの記録は消さない (終わったセッションや 10 日より前のセッションを見ている間も、Timeline から Files に戻ればそのファイルが開く)

### 7. 追補 (2026-07-11): containment root を「検証済み repo container (repo_root)」へ拡張 [kawaz]

kawaz 裁定「どうリポに ws/wt 複数あるならソレもみれるようにして欲しい」を受け、fs_list/fs_read の containment root を条件付きで cwd からリポ container に広げる:

- **導出 (hook)**: `bump-semver vcs get` の facts で **backend が jj かつ workspace 名が非空のときのみ** `dirname(workspace root)` を repo_root として session state ファイルに書く。kawaz の jj 運用 (`<repo>/<ws>` ネスト) では dirname = 全 workspace の親に一致する。**git linked worktree は未対応** (既知の制約): kawaz の git worktree は owner ディレクトリ直下に他リポと同列に並ぶため、dirname では「リポの container」でなく「owner の全リポ」に広がってしまう。git worktree の正しい container 特定には `git worktree list` での裏取りが必要で、必要になった時点で拡張する
- **検証 (daemon、hello 時)**: 絶対パス + realpath 解決可 + **realpath(cwd) の strict ancestor** + **`/` でない** + **realpath($HOME) の ancestor-or-self でない** (= `/Users` のような home より広い root も弾く) を全て満たした時のみ採用。落ちたら黙って不採用 = 従来の cwd root (fail-open)
- **§2 との整合**: これは「任意 root 指定」の再導入ではない。root はクライアントの op 引数では一切指定できず (§2 のまま)、hello 時に申告された値が「cwd の ancestor である」ことを daemon が検証して初めて root になる — つまり広がる先は常に「そのセッションが現に中で作業しているディレクトリの包含元」に限られる。`CCMSG_REPO_ROOT` env は同 UID の operator (kawaz 自身) 向け override であり、同 UID プロセスはそもそも FS を直接読めるため trust boundary を変えない (DR-0004 の u1 真正性の議論と同根)
- **latest-hello-wins**: repo_root は cwd / branch と同じく毎 hello 上書き (state ファイル経由で毎回届くため)。transcript_path の preserve-on-omit 特例には倣わない — 省略/不採用は「現在の実態」を反映しており、古い広い root の残置は縮小方向の安全性と逆行する
- **webui の tree 起点は cwd** (kawaz 指示で変更、v0.73.40)。cwd = `<repo>/<ws>` の運用で repo container を起点にすると自分の ws が 1 階層下のディレクトリとして見え、「cwd で起動しているのに親が root」という不整合になるため。**containment root の拡張自体は維持**する — 兄弟 workspace のファイルは直リンク (inline code のパス、markdown リンク) から到達でき、fs_list/fs_read の認可も従来どおり repo container 基準。つまり「見える範囲 (tree)」は狭め、「到達できる範囲 (認可)」は広いまま、という非対称を意図して持つ。Files 検索 (fs_find) のスコープは tree 起点に揃える (見えていない兄弟 ws のファイルが検索結果に出る不整合を避ける)

## Security boundary (DR-0004 addendum との関係)

- 本 DR は DR-0004 Critical trust-model 修正 (Origin 検証 + loopback bind) が既に前提として効いている状態に乗る。fs_list/fs_read は新しい攻撃面を作るのではなく、既存の「webui から到達できる = kawaz 本人」という trust boundary の中で読み取り操作を追加するだけ
- `CCMSG_HTTP_ALLOW_ORIGIN` で追加した origin (tailscale serve 経由の `https://<machine>.<tailnet>.ts.net` 等) からも fs_list/fs_read は到達可能になる。これは制限ではなく **まさに Context の kawaz 発言が指すユースケース本体** (リモート = スマホ等からのファイル閲覧)
- 書き込み系 API (ファイル編集・作成・削除、コマンド実行等) は本 DR のスコープ外。将来必要になれば「作業操作系」として別 DR を立てる (読み取りより遥かに大きい trust 判断を要するため、混ぜて拡張しない)

## Alternatives considered

- **REST エンドポイント (`GET /api/fs/list` 等)**: 不採用。DR-0004 §2 の「同じプロトコル」原則に反し、op 追加のたびに REST 層も二重メンテになる
- **任意 root 指定 + allowlist env (`CCMSG_FS_ALLOW_ROOTS` 等)**: 不採用。「webui から到達できる = kawaz 本人の操作範囲」という trust model を、設定ミスや将来の env 追加時の考慮漏れで壊しうる形にしたくない。「現在接続中セッションの cwd のみ」は追加設定なしに安全側へ自動的に閉じる
- **monaco-editor / highlight.js 同梱によるシンタックスハイライト**: 不採用 (現 Phase)。DR-0004 §4 のビルドレス・軽量方針に反する。プレーンテキストビューアで Phase 1 の要件 (リモートから読める) は満たせるため、ハイライトは後続 issue

## Consequences

- kawaz は tailscale 経由のスマホ等からでも、現在走らせている Claude Code セッションの cwd 配下のファイルを push 前でも閲覧できる — Context の「リモートからだとファイルが見れないのが辛い」の解消
- 閲覧可能な範囲はセッションの生存期間に紐づく (= セッションが終了して peers から消えれば、その cwd への `sid` 経由アクセスも失われる)。これは制限ではなく「現在能動的に作業しているディレクトリだけ」という意図した安全側の挙動
- ルーム一覧・チャット UI は本 Phase で変更しない (Context 参照。既存実装で要件充足と判断)

## Next steps

1. daemon: `fs_list`/`fs_read` ハンドラ実装 (realpath containment、`FS_READ_MAX_BYTES` truncate、binary 判定)、`IDENTITY_OPS` へ追加、`ErrorCode` (`session_not_found`/`path_forbidden`/`not_found`) の使用箇所実装、テスト
2. packages/webui: ファイルツリー + プレーンテキストビューア (行番号付き) の実装
3. dogfood: tailscale 経由スマホからのファイル閲覧の実機確認 (kawaz)
