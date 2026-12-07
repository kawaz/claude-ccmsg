# DR-0026: ワークスペースセクション (.code-workspace の folders ブラウズ)

Status: Accepted (kawaz が仕様を直接指定、認可は DR-0024 前例踏襲)
Date: 2026-07-17
Sponsor: kawaz

## 1. 背景

セッションの working copy 直下に VS Code の workspace ファイル (例: `kuu/main/kuu.code-workspace`) がある場合、その `folders[].path` に列挙されたパス群を Files ツリーからブラウズしたい (kawaz)。`folders` には containment root 外のパス (兄弟リポ等) が通常含まれる。

## 2. スコープ

- **検出**: セッション cwd 直下の `*.code-workspace` を `fs_list` 時 (または `session_status` fold) に検出する。JSONC (コメント・末尾カンマ許容) として寛容に parse する
- **解決**: `folders[].path` を workspace ファイルの位置基準で解決し、realpath 正規化する
- **表示**: Files ツリーに「ワークスペース」セクションを設ける (セクション構成は §4)。各 folder を root としたツリー展開に対応する。全 folder は閉じた状態で始まり (cwd の folder も同様)、folder やディレクトリを開くたびに `fs_list` を再実行する (再取得中は前回の一覧を維持)。選択中ファイルの祖先のみ、選択への追従として自動展開する
- **認可 (DR-0024 前例踏襲)**: containment root 外の folder は「workspace ファイルに列挙されたパス集合」を allowlist とする読み取り限定とし、任意ブラウズには広げない。ディレクトリ単位の allowlist となるため DR-0024 (ファイル単位) より広いが、workspace ファイルはリポ内の第一級成果物であり kawaz 自身が管理する列挙 = 本人の意図とみなす。symlink escape は realpath で検査する
- **お気に入り**: ★ (お気に入り) トグルに対応する

## 3. Phase 分割

| Phase | スコープ |
|---|---|
| Phase 1 | daemon: 検出 + JSONC parse + folder-rooted `fs_list` / `fs_read` の allowlist 認可 + 敵対テスト |
| Phase 2 | webui: ワークスペースセクション + ★ |

## 4. 節構成とお気に入り (2026-10-20 kawaz 指定)

- **3 セクション構成**: Files ツリーは「お気に入り」「ワークスペース」「触ったファイル」の 3 節とする。「プロジェクト」節は廃止し、セッションの cwd はワークスペース節の 1 folder として扱う
- **cwd の folder**: workspace ファイル内に cwd (`"."`) を指す folder があればその名前を使う (一致判定は daemon が cwd と folder 双方を realpath 比較し `is_cwd` で通知)。該当が無ければ `PROJECT_ROOT` という folder を先頭に追加する (workspace ファイルが無い場合も同様)。cwd の folder は既存の containment root 経由 (`fs_list` / `fs_read`) で読み、他 folder は `fs_*_workspace` で読む
- **お気に入りの保存と解決**:
  - お気に入りは正規化済みフルパスで保持し、同一フルパスは同一お気に入りとして扱う (相対パスで保存された既存項目は containment root 基準でフルパスに解決して読む)
  - お気に入り登録時の種別 (`dir` / `file`) はパス一覧とは別キー (`ccmsg.favorite-kinds.<cwd>`) に保存し、ツリーが閉じた状態でもディレクトリを先に並べる。種別が無い項目はツリーが `dir` と示せば補い、示せなければファイルとして扱う
  - workspace 定義を変更しても過去のお気に入りが別物にならないよう、各 folder への分類は表示時に行う
- **お気に入り節の表示**: folder ごとにまとめ、各行は folder 内の相対パスで表示する。各 folder 内の並び順はツリーと同一 (パスを親から階層ごとに比較し、同階層ではディレクトリ先・ファイル後、それぞれ名前の codepoint 順、`compareTreeOrder`)。cwd の folder 分は見出しなしで先頭に出し、他 folder は見出し付き (既定で開いた折り畳み見出し)、どの folder にも属さないものは `others` 見出し配下にフルパスで表示する。空の見出しは出さない
- **触ったファイル節の表示**: folder ごと + `others` で同じ順に並べるが、cwd の folder 分にも見出しを付け、見出し行はワークスペース節の folder 行と同一の部品・インデントで描画する。見出しは既定で閉じた状態で始まる (kawaz 2026-11-26。お気に入り節の見出しは既定で開)。cwd の folder 分には Read 由来を表示しない (DR-0024 §3.3)

## 5. 関連

- kawaz (要件) / `docs/issue/archive/2026-07-17-files-vscode-workspace-section.md`
- DR-0024 (allowlist 読み出しの前例) / DR-0008 (fs containment)
