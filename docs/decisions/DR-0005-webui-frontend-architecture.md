# DR-0005: webui フロントエンドアーキテクチャ (workspace 化を見込んだ器)

- **Status**: Accepted (2026-07-10、kawaz レビュー裁定「何でも良い」= 一任により承認)。§1 の action/reducer と §3 の配信形態は [DR-0032](./DR-0032-repo-split-protocol-first.md) §2.1 が supersede (状態層は `@preact/signals`、webui は別リポの静的サイト)
- **Date**: 2026-07-09
- **Author**: AI agent
- **一次資料**: [docs/research/2026-07-09-kawaz-webui-vision-statement.md](../research/2026-07-09-kawaz-webui-vision-statement.md)
- **関係 DR**: [DR-0004](./DR-0004-webui-architecture.md) §4 のクライアント実装方式 (vanilla ESM 直書き) を supersede する。DR-0004 のそれ以外 (§1-3, §5-6: daemon 内蔵 / WS 同一プロトコル / identity pinning / bind / ロケータ) は不変

## 記述規約 (attribution)

DR-0001 と同じ: **[kawaz]** = 一次資料に逐語あり / **[提案]** = エージェント由来 / **[保留]** = 意図的に未決。

## Context

kawaz の長期ビジョン [kawaz]: webui はメッセージング UI にとどまらず、最終的に「セッション一覧 / セッション jsonl のリッチビューア / room 一覧 / プロジェクトのファイルツリー + ファイルビューア」を備えた **基本的な作業がすべてできる workspace UI** へ育てたい。一気に最終形は目指さないが、器はそこまで見込んだ設計にする。構成の好みとして「雑にペラ1の詰め込み HTML+JS にせず、コンポーネント化 + 各種アクション/メッセージの形式化 + reducer で処理する構成」が明示された。

手続き的な DOM 操作は画面種別が増えると状態管理が破綻するため、規模が小さいうちに器を移行する。

## Decision

### 1. 状態管理: 中央 store + typed action + reducer [kawaz 要求]

- アプリ状態は単一の store に集約し、状態更新は **型付けされた action の dispatch → reducer** のみに限定する (Elm / Flux アーキテクチャ)
- WS で届く protocol イベント (`msg` / `member` / `restarting` 等) も action に正規化して同一 reducer 経路で処理し、サーバイベントと UI 操作を同じ形式化に乗せる
- 副作用 (WS 送信・再接続) は store 外の effect 層に隔離し、reducer を純粋に保つ

### 2. コンポーネント: preact + TSX [提案]

- UI は preact の関数コンポーネントに分割する。TSX 採用によりクライアントコードもリポの strict TypeScript 型検査に入る (vanilla JS は tsc の対象外だった)
- **preact 選定理由**: 軽量 (数 KB) かつ成熟しており、React 互換のコンポーネントモデルで将来の画面追加 (session viewer / file tree) に耐える。React は同等の利点に対してサイズと依存が重い

### 3. 配信: Bun.build によるサーブ時トランスパイル、ビルド成果物を持たない [提案]

```mermaid
flowchart LR
  START["HTTP listener 起動 → app.prepare()"] --> BUILD["Bun.build (browser / minify / splitting) + gzip 圧縮"]
  BUILD --> READY["配信可能 (gzip 応答 / 初回要求はここまで待機)"]
  READY --> BR["背景で 1 asset ずつ brotli (quality 11) 圧縮"]
  BR -->|"全 asset 完了"| SWITCH["全 asset を一括で brotli 対応へ切替 (ETag: -br)"]
  BR -->|"失敗"| FALLBACK["gzip のまま配信継続 (次回要求で再試行)"]
```

- **サーブ時ビルドと gzip の先行準備**: リポに bundler 設定や `dist` を持たない方針 (DR-0004 §4) を維持する。HTTP listener 起動時に daemon が `prepare` (DR-0004 §4) を呼び、webui は `Bun.build` (`target: "browser"`, `minify`, `splitting`) で TSX をトランスパイル + バンドルし、gzip 圧縮まで完了させてメモリに保持する。listener 起動直後のリクエストはビルドと gzip の完了を待つ
- **brotli (quality 11) の段階切替**: gzip が揃った後に brotli を作成し、全 asset 完了時点で以降の応答を brotli へ一括切替する (`Accept-Encoding` に従い、gzip のみ対応クライアントには gzip を返す)。完了前は brotli 対応クライアントにも gzip で応答する。どちらも identity のバイト列は同一であり、HTML シェルの ETag は coding ごとに分ける (`"<sha256>-gzip"` / `"<sha256>-br"`) ため、gzip 時の ETag で再検証が来ても切替後は 200 で brotli 本文を返す。`/assets/` は ETag を持たず immutable のため、gzip で取得済みのクライアントはそのまま使い続ける
- **brotli 圧縮の逐次実行と API 選定** (選定基準日: 2026-11-20): `node:zlib` のコールバック形式 (`brotliCompress`) を使い、イベントループ外で **1 asset ずつ直列**に圧縮する。全 asset を並列投入すると thread pool 3 本時に daemon の非同期 fs 読み込みが最大約 300ms (CI の 3 core runner で約 1 秒) 待たされたが、1 つずつにすれば待ちは 10ms 未満に収まり、全体時間が約 1.7 秒から約 2.4 秒へ延びても gzip 配信中なので誰も待たない。Worker 内同期実行でも fs 待ちは消えるが thread と module が増えるだけで差がなかった ([docs/findings/2026-11-20-webui-brotli-later-pool-wait.md](../findings/2026-11-20-webui-brotli-later-pool-wait.md))。`node:zlib` を選ぶのは品質を明示できるため (Bun 組み込みの `Bun.gzipSync` / `Bun.deflateSync` / `Bun.zstdCompress*` には brotli がなく、`CompressionStream("brotli")` は bun 1.4.4 で quality 11 相当を出力するものの品質指定 API がない)
- **HTTP 無効時の省略と thread pool 影響**: HTTP listener を立てない daemon (`CCMSG_HTTP_BIND=off` や全 bind 失敗時) はビルドも圧縮も行わない。ビルドと圧縮はプロセスの thread pool (core 数または `UV_THREADPOOL_SIZE`) を消費するため、core 数の少ない環境ではその間に daemon の非同期 fs 読み込み (hello の所在導出、send の state file 走査) が待たされうる
- **`prepare` の解決と失敗扱い**: `prepare` は brotli まで全完了した時点で解決し、失敗時はその理由で reject する。daemon は `http: the fallback has prepared (N ms)` / `http: the fallback's prepare failed after N ms: …` をログ出力する。brotli 生成に失敗しても gzip のまま配信を続け、次のリクエストで再生成を試みる
- **キャッシュとハッシュ付き URL**: 成果物は Bun の内容ハッシュ付きファイル名 (entry は `app.[hash].js`、dynamic import 先は `[name]-[hash].js` chunk) で `/assets/` から immutable 配信する。スタイルシート (`app.css`) は Bun.build を通さずそのまま保持し (Bun CSS bundler による書き換えを避ける)、内容ハッシュから `app.<hash>.css` を生成して同じく `/assets/` から immutable 配信する。HTML シェルは両者のハッシュ付きファイル名を埋め込んで返す。初回描画に不要な部品 (シンタックスハイライタと言語文法) は chunk 分割して利用時に読み込む
- **配布上の前提とエラー可視化**: 配布は `bin/ccmsg` → `bun run` 前提で bun runtime が常に存在する。外部依存 (`hono` / `preact`) は plugin cache に `node_modules` 実体なしで bun auto-install により解決される (配布物で実機確認済み)。ビルド失敗時はページ表示時に 500 + エラーメッセージとして可視化し、silent fallback は行わない

### 4. 段階導入: 今やるのは器の移行のみ [提案]

- **Phase 1 (本 DR の実装範囲)**: 既存機能 (room 一覧 / room view / post / peers / ロケータ) を新アーキテクチャへ等価移行する。機能追加は行わない
- **後続フェーズ**: workspace 化の機能群 (セッション一覧 / jsonl ビューア / ファイルツリー + ビューア) は roadmap issue で管理し、daemon 側 API 拡張を伴うため着手時に DR を追補する
- **過剰設計の禁止**: ルーティングや store は現画面数に必要な最小形にとどめ、将来機能向けの未使用抽象を先行導入しない

## Alternatives considered

| 案 | 判定・理由 |
|---|---|
| vanilla ESM 直書き (フレームワーク・bundler なし) | 不採用。メッセージング MVP だけなら素の DOM で足りるが、workspace 化ビジョンでは手続き的 DOM 操作の状態管理が先に破綻する。「雑にペラ1」の明示否定 [kawaz] |
| React | 不採用。preact とコンポーネントモデルは同等で、サイズ・依存が重いだけ |
| htm (タグ付きテンプレート、無トランスパイル) | 次点。ビルド完全不要だが TSX の型検査が効かない。リポ全体の strict TS をクライアントにも通す価値を優先 |
| Svelte / Solid | 不採用。専用コンパイラ前提のため `Bun.build` によるサーブ時トランスパイルに乗らない |
| リポ内ビルド (vite 等) + `dist` コミット / リリース時生成 | 不採用。ソースを `bun run` する配布形態を複雑化し、`dist` を `.gitignore` する方針とも衝突する |

## Consequences

- クライアントコードが型検査・lint の対象に入り、サーバ側と品質ゲートが揃う
- 画面追加が「コンポーネント + action / reducer の追加」という定型作業になる
- 初回アクセス時にトランスパイル遅延 (数百 ms 想定) が発生するが、メモリキャッシュにより 2 回目以降は無視できる
- `preact` 依存が増えるが、bun auto-install により配布形態は変わらない

## Next steps

1. `packages/webui` クライアントを preact + TSX + store/reducer へ等価移行 (機能不変、既存テスト green 維持)
2. workspace 化 roadmap issue の起票 (session viewer / file tree は着手時に DR 追補)
3. dogfood 後、Phase 2 の優先順を kawaz と決定
