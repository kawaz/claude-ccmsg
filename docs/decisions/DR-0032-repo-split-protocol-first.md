# DR-0032: リポ分離と規約ファーストの作り直し (daemon / protocol / webui)

Status: Accepted (2026-09-08。骨子は kawaz 裁定、細部は統括判断)
Date: 2026-09-07
Sponsor: kawaz (2026-09-07)「この機に抜本的な作り直し」「リポ分離を基本方針」「規約ファーストで」「プロトコルも一度見直す」
関連: [docs/findings/2026-09-07-webui-component-inventory.md](../findings/2026-09-07-webui-component-inventory.md)、[docs/issue/2026-09-07-multi-host-cluster.md](../issue/2026-09-07-multi-host-cluster.md)、[docs/design/webui-architecture.md](../design/webui-architecture.md) (Draft、本 DR 確定後に再構成)

## 1. 背景

webui の棚卸しにより、client 37k 行のうち TSX 側に負債が集中していること (全状態購読 7 個、`AppState` 39 フィールドの単一オブジェクト、store 外ミニ store 10 箇所、参照 0 の export 37 個、二重実装群) が実測で判明した。並行して、複数ホストの daemon を mesh で束ねる計画 (`multi-host-cluster`) があり、異なるバージョンの daemon 同士が共通の契約で通信する必要が生じている。

モノリポは初期成長には有効だったが、機能が積み上がった現在では各層のコンテキストが混在し、契約 (`protocol`) も「同一ツリーで同時に変える」運用により版付きの規律を欠いている。

## 2. 決定

### 2.1 リポ構成

| リポ | 責務 | 含むもの |
|---|---|---|
| **protocol** | 契約の正本。型・op・event・エラーコード・版 | schema と TS 型、互換規則、変更手順 |
| **ccmsg** (daemon) | セッション管理・通信制御・API (UDS / WS / HTTP) | daemon、cli、`plugins/claude`、`plugins/codex` |
| **webui** | 表示と操作。daemon とは契約のみで通信 | Preact + `@preact/signals` の SPA (静的サイト) |

- **規約ファースト**: 変更はまず protocol で定義し、daemon と webui はそれに従う。protocol 変更なしに片側が相手の内部構造を知る経路を作らない
- **webui は daemon から配信しない**: webui は独立した静的サイトとして Caddy / Tailscale の FQDN を持ち、daemon は API (WS / HTTP) のみ提供する。別 origin からの WS 接続になるため、daemon の origin 制限 (DR-0004 の identity pinning) は「許可 origin の設定」へ改める
- **状態層は `@preact/signals`** (QUESTIONS WA-Q1 = a): DR-0005 §1 の action / reducer は「state module に集約した更新関数 = action」に読み替えて supersede する (WA-Q3 = a)

### 2.2 進め方

新系 (protocol v2 の daemon + 新 webui + 新 plugin) は**別 instance として並走させ、旧系 (現行 daemon + webui + plugin) は凍結して放置する** (kawaz)。instance ごとに socket / state dir / room 記録が `iss` 由来パスで分離されるため、両系が共有するのは読み取り専用の外部資源 (`claude agents`、`sessions/<pid>.json`、transcript、hyoui) のみとなる。daemon が v1 / v2 を両受けする必要はない。

1. protocol を版付きの契約として切り出す。session 系オブジェクトには最初から `instance` を含める
2. 新 daemon を新 instance (別 FQDN / socket / state dir) として起動し、新 webui を別リポ・別 FQDN で接続する
3. 画面単位で新 webui を構築する。移植対象は [webui-rebuild-checklist](../design/webui-rebuild-checklist.md) で管理し、参照 0 やテスト未 import の部品は移植しない
4. 新系導入前に、旧 plugin の最終 patch で **PATH への symlink と「PATH の新版への self-exec」(DR-0007) を止める**。旧系は plugin cache 内の絶対パスで完結させ、PATH 上の `ccmsg` は新系が専有する (旧セッションの hook / skill / `reply_via` は既に絶対パスを使用)
   - **決定 (2026-10-18、実装済み)**: launcher (`bin/ccmsg`) は自 plugin の CLI のみを起動し、PATH の `ccmsg` への self-exec および PATH symlink の書き換えを廃止する (DR-0007 §2・§4 の自己更新 / self-exec を停止)。v2 の有無にかかわらず v1 単独で必要な理由は以下のとおり
     - hook と skill は plugin root の絶対パスで launcher を起動するため、動作版は Claude Code が解決した plugin root で決まる。PATH 上の `ccmsg` は利用者が置く別配布物やラッパーであり得、版比較して PATH へ exec すると plugin 外の実行ファイルへ hook が渡るリスクがある
     - cache パス形式 (`<marketplace>/<plugin>/<version>`) からの版抽出は、marketplace 名や plugin 名の変更で黙って壊れる
     - shell や launchd から呼ぶ口は、PATH に置く専用 launcher として分離する (次の決定)
   - **決定 (2026-10-28)**: PATH に配置する launcher (`packages/cli/path-launcher.sh`) は、Claude Code に現在インストールされている `ccmsg-v1` の `bin/ccmsg` へ毎回 exec する (plugin 更新時に PATH 側を触らない)。launchd など plugin cache が PATH に載らない環境向けの口であり、hook / module 経路には影響しない
     - 委譲先は `<config dir>/plugins/installed_plugins.json` の `plugins["ccmsg-v1@ccmsg-v1"]` のうち `user` scope 項目の `installPath` で決定する (版比較や cache パス解釈は行わない。project / local scope は特定プロジェクト依存のため無視。plugin / marketplace 改名時の key 不一致はテストで固定し、不一致時はエラー終了する)
     - config dir は `CLAUDE_CONFIG_DIR` (未設定・空なら `~/.claude`) とし、CLI / daemon と規則を揃える (`~/.claude*` の自動探索は行わない。launchd 等で `~/.claude` 以外を使う場合は呼び出し元が `CLAUDE_CONFIG_DIR` を渡す)
     - 委譲先を決定できない場合 (記録不在・不正 JSON・`user` scope 不在・`bin/ccmsg` 不在・`jq` 不在) は、原因と対処を 1 行 stderr に出して exit 1 とする
     - POSIX `sh` で実装し `bun` なしで起動する (JSON 読み取りは `/usr/bin/jq` を使用)。plugin の `bin/` には置かない (Claude Code が plugin の `bin/` をセッション PATH に自動追加するため、重複コマンドになるのを防ぐ)
     - `just install-launcher [dest]` (既定 `~/.local/bin/ccmsg`) は **copy** で配置する (cache や repo checkout への symlink は更新・未 commit 編集・移動で壊れるため)。既存ファイルが本 launcher の copy (2 行目の目印一致) なら置換し、それ以外 (symlink 含む) は上書きせず中断する
   - **決定 (2026-11-25)**: launcher (`bin/ccmsg`) は CLI 起動前に自 plugin root の依存インストール完了を確認し、未完了なら `bun install --frozen-lockfile` を実行する (`claude plugin install/update` は `workspaces` を持つ `bun.lock` に対して依存を入れないため — Claude Code 2.1.332 で確認、`docs/findings/2026-11-25-plugin-dependency-install.md`)
     - 完了判定はインストール成功時に作成する印ファイル `node_modules/.ccmsg-deps-installed` で行う (`node_modules` 自体の有無だと、`bun install` 実行途中で起動した並行 CLI が `Cannot find package` で落ちる — `docs/issue/archive/2026-11-25-cli-runs-while-deps-install-in-progress.md`)
     - インストールは `bun.lock` への `flock(2)` (Linux は `flock(1)`、macOS は `lockf(1)`、どちらも無ければ無排他) で排他制御する。待機側はロック解放後に印を再確認し、無ければ自分で実行する。プロセス異常終了時はカーネルがロックを解放し印も残らないため次回自動回復する
     - 印が存在する通常時はファイル存在確認 1 回のみで終了し、ロックも `bun install` も呼ばない。インストール失敗時は best-effort で黙って CLI を起動する
5. **切替は config home (= instance) 単位で一括**実施する: 該当 config home で旧 marketplace の plugin を disable し、`ccmsg plugin install claude --config-home <dir>` を導入する (同一 config home で新旧 plugin が同時有効な期間を作らない)。稼働中の旧セッションは subscribe Monitor と絶対パスで寿命まで旧系と通信でき、gateway の webhook 通知先には新 instance を追加登録する
6. 日常利用が新系へ移行した時点で旧系 (daemon / `packages/webui` / 旧 plugin) を停止・削除する。旧 room 履歴は移行せず、必要な間は旧 webui で閲覧する

### 2.3 コンポーネント整理に持ち込む規約 (クラスタ化由来)

クラスタの単位は **instance** (1 config home につき 1 daemon、kawaz) とする。同一 PC 上の複数 instance (personal / emrd 等) も独立メンバーとし、`host` は instance の 1 属性とする。

- session 系オブジェクトは `instance` 属性を持つ (紐付けは最低 1 回で足りる)
- per-instance の値 (接続状態・`hello` 能力フラグ) とクラスタ全体の値を混在させない
- room id は instance を含意する
- instance は自身の config home のみ参照する (`~/.claude*` 自動検出を廃止)

### 2.4 配布 (kawaz)

- `ccmsg` (daemon + CLI) を `bun install -g` / `brew install` で導入し、これを入口とする
- エージェント側 plugin は `ccmsg plugin <install|update> <claude|codex> [--config-home <dir>]` で ccmsg が配布する (Claude Code はローカルパス marketplace として登録、codex はその拡張機構に合わせる)
- config home は instance ごとに 1 つ持ち (§2.3)、`--config-home` で対象 instance を指定する
- これにより plugin cache 内のソースを `bun run` する構造 (DR-0007 の PATH 自己更新含む) が不要になる

## 3. 細部の確定 (統括判断、異論があれば直す)

- **リポ分割**: `kawaz/ccmsg` (daemon + cli + `plugins/claude` + `plugins/codex`)、`kawaz/ccmsg-protocol`、`kawaz/ccmsg-webui` の 3 リポとする
- **非互換方針**: 互換経路は持たない。protocol の major が異なる相手とは通信せず、webui に更新・リロード警告を出す ([DR-0002](./DR-0002-daemon-supervision.md) §4)
- **protocol 配布**: npm registry の `@ccmsg` org 配下に `@ccmsg/protocol` として publish する (unscoped の `ccmsg` は第三者取得済みのため本体・webui も `@ccmsg/*` 配下)。`ccmsg` と `ccmsg-webui` は `package.json` で版を固定して依存する
- **版付け**: 契約版は `PROTOCOL_VERSION` (`{ major, minor }`、上げ方は [DR-0002](./DR-0002-daemon-supervision.md) §4)。package 版は semver とし、protocol major 変更で major、tool / op 追加削除・schema 変更 (protocol minor) で minor を上げる
- **DR / docs の移管**: リポ分離時点で webui 固有 DR (0005 / 0010 / 0014 の UI 部 / 0015 / 0018 / 0020〜0022 / 0024〜0026 / 0031) は新 webui リポの設計文書へ移し、本リポの INDEX に移管先を記録する。protocol 固有 DR (0003 / 0006 / 0011 / 0016 / 0017 / 0029) は contract リポの DESIGN と op 表へ吸収済みのものから Superseded にする
- **instance 起動**: 常駐方式。`ccmsg daemon add <config home>` で登録し、`ccmsg service register` が監督者 (`ccmsg daemon supervise`) を launchd / systemd に登録して instance を子プロセスとして管理する
- **エージェント側 plugin 配布**: `ccmsg plugin install <agent>` を正本とし、対称な `status` / `uninstall` と receipt による変更巻き戻しを備える。先行事例調査は `kawaz/ccmsg` `docs/research/2026-09-08-plugin-distribution-survey.md`
- **instance 間認証**: [mesh-peer-auth](../design/mesh-peer-auth.md) / [mesh-self-identification](../design/mesh-self-identification.md) を採用 (自己識別の「全 peer 到達必須」条件は緩和)

## 4. 却下した案

- **モノリポ内で新 package として作り直す**: 並走は可能だが同一ツリー内で契約規律が緩みやすくコンテキストも減らない。mesh 用の契約版管理も別途必要になる
- **現 webui の段階的リファクタ** (`webui-architecture` Draft §8): 購読層置換自体は妥当だが、二重実装や参照 0 の部品を引き継いでしまう。「今の形の再現」を目的にしない (kawaz)

## 5. 影響

- 契約変更が 2〜3 リポにまたがるため、「先に protocol で決める」規律を守らないとモノリポより遅くなる
- release / bump / CI パイプラインが 3 本に増える
- DR-0004 (origin 制限) と DR-0005 (配信形態・state 層) の一部を supersede する。DR-0001 §1 (single host) と DR-0002 §4 (後方互換なし) の前提も mesh の契約方針 (§3) 確定時点で更新される
