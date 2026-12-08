---
title: "end-agents.e2e.ts の WebKit の「行のどこを押しても Timeline へ移動する」テストが、行の位置を取得できずに失敗することがある"
status: resolved
category: bug
created: 2026-12-08
close_reason: implemented
---

# end-agents.e2e.ts の WebKit の「行のどこを押しても Timeline へ移動する」テストが、行の位置を取得できずに失敗することがある

## 現象

`packages/webui/e2e/end-agents.e2e.ts` の `the active agents at the end of the Timeline in webkit > a press anywhere on an agent's row goes to its Timeline` が、次のエラーで失敗することがある。

```text
338 |           if (box === null) throw new Error("the row's box");
error: the row's box
```

動作中の行 (`.agent-tree-row:has(.status-teammate-dot-active)`) の表示を待機した直後の `boundingBox()` が `null` を返している。所要時間は約 150 ms。

同じファイルの次の失敗も、頻度は低いが観測した。

- WebKit の `pressing the line opens and closes the agent list, ...` で、末尾の区切り (`separator` の `最後のターンから`) の件数が 0 になる (409 行)
- WebKit と Chromium の `the words come and go with the agents at work, ...` で、`::after` の `content` が `""` になる (302 行)、または一覧の点の `animationName` が `""` になる (304 行)

## 原因

ページの読み込みの直後に、Timeline のセッションの状態 (`session_status`) の購読が 2 回行われ、2 回目の購読の前に保持している状態が削除される。削除から 2 回目の応答までの間 (約 10〜25 ms)、エージェントツリーの main 以外の行と Timeline の末尾の印 (`.tl-elapsed` とその区切り・active agents の行) が DOM から削除され、応答の後に別の要素として再作成される。テストの `row.waitFor` が 1 回目の状態の行を確認した後、`boundingBox()` の要素の解決と位置の取得の間にこの削除が入ると、取得の対象が DOM から外れた要素になり `null` が返る。

### 2 回の購読が起きる経路

1. `page.goto` でセッションの URL を直接開くと、`SessionView` はまず `session_search` の結果 (検索の hit) でセッションの transcript を特定する。この時点で `peers` の応答は未着のため、`statusSource` (`packages/webui/src/client/components/SessionView.tsx:242`) は `null` であり、この状態で 1 回目の `session_status_subscribe` を送信する (同 311 行からの effect)
2. `ws.ts` の接続の処理 (`packages/webui/src/client/ws.ts:985-986`) が `subscribe` の応答の後に `peers` を要求し、応答で `peers/loaded` を dispatch する。peer の `transcript_path` が判明して `statusSource` が文字列に変わり、effect の依存 (同 349 行) が変化する
3. effect の cleanup が `session-status/cleared` を dispatch し (同 347 行)、store の `sessionStatuses` から当該 sid の状態を削除する (`packages/webui/src/client/store.ts:1625-1630`)。`AgentTreePanel` は状態が無い場合に main の行のみを描画するため、子の行の `ul` ごと削除される (`packages/webui/src/client/components/AgentTreePanel.tsx:78`)。Timeline の末尾の印も削除される
4. 再実行された effect が 2 回目の `session_status_subscribe` を送信し、応答の `session-status/loaded` で行と末尾の印を新しい要素として再作成する

### 観測の記録

計測用のコードを追加した workspace で、ページ側に MutationObserver (レイアウトを問い合わせない、要素ごとに連番を付与する) を設置し、テストのプロセス側で WebSocket の各メッセージとテストの各手順の時刻を記録した。時刻は `page.goto` の開始からの ms。

WebKit で失敗した 1 回の記録 (v0.491.0)。

| 時刻 | 事象 |
|---|---|
| 68 | 1 回目の `session_status_subscribe` を送信する |
| 92 | 1 回目の応答 (動作中 0 件) |
| 97 | テストが本文の表示を確認し、動作中 2 件の状態を送信する |
| 105 | 行 #7・#8 と末尾の active agents の行 #9 を追加する |
| 109 | `row.waitFor` が完了する |
| 115 | `getAttribute("href")` が完了する |
| 117 | `peers` の応答 |
| 132 | 行 #7・#8、末尾の印 `.tl-elapsed` #5・区切り #6・active agents の行 #9 を削除する |
| 133 | 2 回目の `session_status_subscribe` を送信する |
| 139 | `boundingBox()` が `null` を返す |
| 143 | 2 回目の応答 (動作中 2 件)。この後に行を新しい要素として追加する |
| 168 | 再度の `boundingBox()` は位置を返す |

- 2 回の `session_status_subscribe` は、WebKit では記録したすべての実行 (v0.491.0 の 38 件、v0.487.0 の 10 件) で観測した。Chromium では peer が判明した後に初めて購読する場合があり、その場合は 1 回のみ
- 失敗したすべての実行 (ページ側の記録のある 14 件) で、行の削除の時刻が `getAttribute` の完了から `boundingBox()` の完了までの間にあった。ページ側の記録の無い実行 (3 件) でも、2 回目の購読の送信の時刻が同じ区間にあった
- 成功した実行の中にも、削除が同じ区間に入ったものがあり、その場合は `boundingBox()` が再作成された要素の位置を返した (要素の解決が削除の後だったと考えられるが、解決の時刻は記録していない)
- 失敗の直後の状態の読み取りでは、一致する行が 0 件の場合と、再作成された新しい要素 (別の連番) が 2 件ある場合があった。行の祖先の `display` と `hidden` に変化は無く、要素の置き換えのみが起きていた

### 版ごとの再現率

このファイルのみを `env -u CLAUDE_CODE_SESSION_ID -u CLAUDE_CODE_CHILD_SESSION -u CCMSG_SID caffeinate -d bun test --preload ./packages/webui/e2e/screen-check.ts ./packages/webui/e2e/end-agents.e2e.ts` で繰り返し実行した (1 回の実行は 8 件のテスト)。

| 版 | 実行回数 | 失敗した実行 | 失敗の内訳 |
|---|---|---|---|
| v0.484.0 | 15 | 0 | なし |
| v0.485.0 | 15 | 0 | なし |
| v0.487.0 | 15 | 0 | なし |
| v0.488.0 | 15 | 3 | WebKit の行の位置 3 |
| v0.489.0 | 15 | 3 | WebKit の行の位置 3、Chromium の点の `animationName` 1 |
| v0.490.0 | 15 | 3 | WebKit の行の位置 2、WebKit の区切りの件数 1、Chromium の `::after` 1 |
| v0.491.0 | 16 | 5 | WebKit の行の位置 3、WebKit の区切りの件数 1、WebKit の `::after` 1 |

v0.486.0 は、v0.487.0 で失敗しないため実行していない。

### v0.488.0 から発生する理由

v0.488.0 の webui のコードには変更が無い。daemon が、利用者の役割の `hello` に応答する前に現在のログインを読み直すようになった (`packages/daemon/src/server.ts:3483`、DR-0074 §9)。テストのプロセス側で計測した応答の所要時間は次のとおり。

| 項目 | v0.487.0 | v0.491.0 |
|---|---|---|
| `hello` の応答 | 3〜13 ms | 9〜25 ms |
| WebKit の `peers` の応答の受信 (goto からの時刻) | 64〜79 ms | 72〜122 ms (15 件中 10 件が 99 ms 以降) |
| WebKit の 2 回目の購読の送信から、テストの状態の送信を引いた時間 | -33〜+1 ms | -33〜+27 ms (15 件中 9 件が +8 ms 以降) |

`hello` の応答が遅れると、`session_search` の応答が `hello` の応答より先に届き、1 回目の購読が peer の判明の前に送信される。さらに WebKit では `subscribe` または `peers` の応答が 17〜37 ms かかる場合があり (v0.487.0 では 9 ms 以下)、2 回目の購読 (状態の削除) がテストの待機の後にずれ込む。v0.487.0 でも 2 回の購読と状態の削除は起きているが、テストの状態の送信より前に完了していたため失敗しなかった。

### WebKit で多く発生する理由

描画の差ではなく、時刻の差による。計測用のコードを入れない状態の Chromium では、`hello` の応答が `session_search` の応答より先に届いて購読が 1 回のみの場合が多く、2 回の場合も 2 回目の購読の送信がテストの状態の送信の 26〜37 ms 前だった (15 件中、1 回のみが 8 件、2 回が 7 件)。ページ側の計測用のコード (`page.evaluate` の 1 往復) を追加して時刻をずらすと、Chromium でも同じ失敗が 15 回中 6 回発生した。計測用のコードを入れない状態でも、Chromium の 1 つ目のテストで同じ経路と考えられる失敗を 2 回観測した。

## 製品の不具合かテストの不備か

製品の側の不具合が原因であり、テストの待機条件は、この不具合を時刻の重なりで検出している。

- 2 回目の購読の前の状態の削除は、セッションの URL を直接開いた場合 (リロード・新しいタブ) に、ユーザの画面でも起きる。エージェントツリーの行と Timeline の末尾の印が一度削除されて再作成されるため、表示が一瞬消える。末尾の印の要素が削除されるため、Timeline の末尾の高さも変化する (高さの変化は計測していない)。行の開閉の状態 (`AgentRow` の `useState`) も初期化される
- 同じ effect のコメント (`SessionView.tsx` の購読の節) は、購読の解除と再購読が daemon の fold の破棄と transcript の全量の読み直し、UI の「読み込み中…」への戻りによるちらつきを起こすため避けると記載している。`statusSource` の `null` から文字列への変化はこの回避の対象外になっている
- 2 回の購読と状態の削除は v0.487.0 でも観測した。v0.488.0 の `hello` の応答の遅れは、テストの待機と重なる頻度を上げたのみである。`statusSource` を依存に持つ effect は 2026-07 から存在するが、v0.484.0 より前の版の挙動は確認していない

テストの側にも、待機と位置の取得の間に正当な再描画が入りうるという弱さはある。ただし、ここで入る再描画は不要な状態の削除であり、テストの待機条件の変更のみで解消すると製品の不具合が隠れる。

## 否定した候補

- 祖先の `display: none` または `hidden` による非表示: 失敗の直後の祖先の `display`・`hidden`・幅と高さは表示の状態のままで、`hidden` 属性の変化も記録されなかった
- 1 秒ごとの tick による inactive の判定の変化: 行の削除は毎回 `peers` の応答の直後、2 回目の `session_status_subscribe` の送信と同じ時刻に起きており、tick の周期とは関係が無い。動作中の 2 件 (`spawned` と `active`) は時刻を持たず、inactive に変わらない
- `key` の変化による行の再作成: 削除は行ごとではなく、状態の削除による子の行の `ul` ごとの削除だった
- WebKit 固有の描画・位置の取得の挙動: Chromium でも時刻をずらすと同じ失敗が発生した
- v0.489.0 (ブラウザの履歴の積み方 DR-0075)・v0.490.0 (ログインの警告の表示 DR-0074)・v0.491.0 (room の機能の削除 DR-0076) の変更: webui のコードが同じ v0.488.0 で、すでに同じ頻度で発生している

## 修正の方向の候補

- 同じ sid の購読の張り直しでは、保持している状態を削除せず、新しい応答で置き換える。購読の終了 (タブの切り替え・セッションの変更・unmount) の場合のみ削除する。`sessionStatuses` の「無い = 購読していない」の約束との整合を確認する必要がある
- 検索の hit で特定した transcript と、peer が示す `transcript_path` とルートが同じ場合は、`statusSource` の変化として扱わず再購読しない。異なる場合のみ再購読する
- テストの側は、製品の修正の後に、待機と位置の取得の間に再描画が入らないことを前提にしてよいかを改めて確認する。待機条件の変更は製品の修正の代わりにしない

## 修正

修正の方向の候補の 1 つ目 (同じ sid の張り直しでは状態を削除せず、新しい応答で置き換える) を採用した。

- `SessionView.tsx` の購読の effect の cleanup から `session-status/cleared` の dispatch を外し、状態の保持の期間を表す effect (依存は `followsStatus` と `sid` のみ、cleanup で `session-status/cleared` を dispatch する) に移した。`followsStatus` は購読の条件 (表示中・Files / Status / Timeline のタブ・transcript の手掛かりがある・接続中) である。`statusSource` の変化による購読の張り直しでは状態を削除せず、新しい応答の `session-status/loaded` が置き換える。状態を削除するのは、購読の終了 (タブの切り替え・別のセッションへの移動・接続の切断・unmount) の場合のみである
- 張り直した購読を daemon が拒否した場合は、daemon がその接続をその sid の購読から外すため、応答の処理で `session-status/cleared` を dispatch する。`sessionStatuses` の「無い = 購読していない」の約束は維持する
- 購読の effect は従来どおり、cleanup で unsubscribe し、再実行で subscribe する。`ws.ts` の `orderSubscriptions` が同じ sid の unsubscribe と直後の subscribe を subscribe 1 回にまとめるため、daemon の購読は途切れない。状態を保持する期間は store の側の effect が決めるため、購読の方法を変更しても保持は成立する
- 2 つ目の候補 (検索の hit と peer の transcript が同じ場合は再購読しない) は採用しなかった。表示の問題は、購読の張り直しのたびに状態を削除することにあり、再購読を減らしても `transcript_path` やルートが実際に変化した場合の張り直しでは同じ削除が起きる。また、hit はルート (`repo_root`) を持たず、hit の `file` と peer の `transcript_path` の表記の一致の判定に依存する
- DR-0020 の Addendum 2026-11-09 に、同じセッションの購読を張り直す間は保持している状態を表示したまま置き換えることを追記した

追加した DOM テスト (`packages/webui/test/session-view-status-resubscribe.dom.test.ts`)。

- `keeps the agent list's rows, their open state and the end's mark as the same elements`: `peers` の応答の前に購読し、その後 `peers` で `statusSource` が確定する順序で、2 回目の応答を待つ間と応答の後に、エージェントツリーの行の要素の同一性、利用者が閉じた行の開閉の状態、Timeline の末尾の印 (`.tl-elapsed` と active agents の行) の同一性を確認する。修正前のコードでは失敗する (待つ間に `sessionStatuses` の状態が無く、行と末尾の印が DOM に無い。応答の後は別の要素で、閉じた行が開いた状態に戻る)
- `a re-subscribe the daemon refuses drops the state kept from the first`: 張り直した購読が拒否された場合に状態を削除する
- `going to another session shows none of the state the left one had`: 別のセッションへ移動した場合に状態を削除し、移動先と、応答の前に戻った元のセッションに古い状態を表示しない

## 修正後の検証

このファイルのみを、版ごとの再現率と同じコマンドで実行した。

| 条件 | 実行回数 | 失敗した実行 |
|---|---|---|
| 修正後 | 30 | 0 |
| 修正後、daemon に `session_status_subscribe` の受信の記録を追加 (commit しない) | 15 | 0 |

- 記録を追加した 15 回 (120 件のページの読み込み) の `session_status_subscribe` の受信の回数は、接続ごとに 2 回が 92 件、1 回が 28 件だった。2 回目の受信は 1 回目の 16〜91 ms 後 (中央値 55 ms) である。この修正は購読の張り直しの回数を変えず、張り直しの間の状態の削除のみを無くす
- `caffeinate -d just e2e` の全体 (45 ファイル、376 件) を 1 回実行し、失敗は 0 件だった
- 区切りの件数が 0 になる失敗と、`::after`・`animationName` が `""` になる失敗も、修正後の 45 回で発生しなかった。修正前は 15 回中 0〜2 回の頻度であり、同じ経路であることと整合するが、失敗の時点の記録による確認ではない

## 未特定

- WebKit で `subscribe` または `peers` の応答が 17〜37 ms かかる場合がある理由。テストのプロセス側の時刻のみで計測したため、daemon の処理の時間、Playwright の WebSocket の中継の遅れ、ページの処理の遅れを区別できていない。修正後の実行では計測していない
- 区切りの件数が 0 になる失敗と、`::after`・`animationName` が `""` になる失敗が同じ経路によることは、失敗の時点の記録では確認していない。末尾の印と点が同じ時刻に削除されることは観測しており、削除された要素の `getComputedStyle` が空の値を返すことと整合する
- 2 回目の `session_status_subscribe` の daemon の費用。daemon は購読のたびに transcript を解決し直し、live の fold が同じ transcript とルートを示す場合は fold を再利用して snapshot のみを作るが、live の fold が無いセッションでは transcript を 1 回走査する (`getSessionStatus`)。peer が判明した後の再購読が不要な場合に送信しないかは、この修正の範囲外として扱った
- 実際のユーザの環境で、修正前の状態の削除と再作成が目に見える長さで起きていたか (実物の daemon とセッションでは計測していない)。修正後の実物の環境での表示も確認していない

## 次に確認すること

- daemon の側の時刻 (受信と応答の送信) を記録し、WebKit の `subscribe` と `peers` の応答の遅れがどこで生じるかを特定する
- 区切りの件数と `::after` の失敗の時点で、同じ計測 (MutationObserver と WebSocket の記録) を行い、2 回目の購読と重なることを確認する

原因を製品の側で修正するまで、テストの期待値・待機時間は変更しない。
