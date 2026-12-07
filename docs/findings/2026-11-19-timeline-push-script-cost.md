# TL の live tail における push 1 回あたりのスクリプト処理コストの内訳と削減

- Date: 2026-11-19
- 対象: ccmsg v0.290.0 の webui。Playwright の Chromium (`chrome-headless-shell`、build 1255) と WebKit (build 2391)、いずれも headless、ウィンドウサイズ 1280×900
- 動機: issue `2026-11-05-timeline-push-cost-after-older` の残課題。findings `2026-11-15-timeline-base-cost` で CSS 側の 2 原因を修正した後も、過去分を読み切った TL では push 1 回あたり 200〜300ms のスクリプト処理 (WebSocket の `onmessage` 内) が残っていた。内訳を計測し、読み込み量に比例して増加する処理を特定・削減する

## 判明した事実

- push 1 回のスクリプト処理の大半は、既存の全吹き出しに対する Markdown の再 parse と再描画だった。Chromium のプロファイルでは push 1 回あたり Preact の描画が約 363ms あり、うち `MarkdownView` (`parseMarkdownDocument` と AST 描画) が約 275ms を占めた。コンポーネント別の計測でも、Chromium で `Timeline` 333ms のうち `MarkdownView` が 273ms (約 830 個)、WebKit で 413ms のうち 337ms だった。issue の問い「push のたびに既存行でも `MarkdownView` の parse がやり直されているか」への答えは「全件やり直している」
- 全件再 parse が起きていた原因は 2 段階あった
  - 全吹き出しが再描画される原因: push で `Timeline` が再描画される際、吹き出し (`UserPromptBubble` / `AssistantBubble`) が `memo` されておらず、変更のない行もすべて再描画されていた
  - 再描画で parse までやり直される原因: `MarkdownView` は parse と描画を `useMemo` でキャッシュしているが、依存する `filePathLinker` / `pathLinker` を `LinkedMarkdownView` が描画のたびに新規生成していた (`makeFilePathLinker` / `makeMarkdownPathLinker` を直接呼び出していた)。結果として毎回 memo が外れ、再描画のたびに再 parse が走っていた
- push の後にも、同じ「全吹き出しの再 parse」を引き起こす経路が 2 つあった
  - `peers` の push: セッションの活動 (`transcript_push` を含む) があると、daemon は 5 秒のウィンドウ後に peers 一覧を push する (DR-0053 §5)。`Timeline` の `sessionFilePathCtx` が peer 行のオブジェクト参照で memo されていたため、値が同一でも新しい ctx が生成され、全 linker が変化して全件再 parse された。結果として push の約 5 秒後に、Chromium で約 250ms、WebKit で約 340ms の長いフレームが毎回発生していた
  - パス存在確認の応答: 新しい吹き出しにパスらしい inline code があると `fs_stat_batch` で存在確認を行う。応答が届くとキャッシュが全購読者へ通知し、全吹き出しの linker が変化して全件再 parse が走った。パスを含む push の settle は Chromium で 407 → 619ms、WebKit で 537 → 804ms に延びていた
- 修正後、push 1 回のスクリプト処理は Chromium で約 25ms、WebKit で Preact の commit まで約 32ms に短縮した。約 5 秒後の長いフレームは解消し、パスを含む push も含まない push と同等の値になった (下表「前後の比較」)
- 修正後に残る、読み込み量に比例する処理
  - 画面内検索のハイライト effect (`useInViewSearch.ts` の `highlightRenderedText` を全検索単位に対して実行): 1 回あたり約 19ms (両エンジン)。既定の検索語 (`DEFAULT_TIMELINE_SEARCH`、`👺` の正規表現) により検索が常時有効なため、push のたびに全単位で DOM テキストを集め直す。描画とは別タスクで実行される
  - `useTranscriptModel` のウィンドウ全体パス (`crossLineIncrementally`、`resolveToolResults` 等): Chromium で 1 回約 8ms。`incremental-cross-line.ts` が「ウィンドウ全体で計算し、identity を引き継ぐ」設計としている処理
  - WebKit では commit から次タスクまでに約 65〜70ms (sync 約 100ms の内数) かかる。スクリプトではなく、2 ノード追加後の layout / 描画とみられる (WebKit には LoAF が無く、分離計測は未実施)

## 修正内容

- `LinkedMarkdownView` / `LinkedPlainText`: linker を `useMemo` で保持し、ctx をオブジェクト参照ではなく個別の値 (`sid`、`cwd`、`repoRoot` 等) で memo した。呼び出し側が同値の ctx を毎回作り直しても (ccmsg 吹き出しの `filePathCtxForSender` 等) 再 parse されない
- パス存在確認キャッシュ (`filepath-existence-cache.ts`): 通知に対象情報 (「どの `sid` のどのパスに応答したか」、キャッシュ消去時は「その `sid` 全体」) を載せた。吹き出しは自身の本文が参照するパスの応答時だけ再描画する (`useFilePathProbe`)。tool カードの単一パス確認も同構造にした (`useFilePathStatus`)
- `Timeline` の `sessionFilePathCtx` を peer 行の参照ではなく値 (`cwd`、`repo_root`、`repo`) で memo した。`peers` の push で context の値が変わらなければ吹き出しは再描画されない
- `UserPromptBubble` / `AssistantBubble` を `memo` 化した (`MemoUserPromptBubble` / `MemoAssistantBubble`)。変更のない行は `incremental-cross-line.ts` が同一の `line` 参照を返し、他 props も `Timeline` 側で memo 済みのため、push 時に再描画されない (fold の `MemoFoldGroup` と同じ前提)
- テスト (`timeline-push-reuse.dom.test.ts`、`filepath-linker.dom.test.ts`、`filepath-existence-cache.test.ts`) で、push 時に描画されるのは新規吹き出しのみであること、同値の `peers` push や他本文のパス応答で吹き出しが再生成されないこと、通知に応答パスが含まれることを固定した。いずれも修正前のコードでは失敗する

## 実用的な示唆 / ベストプラクティス

- `useMemo` の依存に関数やオブジェクトを渡す場合は、渡す側で値ベースに memo する。呼び出し側が毎回生成するオブジェクト (ctx 等) を受けるコンポーネントは、使用するフィールドに分解して memo する。描画のたびに変わる依存を持つ memo は機能しない
- 全体ブロードキャスト通知 (tick 等) を多数のコンポーネントが memo キーに使うと、通知 1 回で全コンポーネントが再生成される。通知に変更対象を含め、各コンポーネントは自身に関係する変更時のみ再描画する
- `peers` のように活動のたびに再送される一覧から派生する値は、使用するフィールド値で memo する
- push コストの計測では、受信タスク単体だけでなく、数秒後に届く二次 push (`peers`) や、push を契機とする問い合わせ応答 (`fs_stat_batch`) の後も確認する。今回の 3 経路のうち 2 つは push タスク外で発生していた
- 「memo は計測で効果が確認できた箇所に絞る」判断の実例として、吹き出しの memo 化は linker 修正後の Chromium 描画 56ms のうち約 35ms を占めていた再描画を削減した

## 方法

- 隔離 daemon (作業コピーの `packages/daemon/src/index.ts --foreground`、`HOME` / `TMPDIR` / `CCMSG_STATE_DIR` / `CCMSG_CONFIG_DIR` / `CCMSG_DATA_DIR` を一時ディレクトリに、`CCMSG_CLAUDE_CONFIG_DIRS` に試験用 config home のみを指定) を使用。試験用 config home に `sleep` プロセスの pid による `sessions/<pid>.json` と自作 transcript を配置した
- transcript は findings `2026-11-15-timeline-base-cost` の状態 B と同等の構成を目標に生成した (当時の生成器は残っていないため再作成): 250 turn、tool 呼び出し 2,961 回 (結果本文 2〜4.4KB)、ユーザ発話と assistant 本文の吹き出し 940 個 (本文の半数に箇条書き、3 割にコードブロック、inline code のパスを含む)、15.2MB。過去分を先頭まで読み切ると (読み込み 3 回) DOM 要素は 48,969 個 (Chromium) / 48,029 個 (WebKit)、fold 690 個となり、状態 B の 47,514 個に近い規模になった
- push 送信側は、試験用 sid で hello して run を名乗る小スクリプトを用意。実行のたびに transcript へ 2 行追記して `transcript_push` を送る。`pair` はユーザ発話と assistant 本文 (吹き出し 2 個)、`pairpath` は assistant 本文に存在しないパスの inline code (`packages/webui/src/p<n>.ts`) を含めたパターン
- 計測は `playwright-core` で TL を開き、過去分を先頭まで読み込んで `⤓` で末尾へ寄せた後、7 秒間隔で push を 5 回実行した。条件ごとに transcript を初期状態へ戻し、daemon と送信側を再起動した
  - `t0`: ページが WebSocket の `ev:"transcript"` を受信した時刻 (アプリより先に登録した `message` リスナで記録)
  - `sync`: `t0` から、`t0` で投げた `MessageChannel` のメッセージが届くまでの時間 (`onmessage` タスクとその microtask。Preact の描画が含まれる)
  - `settle`: `t0` から、フレーム間隔が 25ms 未満の状態が 6 回連続した最初のフレームまでの時間。無負荷でも約 100ms かかる
  - `maxGap`: push 間の最大フレーム間隔。「5 秒後の長いフレーム」は push 後 7 秒間に発生した 50ms 超のフレーム間隔
  - Chromium では LoAF により `onmessage` のスクリプト時間も取得した
- 内訳の計測: Chromium は CDP Profiler (サンプリング間隔 100µs、push 10 回) で関数ごとの自己時間と合計時間を集計した。コンポーネント別時間は Preact の `options` で diff 開始〜`diffed` 間をコンポーネント名ごとに合算した (両エンジン)。Markdown の parse 回数は `MarkdownView` の parse 呼び出し時に時刻を記録した。いずれも計測時のみ webui コードへ組み込み、minify なしでビルドした。前後の比較表はこれらを外した通常の minify 済み bundle で計測した
- 修正前は `main` (v0.290.0)、修正後は変更コミットで、同一の fixture と手順により連続計測した。計測前に `just` と `bun test` のプロセスが存在しないことを確認した

## 検証の詳細

### 前後の比較 (状態 B 相当、push 5 回の中央値 (最小-最大)、ms)

| ブラウザ | push | sync 前 → 後 | settle 前 → 後 | 最大フレーム間隔 前 → 後 | 約 5 秒後の長いフレーム 前 → 後 |
|---|---|---|---|---|---|
| Chromium | pair | 284 (277-285) → 25 (20-43) | 407 (399-415) → 174 (160-197) | 267 → 33 | 250 (233-267) → なし |
| Chromium | pairpath | 279 (274-295) → 28 (27-35) | 619 (613-645) → 171 (170-189) | 267 → 33 | 250 (233-267) → なし (5 回中 1 回 50) |
| WebKit | pair | 401 (393-427) → 107 (97-113) | 537 (517-552) → 232 (222-250) | 358 → 87 | 337 (334-360) → なし |
| WebKit | pairpath | 403 (397-418) → 103 (97-112) | 804 (802-848) → 230 (216-247) | 359 → 86 | 334 (323-340) → なし |

- Chromium の LoAF における `onmessage` スクリプト時間は、修正前の `pair` で 266ms、`pairpath` で 483ms (push タスク約 260ms と `fs_stat_batch` 応答タスク約 220ms の計 2 件)。修正後はいずれも 50ms 未満となり LoAF に現れない
- push 後はいずれの条件でも末尾追従を維持した (末尾からの距離 0)
- 修正前の値は findings `2026-11-15-timeline-base-cost` の v0.268.0 の値 (Chromium push 約 235ms) より大きい。fixture の再生成および計測定義 (`sync` / `settle`) の違いがあるため、過去 findings の表とは直接比較しない

### 内訳 (修正前、計測用 bundle)

Chromium プロファイル (push 10 回、1 回あたり換算):

| 箇所 | ms |
|---|---|
| Preact 描画 (rerender キュー処理の合計) | 363 |
| うち `MarkdownView` (parse と AST 描画) | 275 |
| うち `parseMarkdownDocument` | 240 |
| `Timeline` 関数本体 | 14 |
| 画面内検索のハイライト effect (`highlightRenderedText`) | 22 |
| `(program)` (native) | 47 |

コンポーネント別合計時間 (push 5 回の 1 回あたり、括弧内は描画回数):

| コンポーネント | Chromium | WebKit |
|---|---|---|
| `Timeline` | 333 | 413 |
| `AssistantBubble` | 302 (832) | 369 (838) |
| `MarkdownView` | 273 (832) | 337 (838) |
| `BubbleFooter` | 18 (1,136) | 21 (1,148) |
| `UserPromptBubble` | 9 (304) | 9 (310) |

Markdown の parse 回数 (Chromium、push 間隔 7 秒。約 700 は assistant 本文の吹き出し数で、ユーザ発話の吹き出しは Markdown parse 対象外):

| 段階 | push タスク | 約 5 秒後 (`peers` push) | パス応答後 |
|---|---|---|---|
| 修正前 | 約 830 (全件、`MarkdownView` の描画回数) | 全件 (未計測) | 全件 (未計測) |
| linker の memo のみ | 1 | 約 700 (全件) | 約 700 (全件) |
| すべて修正後 | 1 | 0 | 1 (該当吹き出しのみ) |

修正前は parse 回数ではなく `MarkdownView` の描画回数を数えた (linker が毎回新規生成されるため、再描画された吹き出しは必ず再 parse される)。「約 5 秒後」と「パス応答後」の回数は未計測だが、いずれの場合も全吹き出しが再描画されており (`peers` push は context 参照を更新し、キャッシュ通知は全購読者に届く)、Chromium で観測された約 250ms の長いフレームや LoAF 応答タスクの約 220ms と規模が整合する。

### 内訳 (修正途中と修正後、計測用 bundle)

| 段階 | ブラウザ | sync | `Timeline` 描画 | 主な内訳 |
|---|---|---|---|---|
| linker の memo のみ | Chromium | 約 70 | 56 | 吹き出し再描画 (`ItemRawToggle` 以下) 35、`MarkdownView` 3 (692 回、memo により parse なし) |
| 吹き出しも memo 化 | Chromium | 約 20 | 20〜22 | `useTranscriptModel` 8、`ItemRawToggle` 5 (memo 比較のみ) |
| 吹き出しも memo 化 | WebKit | 約 99 | 28 | commit まで約 32、そこから次タスクまで約 67 |

修正後の Chromium プロファイル (push 10 回の 1 回あたり): `Timeline` 描画 約 13ms (`useTranscriptModel` 7.9ms: `crossLineIncrementally` 5.1、`resolveToolResults` 2.2、`itemRawSourceOffsets` 1.3、`groupTimelineLines` 1.1)、画面内検索のハイライト effect 約 21ms (別タスク)。

## 未確認事項

- 実機 Safari および有画面 Chrome での値 (headless の 2 エンジンのみで計測)
- 自作 fixture の吹き出し・fold・コード・パスの比率が実セッションと一致するか
- `session_status` の push (TL 下部の要約で `AgentTimelineHrefsContext` / `AgentEngineLabelsContext` が変化するケース) 時の再描画コスト (fixture セッションには hooks module が無く、`session_status` が発生しない)
- ccmsg 吹き出し (`CcmsgBubble`) は memo していない。push ごとに再描画されるが、ctx を値で memo したため Markdown の再 parse は起きない。fixture に ccmsg 吹き出しが含まれないため時間は未計測
- WebKit の commit から次タスクまでの約 67ms の内訳が layout かペイントか
