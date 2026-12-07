# DR-0048: バージョンごとの変更点を直下の `CHANGELOG.md` に記し、bump ゲートで節を必須化し、webui のバージョン表示から該当節へリンクする

- Status: Accepted (2026-11-06、kawaz 裁定) — ✅ 実装済み (`CHANGELOG.md`、justfile の `check-changelog` と `bump-version` / `push` からの呼び出し、webui の `changelog-url.ts` と状態行・GLOBALS の版のリンク)
- Date: 2026-11-06

## Context

webui はバージョンを 2 か所に表示している。TL 下の状態行の `ccmsg v<版>` / `claude v<版>` ([DR-0020](./DR-0020-session-status-tab.md) Addendum、[DR-0041](./DR-0041-request-model-effort-override.md) §6.4) と、サイドバー GLOBALS の daemon / Claude Code バージョン ([DR-0043](./DR-0043-sidebar-folds-and-globals.md) §5.2〜§5.3) である。しかし更新されたこと自体は分かっても、何が変わったかを確認する手段が無かった。ccmsg の変更はコミットログにしか無く、1 バージョンあたり数十行のコミットメッセージが並ぶため要点が把握しにくい。

Claude Code 本体は `https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md` に `## <版>` 見出しで変更点を公開しており (2026-11-06 確認、最新節は `## 2.1.318`)、GitHub は見出しアンカー (`## 2.1.318` → `#21318`) を自動付与する。

## Decision

### 1. 目的

バージョンごとの変更点を 1 画面で把握でき、webui のバージョン表示から該当節へ直接飛べるようにする。増やしたくないのは、バージョン上げの手数と、変更点を書き忘れたリリースである。

### 2. 配置はリポジトリ直下の `CHANGELOG.md`

- GitHub はリポジトリ直下の `CHANGELOG.md` をトップ画面から辿りやすく扱い、バージョンアンカーで外部から直接リンクできるため、webui の遷移先として安定した URL になる
- `kawaz/*` のドキュメント配置規約 (reference の `docs-authoring/docs-layout`) でも、ルート直下は `README{,-ja}.md` と任意の `CHANGELOG.md` のみを許容している
- 日本語のみで記述し、英訳は持たない

### 3. 書式

- Keep a Changelog に倣い新しいバージョンを上に置く。各バージョンは数行の箇条書きとし、`Added` / `Changed` 等の小見出しは設けない
- 見出し行は `## v<版> <a id="v<版>"></a>` 形式とする (例: `## v0.215.0 <a id="v0.215.0"></a>`)。GitHub の自動見出しアンカーは `.` を落として `#v02150` になり読みにくいため、明示アンカーで `#v0.215.0` を与える
- GitHub は Markdown の `id` を `user-content-v<版>` として描画し、`#v<版>` でアクセスすると該当要素へスクロールする (2026-11-06、`<a id="v1.7.1">` を持つ公開リポジトリで動作確認済み)
- 日付は見出しの次行に書く。見出し行をバージョンとアンカーのみに統一することで、§4 のゲートが行の完全一致で検証できる
- 「Unreleased」節は設けず、bump のたびに新バージョン節を追記する
- 本仕組み導入より過去のバージョンは遡って書かない

### 4. bump と push のゲート

- justfile に `check-changelog [version]` を追加し、`CHANGELOG.md` の先頭の `## ` 行が `## v<version> <a id="v<version>"></a>` と完全一致しない場合は失敗とする (`version` 省略時は `bump-semver get` の現在バージョン)
- `just bump-version` は `bump-semver <bump> <version ファイル群>` を `--write` 無しで先行実行して新バージョンを算出し、`check-changelog <新版>` を通過してから version ファイル更新と Release コミットを行う。節が未記載なら version ファイルに触れず停止し、追記すべきテンプレートをエラーメッセージに表示する
- bump 実行者は事前に節を追記してコミットする (`ensure-clean` があるため未コミット状態では bump できない)
- `just push` の依存に `check-changelog` (現在バージョン) を `check-version-bumped` と同階層で組み込み、push 時にも Release コミットに節が伴うことを保証する (`push-without-bump` には含めない)
- 先頭節の一致まで要求することで、古い節の下への誤記やバージョン番号の打ち間違いも同一検査で検出できる

### 5. webui のバージョンリンク

- **ccmsg バージョン** (状態行の `ccmsg v<版>`、GLOBALS の daemon 版): `https://github.com/kawaz/claude-ccmsg/blob/main/CHANGELOG.md#v<版>` (§3 の明示アンカー)
- **Claude Code バージョン** (状態行の `claude v<版>`、GLOBALS の Claude Code 版): `https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#<アンカー>` (`2.1.318` → `21318`)
- GitHub 見出しアンカー規則 (小文字化、文字・数字・`_`・`-`・空白以外を除去、空白を `-` へ置換) を webui の `githubHeadingAnchor` で実装する
- バージョン文字列は外部値のため fragment には `encodeURIComponent` を適用する
- 該当節が無いバージョン (古すぎる・新しすぎる) でもページ先頭が開くだけで壊れない
- 新規タブで開く (`target="_blank" rel="noopener noreferrer"`)。`noreferrer` により tailnet 上の webui origin を GitHub へ送らない
- 見た目: 状態行は「枠なし 1 行、押せるのは値だけ」([DR-0041](./DR-0041-request-model-effort-override.md) §6) を保ち、行文字色・下線なし・hover/focus 時のみ下線とする (GLOBALS も同様)。`title` 属性の最終行にリンク先 URL を表示する
- バージョン未取得時は従来どおり状態行では非表示、GLOBALS では `—` とし、リンクも付けない

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| `docs/` 配下に置く | GitHub のルート直下特別扱いと短い URL を失う |
| GitHub Releases に書く | 作業が `just` 外 (gh / Web) へ広がり、ローカル checkout に履歴が残らずゲートも外部 API に依存する |
| コミットログから自動生成する | コミットメッセージは詳細すぎてバージョン単位の要点にならず、読まれない長文が増える |
| 見出しに日付を入れる (`## v0.214.1 - 2026-11-06`) | 見出し行が日付で変動し、ゲートの完全一致検証が複雑になる (§3) |
| 明示アンカーを持たず GitHub 自動アンカーを使う | `## v0.215.0` が `#v02150` となりバージョンの区切りが失われる |

## Consequences

- `just bump-version` の前に `CHANGELOG.md` の節を追記する手順が 1 つ増える (忘れると必要な書式を示して停止する)
- 本仕組み導入以前のバージョンは `CHANGELOG.md` に存在せず、リンクはページ先頭を開く
- Claude Code の `CHANGELOG.md` 見出し書式 (`## <版>`) が将来変わってもページ先頭が開くだけで壊れない

## 関連

- [DR-0020](./DR-0020-session-status-tab.md) Addendum — 状態行の版
- [DR-0041](./DR-0041-request-model-effort-override.md) §6 — 状態行の見た目
- [DR-0043](./DR-0043-sidebar-folds-and-globals.md) §5 — GLOBALS の版
