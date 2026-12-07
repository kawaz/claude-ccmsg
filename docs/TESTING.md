# テスト規約

このリポジトリでテストを書く・直す・レビューする際の規約。共通規約（テストを緩めて green にしない、網羅観点、仕様としての意図コメント、flaky 対応）は個人共通ルールを正本とし、本書にはこのリポジトリ固有のルールのみを記す。

- [test-integrity](https://github.com/kawaz/claude-rules-personal/blob/main/for-all/rules/test-integrity.md) — テストを緩めて green にしない
- [test-coverage-checklist](https://github.com/kawaz/claude-rules-personal/blob/main/reference/testing/test-coverage-checklist.md) — RED / GREEN / REFACTOR と網羅観点
- [test-as-spec-comments](https://github.com/kawaz/claude-rules-personal/blob/main/reference/testing/test-as-spec-comments.md) — 意図コメントの書き方
- [flaky-accountability](https://github.com/kawaz/claude-rules-personal/blob/main/reference/testing/flaky-accountability.md) — 失敗テストへの対処順と flaky 認定の説明責任

## 原則

- **再現テスト先行**: バグ修正は、先に失敗する再現テストを書いて落ちることを確認してから直す。再現基盤が無い層では、基盤の追加も修正に含める
- **テストを緩めない**: 失敗時に入力・assert・timeout を緩めて通さない。意図と assert を書き換えるのは仕様変更時のみ
- **振る舞いを固定する**: 外部から観測できる仕様を検証し、内部手順（呼び出し順・中間状態・件数や配列 index）に依存させない

## テスト層の使い分け

```mermaid
flowchart LR
  UNIT["単体 / op 直接呼び出し (stubDaemon)"]
  INPROC["in-process daemon + UDS (startInProcessDaemon)"]
  CHILD["子プロセス daemon (startTestDaemon)"]
  DOM["webui コンポーネント / hook (happy-dom + withDom)"]
  E2E["実ブラウザ E2E (Playwright: Chromium / WebKit)"]

  UNIT --> INPROC --> CHILD
  DOM --> E2E
```

| 層 | 使う場面 | 共通ヘルパー |
| --- | --- | --- |
| 単一 op の応答検証 | `handleRequest` を直接叩くテスト（本番と同じ `createDaemon` を使用） | `packages/daemon/test/drive-request.ts` の `stubDaemon` |
| wire / 接続状態が絡む op | `hello` 済み接続の状態が必要なテスト（同一プロセス内 daemon へ UDS 接続） | `packages/daemon/test/helpers.ts` の `startInProcessDaemon` |
| プロセス境界の検証 | 環境変数切替、lock / pid / 再起動、HTTP、agents poll など | `packages/daemon/test/helpers.ts` の `startTestDaemon` |
| webui DOM / hook 配線 | コンポーネントや custom hook のマウント・effect・store 反映 | `withDom()`、`renderHook`、`timeline-harness.ts` |
| 実ブラウザ固有の挙動 | 入力イベント順、ブラウザ既定動作、CSS の実効結果（`just e2e`） | `packages/webui/e2e/harness.ts` |

## 構造と共通ヘルパー

- **wire 通信**: daemon との通信は `packages/daemon/test/helpers.ts` の `TestClient` を使う。受信行は `readStreamItem` でスキーマ検証し、スキーマ外のフィールドがあれば失敗させる
- **接続・fixture・CLI**: `hello` 済み接続は `sessionConn` / `userConn`、fixture ディレクトリは `fixtureDir`、CLI 実行は `packages/cli/test/run-cli.ts` の `runCli` を使う（テストごとに connect / hello を手書きしない）
- **JSON 比較**: 文字列のまま比較せず、スキーマまたは `jsonObjectOf` でパースしてから比較する
- **行ビルダー**: transcript / room の行は `packages/protocol/test/transcript-rows.ts` のビルダーで生成する
- **フレーム抽出**: 送信フレームは配列の何番目かではなく `op` で引く

## 決定性と環境隔離

### 時間と非同期

- **「起きないこと」の証明**: `sleep` で待たず、marker の round-trip（`readEventUntil` 等）で順序づけてから溜まったイベントやファイルを検証する
- **時刻注入**: 時間依存コードは clock を注入する（`hooks/engine.ts` の `Engine.clock` と同型）。テストは実時間を待たず、外部プロセスの観測のみ deadline 付き retry を使う
- **ポート**: 必ず `0`（ephemeral port）を使う。固定ポートは禁止
- **timeout**: preload（`packages/testkit/src/test-env.ts`）の `setDefaultTimeout` で全テスト共通の値を設定している（bun は `bunfig.toml` の `[test].timeout` を読まない）。個別に延ばす場合は理由をコメントに残す

### 一時ファイル・環境変数・HOME・プロセス

- **一時ディレクトリ**: `os.tmpdir()` 配下に `mkdtemp` で作成しテスト後に消す。`perTestTmpDir()`（`packages/testkit/src/tmp.ts`）を使えばテスト終了時に自動削除される。preload は実行ごとに `/tmp/ccmsg-run-*` を作って `TMPDIR` に向け、終了時（timeout・失敗含む）に一括削除する。未削除が残った場合はテスト run を落とす。UNIX socket 用に短いパスが必要な場合は `/tmp` を直書きせず `shortTmpDir` を使う
- **`CCMSG_*` 環境変数の隔離**: preload がテストプロセスの環境から `CCMSG_*` をすべて除去し、テスト用の値（`CCMSG_AGENTS_POLL=off`、`CCMSG_TEST_LIFELINE`）のみ設定する。子プロセス（CLI・daemon）もこれを継承するため、必要なテストだけが明示的に渡す
- **daemon への環境注入**: daemon は `process.env` を直接読まず、`DaemonHost.env` / `daemon.env` から読む（`process.env` を渡すのは本番の `startDaemon` のみ）。テストでは `testProcessEnv()`（`PATH`・`TMPDIR`・`CCMSG_TEST_LIFELINE` のみ）に必要な値を足して組む
- **`HOME` と `CLAUDE_CONFIG_DIR` の隔離**:
  - 子プロセス daemon / CLI には `testHomeEnv(dataDir)`（`<dataDir>/home` と `<dataDir>/claude-config`）を渡す。開発者の `$HOME/.claude*` を読んで速度や結果が変わるのを防ぐため。独自に `.claude*` を用意するテストは `extraEnv` で上書きする
  - 同一プロセス daemon には環境変数ではなく `DaemonHost.home` で渡す（bun の `os.homedir()` は起動時の `HOME` をキャッシュし、後からの `process.env.HOME` 変更を反映しない）。`$HOME` を扱うテストは `ctx.daemon.home` を参照する
  - 偽 `HOME` は必ず実在する一時ディレクトリにする（`/home/...` は macOS の autofs が反応して bun 子プロセスが秒単位で遅くなる。[findings](./findings/2026-11-11-macos-autofs-home-slows-bun-child.md)）
- **生存 PID の取得**: 「生きている別プロセス」の PID が必要な時は `perTestLivePid()`（`packages/testkit/src/live-pid.ts`）を使う。`process.ppid` や `1` や固定値は環境で生死が変わるため使わない（[findings](./findings/2026-11-11-tests-fail-when-bun-parent-exits.md)）
- **daemon の確実な停止 (lifeline)**: テストが起動した daemon は `finally` で明示停止する（`stopTestDaemon` / `ccmsg daemon stop` / SIGTERM）。停止漏れがあっても preload が立てる `CCMSG_TEST_LIFELINE` ソケット切断で自動終了し（`packages/testkit/src/lifeline.ts`）、全テスト終了時に残存していれば run を落とす。子プロセス起動時は `CCMSG_TEST_LIFELINE` を落とさないこと（`bun test` は `exit` / `beforeExit` を発火しないため `process.on("exit")` による後始末は効かない）

### グローバル・DOM モックの復元

`bun test` は全ファイルを単一プロセスで実行するため、戻し忘れは他ファイルを壊す（しかもファイル実行順は macOS と Ubuntu で異なる）。

- `WebSocket` 等のグローバル差し替えは `packages/webui/test/helpers.ts` の `stubGlobal` を使い `afterEach` で戻す
- `localStorage` / `sessionStorage` は同 `helpers.ts` の `MemStorage` を `stubGlobal` で差し替え、`afterEach` で戻す
- `HTMLElement.prototype` 等のプロパティ差し替えは `stubProperty` で元の descriptor に戻す（`delete` で消すと happy-dom 本来の定義まで消えて後続テストで `undefined` になる）

## webui テスト

- **マウント検証が基本**: コンポーネントと hook は happy-dom にマウントし、effect の配線まで検証する。pure 関数の単体テストは補助にとどめる
- **DOM 基盤**: DOM を使うテストファイルの冒頭で `withDom()`（`packages/webui/test/dom.ts`）を 1 回呼ぶ。Preact の `render` は `act`（`preact/test-utils`）で包み、effect 実行後の DOM と render 回数を検証する（例: `use-store-state.dom.test.ts`）
- **custom hook**: `packages/webui/test/render-hook.ts` の `renderHook` で単体マウントし、戻り値と DOM を確認する（ref 用 DOM は `extra` で描画）
- **Timeline**: `packages/webui/test/timeline-harness.ts` を使う。`FakeTranscriptWs` が要求を記録し任意タイミングで応答を返すことで、本物の store / reducer を経由して描画されるまでを検証する
- **役割分担**: 配線の正しさは happy-dom、実ブラウザ固有の挙動は `just e2e`、見た目の確認は Playwright (`/verify`) で行う

## 実ブラウザテスト (`just e2e`)

happy-dom では再現しないイベント順序・ブラウザ既定動作・CSS 適用結果を、Chromium と WebKit で検証する。

- **配置と実行**: `packages/webui/e2e/*.e2e.ts` に置き、`just e2e` で実行する（`just test` からは除外。CI・push ゲート外）。`bunfig.toml` の preload は同様に有効。ブラウザ未導入時は `just e2e-install` で入れる
- **共通ハーネス**: `packages/webui/e2e/harness.ts` が提供する隔離 daemon（`startWebui`、ephemeral HTTP ポート付き）、ブラウザ一覧（`BROWSERS`）、セッション一覧の注入（`fixturePeers` / `routePeers`）を使う。transcript が必要なテストは `startWebui` が返す `home` 配下に transcript を書き、`sock` へ session として `hello` する（例: `btw.e2e.ts`）
- **UNIX socket パス**: daemon 側は Bun が `sun_path` 超過パスも扱えるため run 一時ディレクトリをそのまま使う（[findings](./findings/2026-10-18-unix-socket-long-path-bun.md)）。Playwright 自身の `PWTEST_SOCKETS_DIR` のみ `shortTmpDir` を向ける
- **macOS 画面ロックと WebKit**: macOS で画面消灯・ロック中は WebKit にポインタイベントが届かず timeout する（[findings](./findings/2026-11-22-webkit-e2e-click-after-display-sleep.md)）。`just e2e` は開始前に画面状態を確認（`screen-check.ts`）し、消灯・ロック中なら WebKit 分を `describe.skipIf` でスキップして理由を表示する（Chromium は実行）。実行中は `caffeinate -d` で自動消灯を防ぐが手動ロックは防げないため、WebKit 検証時はロック解除状態で実行する
- **セレクタと timeout**: 要素は role・見出し・label で選び class 名に頼らない。各テストは `E2E_TIMEOUT_MS` を上限とする（ブラウザ起動と初回 bundle ビルドを含むため）

## 命名・記述・lint・カバレッジ

- **テスト名**: 保証する内容を仕様の語彙で書く
- **出典**: DR 番号または `docs/findings/` のパスで書く。チャット room 番号や mid はリポジトリ外で解決できないため書かない
- **現在契約のみを書く**: 過去の実装やバグ経緯はコミットログや DR に残し、テストには書かない
- **制御文字**: NUL 等の非 ASCII 制御文字は生文字で書かず `"\0"` のようにエスケープする（VCS がバイナリ扱いするのを防ぐ）
- **lint**: テストも本番と同一ルールで lint する（`.oxlintrc.json` にテスト向け緩和を置かない）。`any`・型アサーション・非 null アサーション `!` は禁止し、値は `defined` / `propsOf` / `jsonObjectOf` で読む
- **カバレッジ**: `just coverage` の package 別下限（`justfile` の `coverage-thresholds`）を下回らない。下限は上げる方向にのみ更新する。基準値と読み方は [テストカバレッジの基準値](findings/2026-10-14-test-coverage-baseline.md)

## flaky 対策

「flaky」「たまに落ちる」で調査を打ち切らない。対処は test-integrity と flaky-accountability に従う（過去に 1 回目のみ 5 秒 timeout した事象の記録は [archive](issue/archive/2026-10-10-just-test-one-timeout-unidentified.md)）。
