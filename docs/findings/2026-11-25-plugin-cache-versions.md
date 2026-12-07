# プラグインキャッシュに蓄積する ccmsg 旧版: 削除責務・実占有容量・対策案 (2026-11-25)

- Date: 2026-11-25 (18:30〜19:10 JST)
- 対象: ccmsg v0.422.0 (`main`)、Claude Code 2.1.332、macOS (Darwin 25.5.0、APFS)、bun 1.4.4
- 動機: issue [2026-11-12-plugin-cache-old-versions-accumulate](../issue/archive/2026-11-12-plugin-cache-old-versions-accumulate.md) の受け入れ条件 (蓄積原因が ccmsg 側か Claude Code 側かの切り分け、および ccmsg 側での削減策採否)。調査と提案までで実装・削除は未実施
- 方法:
  - Claude Code 公式ドキュメント (plugin loading reference / manifest reference) を調査
  - Claude Code 2.1.332 バイナリ内の文字列からキャッシュ掃除と依存インストール処理を調査 (minify JS のため定数・メッセージ文言で記述)
  - kawaz の通常 config dir 配下の `plugins/cache/ccmsg-v1/ccmsg-v1/` 全版を読み取り専用で調査 (マーカーファイル、作成時刻、`.in_use` 内 PID と稼働プロセスの照合、全ファイルの物理配置)
  - 別 config dir 2 箇所については版数・`.orphaned_at` 数・最古値のみ確認
  - 実占有容量は各ファイル先頭 extent の物理オフセットを `fcntl(F_LOG2PHYS_EXT)` で取得し、別版・bun グローバルキャッシュ・marketplace clone との共有有無から算出

## 結論

- **旧版の削除は Claude Code の責務であり、仕様どおり正常動作している**。不要になった版には `.orphaned_at` が書き込まれ、その mtime から 14 日経過かつ稼働中 `claude` プロセスが未使用であれば、`claude` 起動時の掃除で自動削除される。現存する全版が `.orphaned_at` から 14 日未満だった (最古 13.9 日)
- **蓄積して見える原因は、14 日の猶予期間に対する ccmsg のリリース頻度にある**。直近 5 日間で 1 日約 25 版をリリースしており、このペースでは 1 config dir に 14 日分 (約 350 版) が常駐する
- **`du` が示す 45 GiB は実占有量ではない**。`node_modules` (1 版 145〜365 MiB) はすべて bun グローバルキャッシュの APFS clone であり、版を削除しても空き容量は増えない。版ごとの実占有量は `node_modules` 以外の 12.4〜18.5 MiB (中央値 17.1 MiB) で、141 版合計でも約 2.3 GiB である。2026-11-20 に 332 版を手動削除して `du` が 17.7 GB 減った一方、実際の空き増加が約 5 GB だった事実も 1 版約 15 MiB の計算と整合する
- ccmsg 自身がキャッシュ旧版を削除する案は採用しない (キャッシュは Claude Code 管理領域であり ccmsg の責務外)

## Claude Code による旧版管理仕様

### 一次資料 (公式ドキュメント)

plugin loading reference の「Cleanup of previous versions」:

> When you update or uninstall a plugin, Claude Code writes an `.orphaned_at` marker into the previous version directory. It removes that directory in a background cleanup 14 days later, so a session that already loaded the old version keeps running.
>
> The sweep runs only while `installed_plugins.json` records at least one install. After you uninstall your last plugin, orphaned directories stay until you install another.

同ページの「Node.js package dependencies」では、プラグインルートに `package.json` と対応 lockfile (`bun.lock` 等) がある場合、版キャッシュ作成時に依存を自動インストールする (`You can't turn the automatic install off.`) と記載され、workspace / linked 依存を持つプラグインは対象外とされている。また manifest reference では版を跨いで永続化するデータ (依存の `node_modules` 等) の配置先として `${CLAUDE_PLUGIN_DATA}` が挙げられている。

### バイナリ解析から確認した動作 (2.1.332)

- 掃除は `claude` 起動ごとのプラグイン読み込み後に毎回実行される (日次などの間引きなし)
- `installed_plugins.json` に載っていない版ディレクトリに `.orphaned_at` がなければ作成する (中身は書き込み時刻の epoch ms)。記載されている版からは `.orphaned_at` を削除する
- `.orphaned_at` の mtime (ファイル内容ではなく) から 14 日 (`1209600000` ms) を超過した版について `.in_use/` を確認し、生存中マーカーがあれば `Skipping orphan cleanup, in use by live session` として残し、なければ版ディレクトリを削除する
- `.in_use/<pid>` はその版を読み込んだ `claude` プロセスが作成 (`{"pid":…,"procStart":"…"}`) し終了時に削除する。生死判定は PID と起動時刻の双方で行い、死亡プロセスの残骸は上記チェック時および 24 時間間隔の `.last_inuse_sweep` で掃除される

### 実環境マーカーの観測結果 (kawaz 通常 config dir)

| 項目 | 値 |
|---|---|
| 版ディレクトリ数 | 141 (0.240.0〜0.422.0) |
| `.orphaned_at` あり | 140 (なしは現行 0.422.0 のみ) |
| `.orphaned_at` 内容と mtime | 全 140 版で一致 (差 2 秒以内) |
| 最古の `.orphaned_at` | 0.240.0 の 2026-11-11 19:12。生存マーカーなしの最古は 0.244.0 の 2026-11-11 21:06 (13.9 日前) |
| 生存中 `claude` マーカーのある版 | 20 版 (マーカー 25 個)。すべて `comm` が `claude`、`procStart` は `ps` 起動時刻と UTC/JST 9 時間差を除き一致 |
| 死亡プロセスマーカー | 0.240.0 の 2 個のみ |
| `plugins/.last_inuse_sweep` | 2026-11-25 13:30 JST |

作成日分布は 11-11: 3、11-12: 3、11-15〜11-19: 10、11-20: 5、11-21: 7、11-22: 20、11-23: 31、11-24: 41、11-25 (18:21 まで): 21。11-20 の手動削除時に導入済みだった 0.298.0 以降が 123 版、0.298.0 以前の 18 版は当時使用中・導入中だった残存版である。

別 config dir 2 箇所は版数 132 / 124、`.orphaned_at` 131 / 123、最古 `.orphaned_at` が 2026-11-11 19:11 と 2026-11-20 18:49 で、いずれも 14 日未満だった。

稼働中プロセス引数に現れる版数は通常 config dir で 15 版 (sidecar 18 本 + daemon 1 本)、別 config dir で 11 版。各 sidecar は同一セッションの `claude` と同一秒に起動していた。

## 実占有容量の計測

### 観測結果

- 3 版と bun グローバルキャッシュの同一ファイル (`@typescript/typescript-darwin-arm64` の `lib/tsc` 23 MB、`mermaid` の `dist/mermaid.js.map` 19 MB) は、inode が別でリンク数 1 かつ先頭 extent 物理位置が同一だった。ハードリンクではなく APFS clone で実体を共有している
- 141 版・全 2,359,911 ファイルの先頭 extent 物理位置を集計した結果:

| 指標 | 値 |
|---|---|
| ファイル単位割り当て合計 (`du` 相当) | 45.42 GiB |
| 物理位置の重複を除いた合計 | 2.62 GiB |
| うち bun グローバルキャッシュ・marketplace clone にない独自占有分 | 2.26 GiB |
| `node_modules` 内の独自占有分 | 0 (全版) |
| `node_modules` 外の独自占有分 | 1 版 12.4〜18.5 MiB (中央値 17.1 MiB)、141 版合計 2.26 GiB |
| `node_modules` 外の他版との実体共有分 | 0 (同一内容ファイルも別複製) |

- 1 版削除で解放されるのは `node_modules` 外の約 18.5 MiB と約 19,000 ファイル分のメタデータのみ (`node_modules` は bun グローバルキャッシュが実体を保持し続けるため解放されない)
- 最新 0.422.0 の `node_modules` 外 18.5 MiB の内訳は、`packages/webui/test` 3.6、`packages/webui/src` 3.5、`packages/daemon/test` 2.2、`docs/findings` 1.8、`docs/decisions` 1.7、`packages/daemon/src` 1.5、`docs/issue` 1.1 MiB 等。test・e2e・docs が約 12 MiB を占め、実行に必要なファイルは約 6.5 MiB
- 各版の `node_modules` には `devDependencies` (`playwright`・`typescript`・`oxlint`・`happy-dom` 等) も含まれている

### 定常状態の見積もり

- 直近 5 日 (11-21〜11-25) で 120 版 (= 約 25 版/日)。このペースが続く場合、1 config dir あたり 14 日分の約 350 版が定常残存し、実占有量は約 350 × 18 MiB ≈ 6 GiB (`du` 表示は約 130 GiB) となる。これが config dir 数分だけ掛かる (別 config dir 間の実体共有有無は未確認)
- リリース頻度は kawaz の運用判断であり対策案の対象外とする

## 未確認事項

- 各版の `node_modules` を設置したのが Claude Code 側か launcher (`bin/ccmsg`) 側か (別 issue・findings `2026-11-25-plugin-dependency-install.md` で後続検証を実施)。全 141 版で `packages/*/node_modules` がルート `node_modules` と同一秒に生成されておりインプレース `bun install` に見える一方、成功マーカー `.ccmsg-deps-installed` は 0.417.0 以降にしかないため過去版だけでは切り分けできなかった
- 別 config dir 間の同一版ファイル実体共有有無 (他 config dir の内容非参照ルールのため未確認)
- APFS clone 判定を先頭 extent のみで行っているため、ファイル途中から分岐した実体がある場合の計上漏れ
- 1 版あたり約 19,000 ファイル分のメタデータ消費量
- 14 日超過後の実削除挙動 (0.244.0 が 2026-11-25 21:06 に 14 日到達予定、次回の `claude` 起動で削除される見込み)

## 対策案の比較

ccmsg によるキャッシュ削除は責務外のため除外する。

### 推奨: 案 A (ccmsg 側では何もしない)

旧版削除は Claude Code が仕様どおり行っており、上限は「14 日 × リリース頻度」で収束する。ccmsg 側で削減できる実体は 1 版あたり十数 MiB に留まり、削減には配布形態の変更が必要となる。現在の起動ディスク使用率は 58% (issue 起票時は 98%) であり、6 GiB 程度の常駐を理由に配布構造を変更する妥当性は低い。本 issue は「Claude Code の 14 日猶予と高頻度リリースの組み合わせによる挙動であり ccmsg の不具合ではない」としてクローズを推奨する。

### 案別評価

| 観点 | 案 A: 何もしない | 案 B: 実行必要ファイルのみ配布 | 案 C: 依存なしの事前 bundle 配布 |
|---|---|---|---|
| 1 版の実占有量 | 約 18.5 MiB | 約 6.5 MiB (test・e2e・docs 除外) | 案 B と同等 (`node_modules` はもともと実体 0) |
| 350 版での実占有量 | 約 6 GiB | 約 2.2 GiB | 約 2.2 GiB |
| `du` の見かけ | 約 130 GiB | 約 128 GiB (`node_modules` 残存) | 大幅減 |
| 前提条件 | なし | marketplace の `source` で test/docs 除外ツリーを指せること (現在は `"./"` でルート全体配布)。配布用ブランチ/サブディレクトリ生成のリリース手順が必要 (Claude Code 側のコピー挙動は未確認) | webui クライアントの事前ビルド化 (現在は daemon 起動時 `Bun.build`)、CLI・daemon・hooks の単一 bundle 化、ルートから `package.json` / `bun.lock` 撤去 |
| リスク・副作用 | なし | skill / hook の `docs/` 参照切れ、リリース工程増による配布ツリーとリポジトリの乖離 | DR-0032 の launcher 依存導入機構と DR-0005 の webui ビルド機構の全面変更、版間差分調査の難化 |

- 案 C は実占有量で案 B と差がないにもかかわらず変更範囲が過大である。削減できるのは `du` の見かけとファイル数のみで APFS 上の空き容量は増えないため、容量理由で選ぶ案ではない
- 案 B + 案 C の併用案は実占有削減効果が案 B 単体と変わらないため除外
- `node_modules` の `${CLAUDE_PLUGIN_DATA}` 等への外部化案も APFS 上の空き増加がなく、ルートに `package.json` と `bun.lock` が残る限り Claude Code 側が版ディレクトリへ自動導入するリスクもあるため除外

## 検証の詳細

### 物理位置取得手法

読み取り専用 fd に対して `fcntl(fd, F_LOG2PHYS_EXT /* 65 */, struct log2phys { l2p_flags=0, l2p_contigbytes=<ファイルサイズ>, l2p_devoffset=0 })` を呼び出し、返却された `l2p_devoffset` (先頭 extent のデバイス上位置) を物理位置とした。0 バイトファイル (2,262 個) は除外。照合先は bun グローバルキャッシュ (7.7 GiB) および `plugins/marketplaces/ccmsg-v1`。

### 使用コマンド (抜粋)

- 版数: `ls <config dir>/plugins/cache/ccmsg-v1/ccmsg-v1 | wc -l`
- `.in_use` 照合: 各版の `.in_use/<pid>` に対し `ps -p <pid>` で生存確認し、生存時は `ps -o lstart=,comm=` と `procStart` を比較
- 稼働プロセス使用版: `ps -axo args=` から `plugins/cache/ccmsg-v1/ccmsg-v1/<版>` パターンのみ抽出 (環境変数は非参照)
