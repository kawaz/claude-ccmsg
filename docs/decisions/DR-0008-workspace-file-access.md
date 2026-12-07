# DR-0008: Workspace file access (fs_list / fs_read op)

- **Status**: Accepted (2026-07-10、kawaz 裁定「どんどん進めてくれて構わないです」による一任)
- **Date**: 2026-07-10
- **Author**: AI agent (一次資料の kawaz 発言に基づく)
- **一次資料**: 本セッション 2026-07-10 の kawaz 発言 (優先順位表明、下記 Context に逐語転記)
- **前提 DR**: [DR-0004](./DR-0004-webui-architecture.md) (webui architecture、trust model 全般)・[DR-0005](./DR-0005-webui-frontend-architecture.md) (frontend architecture)

## 記述規約 (attribution)

DR-0001 と同じ: **[kawaz]** = 一次資料に逐語あり / **[提案]** = エージェント由来 / **[保留]** = 意図的に未決。

## Context

webui workspace UI の Phase 1 スコープ確定にあたり、kawaz が優先順位を明言した [kawaz、逐語]:

> 優先順位はセッションリスト、ルームリストは必須でしょ。ルームリストのチャットはシンプルなのならコンポーネントは作ないからサクッといけるかな。セッションリストの方は、セッション選んだらまずファイルツリーとコードビューアが欲しいな。リモートからだとファイルが見れないのが辛い。pushしてくれたらghじょうでみれはするんだけど。てことでプロジェクト内ファイルビューアが個人的に優先度高いです。でも並列で進められるのもどんどん進めてくれて構わないです。

この発言から確定する事項:

- ルーム一覧 + チャットは既存の room view 実装で要件を満たしており、本 Phase では変更しない [kawaz]
- セッションリスト選択後の**ファイルツリー + コードビューア**が最優先 [kawaz]。動機は「リモート (tailscale 経由スマホ等) からだと push 前のファイルを見られない」不便の解消
- 具体設計は一任 [kawaz]。以下の Decision は原則 [提案] 起点 (追補の [kawaz] 明示箇所を除く)

## Decision

### 1. ファイルアクセスは WS op (fs_list / fs_read)、REST エンドポイントは生やさない [提案]

- DR-0004 §2 の「同じプロトコル」原則 (socket と web は同一 line protocol を喋る) を踏襲する。`fs_list` / `fs_read` を通常の op として追加し、`hello` → `fs_list` / `fs_read` の呼び出し順を既存 op (`rooms` / `read` / `peers`) と揃える
- REST (`GET /api/fs?...`) の別途追加は DR-0004 で不採用とした「REST API 変換層」の再導入となり、op 追加のたびに二重メンテが発生するため見送る

### 2. browsable universe = 「現在接続中セッションの cwd」のみ、任意 root 指定は許可しない [提案]

- クライアントは `sid` (`peers` に出る session id) と相対 `path` のみを指定する。`FsListRequest` / `FsReadRequest` に絶対パスやルート指定フィールドは持たせない
- 任意パス API (絶対パス許可や許可 root 追加 env) は不採用とする。ブラウザ経由でホスト全体の任意ファイルへ到達する経路を開くと、DR-0004 の trust model (「webui から到達できるのは kawaz 本人の操作範囲に限る」) を損なうためである
- 「現在接続中セッションの cwd」に限定すれば、閲覧可能範囲は「kawaz が現に Claude Code セッションを走らせているディレクトリ」に自動一致し、追加設定なしで安全側に閉じる

### 3. 読み出しは要求の相対パスの字面で、書き込みは realpath で root の中を検証する [kawaz]

kawaz 2026-12-02: 「プロジェクト内のディレクトリパスでアクセス可能な限りはプロジェクト内ファイルとして見れてください」(例: `$TMPDIR` = `<repo>/tmp.local/<id>` が root 外の一時ディレクトリを指す symlink)。

| 操作種別 | 対象 op / 経路 | containment 検証方式 | root 外を指す symlink |
|---|---|---|---|
| 読み出し | `fs_list` / `fs_read` / `fs_list_workspace` / `fs_read_workspace` / 画像 serve / sandbox / `fs_stat_batch` | 要求 `path` を root (workspace 節は各 folder) に対して字面で正規化し、root 内かを判定 | 許可 (途中の symlink 解決先が root 外でも読む) |
| 書き込み・検索起点 | `fs_create` / `fs_edit` / `fs_delete` / `fs_find` の起点 | `realpath` 解決後の root prefix 一致を検証 | `path_forbidden` で拒否 |

- **字面正規化の規則**: 絶対パス (contained の場合) と、正規化後に root 外へ出る `..` は `path_forbidden` で拒否する。`..` はファイルシステムへ問い合わせる前に字面で畳むため、`link/..` は常に root を指す
- **読み出しで symlink 先を問わない理由**: webui を見るのは kawaz のみであり、root 内に symlink を置けるのは kawaz とそのエージェントだけである。どちらも symlink 先を直接読めるため、字面判定にしても到達範囲は既存の閲覧権限を越えない
- **`fs_list` の返却値と symlink 表現**: `fs_list` の `path` は要求の字面 (root からの相対パス) で返す (`realpath` だと root 外で `../..` になるため)。一覧の symlink は `FsEntry.type: "symlink"` のまま返し、解決可能なら `FsEntry.target` に種別 (`dir` / `file` / `other`) を付与する (壊れた symlink や循環は省略)。webui は `target: "dir"` を symlink 印付きディレクトリとして展開し、`target: "file"` をファイルとして開き、それ以外は開けない行として表示する
- **循環対策**: `fs_find` は symlink ディレクトリへ降りない。ツリーの展開は 1 段ずつの遅延読み込みのため、循環 symlink を開いても 1 回の要求で 1 段しか進まない

### 4. hello を fs_list / fs_read の必須前提にする (IDENTITY_OPS へ追加) [提案]

- `IDENTITY_OPS` (`post` / `create_room` / `next_room` / `subscribe` / `notify` / `leave`) に `fs_list` / `fs_read` を追加し、hello 未完了の接続は `hello_required` で拒否する
- DR-0004 で既存 4 op (`rooms` / `read` / `peers` / `shutdown`) を hello 必須にしなかった事情 (CLI の `connectIfRunning` 経路との衝突等) は新規 op である fs 系には無いため、Origin 検証 + hello 必須の二重防御をコストなく積む

### 5. fs_read は FS_READ_MAX_BYTES で truncate、先頭 8KiB の NUL で binary 判定 [提案]

- **サイズ上限**: 512 KiB (`FS_READ_MAX_BYTES`) を超えるファイルは切り詰めて `truncated: true` を返し、単一ファイルによるメモリ・帯域の過消費を防ぐ
- **binary 判定**: 先頭 8 KiB に NUL バイトが 1 つでも含まれれば binary とみなし、`content` を空にして `binary: true` のみ返す (ビューア用途には簡易判定で十分であり、完全な MIME 判定は行わない)

### 6. ビューア v1 はプレーンテキスト + 行番号、シンタックスハイライトは持たない [提案]

- Phase 1 は「リモートからファイルを読める」状態の達成に絞り、初期実装は行番号付きプレーンテキストとする (後続 issue としてハイライトを切り出し)
- その後、`highlight.ts` (Shiki の細粒度 bundle) でシンタックスハイライトを導入済み。編集モードの着色は [DR-0051](./DR-0051-file-editor-syntax-highlight.md) で定める
- **表示状態の復元** (kawaz 2026-11-25): Files タブはセッションごとに最後に開いたファイルと md 表示モード (コード / プレビュー) を localStorage (`ccmsg.filesView.<sid>`) に保存し、パス無しの Files へ戻った際に復元する。掃除処理では peers に居ないセッションと 10 日間動きの無いセッションの記録を削除するが、現在表示中のセッションの記録は消さない (終了済み・10 日超のセッションでも Timeline から Files へ戻れば同じファイルが開く)

### 7. 追補 (2026-07-11): containment root を「検証済み repo container (repo_root)」へ拡張 [kawaz]

kawaz 裁定「どうリポに ws/wt 複数あるならソレもみれるようにして欲しい」を受け、`fs_list` / `fs_read` の containment root を条件付きで cwd からリポ container (`repo_root`) へ拡張する。

```mermaid
flowchart TD
  RR["repo_root (検証済み container / 例: repo)"]
  CWD["セッション cwd (例: repo/ws)"]
  SIB["兄弟 workspace (例: repo/other-ws)"]
  RR --> CWD
  RR --> SIB
  NOTE1["webui tree 起点・fs_find 範囲 = cwd"]
  NOTE2["fs_list / fs_read 認可・直リンク到達 = repo_root"]
  CWD -.-> NOTE1
  RR -.-> NOTE2
```

- **導出 (hook)**: `bump-semver vcs get` の facts で **backend が `jj` かつ workspace 名が非空のときのみ** `dirname(workspace root)` を `repo_root` として session state ファイルへ書く (kawaz の `<repo>/<ws>` ネスト運用では全 workspace の親に一致)。**git linked worktree は未対応** (owner ディレクトリ直下に他リポと同列配置されるため、`dirname` だと owner 配下の全リポに広がってしまう。必要時に `git worktree list` での裏取りへ拡張する)
- **検証 (daemon、hello 時)**: 絶対パス + `realpath` 解決可能 + **`realpath(cwd)` の strict ancestor** + **`/` でない** + **`realpath($HOME)` の ancestor-or-self でない** (`/Users` のような home より広い root を排除) をすべて満たす場合のみ採用する。失敗時は黙って不採用とし、従来の cwd root へフォールバックする (fail-open)
- **§2 との整合**: クライアントの op 引数から任意 root を指定する仕組みではない。hello 時に申告された値が「cwd の包含元である」ことを daemon が検証して初めて採用される。`CCMSG_REPO_ROOT` env は同 UID の operator (kawaz 自身) 向け override であり、trust boundary を変えない
- **latest-hello-wins**: `repo_root` は `cwd` / `branch` と同様に毎 hello で上書きする (`transcript_path` の preserve-on-omit 特例には倣わない — 省略や不採用時に古い広い root を残すと安全性が損なわれるため)
- **表示と認可の意図的な非対称** (kawaz 指示、v0.73.40): webui のファイルツリー起点と Files 検索 (`fs_find`) のスコープは **cwd** とする (`repo_root` 起点だと自分の ws が 1 階層下に沈んで不自然なため)。一方、**containment root の拡張自体は維持**し、兄弟 workspace のファイルへは直リンク (inline code パスや Markdown リンク) で到達できるようにする

## Security boundary (DR-0004 addendum との関係)

- 本 DR は DR-0004 の trust-model 修正 (Origin 検証 + loopback bind) を前提とする。`fs_list` / `fs_read` は新たな攻撃面を追加するのではなく、「webui から到達できる = kawaz 本人」の境界内で読み取り操作を提供する
- `CCMSG_HTTP_ALLOW_ORIGIN` で許可した origin (`tailscale serve` 経由の `https://<machine>.<tailnet>.ts.net` 等) から到達可能になるのは、Context のリモート閲覧ユースケースそのものである
- 書き込み系 API (編集・作成・削除・コマンド実行等) は読み取りより遥かに大きな trust 判断を要するため本 DR のスコープ外とし、別 DR で扱う

## Alternatives considered

| 案 | 判定・理由 |
|---|---|
| REST エンドポイント (`GET /api/fs/list` 等) | 不採用。DR-0004 §2 の「同じプロトコル」原則に反し、REST 層の二重メンテが発生する |
| 任意 root 指定 + allowlist env (`CCMSG_FS_ALLOW_ROOTS` 等) | 不採用。設定ミスや拡張時の考慮漏れで trust model を壊しやすい。「接続中セッションの cwd のみ」なら設定不要で安全側に閉じる |
| monaco-editor / highlight.js 同梱によるシンタックスハイライト | 不採用 (Phase 1)。DR-0004 §4 の軽量方針に反するため後続 issue に分離 (§6) |

## Consequences

- kawaz は tailscale 経由のスマホ等から、稼働中 Claude Code セッションの cwd 配下のファイルを push 前に閲覧できる
- 閲覧可能範囲はセッションの生存期間に紐づく (セッション終了で peers から消えれば `sid` 経由アクセスも終了する)。能動的に作業中のディレクトリのみに閉じる意図的な安全設計である
- ルーム一覧・チャット UI は本 Phase では変更しない

## Next steps

1. daemon: `fs_list` / `fs_read` ハンドラ実装 (containment、`FS_READ_MAX_BYTES` truncate、binary 判定)、`IDENTITY_OPS` への追加、`ErrorCode` (`session_not_found` / `path_forbidden` / `not_found`) 実装、テスト
2. `packages/webui`: ファイルツリー + プレーンテキストビューア (行番号付き) の実装
3. dogfood: tailscale 経由スマホからのファイル閲覧の実機確認 (kawaz)
