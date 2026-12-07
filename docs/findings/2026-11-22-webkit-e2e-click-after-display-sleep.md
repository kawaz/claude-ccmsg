# macOS の放置ディスプレイスリープ後に headless WebKit のマウス座標がずれ E2E click が全滅する現象 (実測)

- Date: 2026-11-22
- 対象: Playwright 1.65.1 (`webkit-2388`、WebKit 27.2)、Chromium 159.0.8154.6、bun 1.4.4、macOS 26.5.2 (Apple silicon)、内蔵ディスプレイ (scale 2) + 外付けディスプレイ (scale 1) の 2 画面環境
- 動機: `just e2e` が 73 pass / 19 fail となり、失敗はすべて WebKit で、Playwright の click が `<html lang="ja">…</html> intercepts pointer events` により 30 秒タイムアウトした。同日早朝には 92 pass / 0 fail であり、以前通過していたコミット上でも同様に失敗した
- 方法:
  - リポジトリコードを使わない最小ページ (`page.setContent` で button を 2 個配置) に対し、WebKit と Chromium で `locator.click` を実行した
  - 同じく最小ページで `document` に capture リスナ (`mousemove` / `mousedown` / `click`) を登録し、`page.mouse.move(150,125)` → `down` → `up` → `move(10,10)` を実行して、ページに到達した `clientX` / `clientY` / `target` を記録した
  - `pmset -g log` および `log show` (`WindowServer` / `loginwindow`) でディスプレイ電源と画面ロックの時刻を確認した
  - `caffeinate -u -t 3` でディスプレイを点灯し、`pmset displaysleepnow` で消灯、別 WebKit を並行起動した状態などで再計測した

## 判明した事実

### 失敗時の挙動

- 最小ページでも WebKit の click は失敗した (button 位置によらず左上・右下 `position: fixed` とも失敗)。Chromium は通過したためリポジトリコードは無関係
- `locator.boundingBox()` は正常値 (`{x:100,y:100,width:100,height:50}`) を返し、`document.elementFromPoint` もその中心座標で `BUTTON` を返した
- ページに届いたマウスイベントの座標が大幅にずれていた: `mouse.move(150,125)` → `down` / `up` に対し、`mousedown` / `click` が **(-1059, 1243)、target = `HTML`** として届き、`mousemove` は 1 件も届かなかった。Playwright の hit target 検査がこのずれた座標先の `<html>` を検出し、「`<html>` が pointer events を横取りしている」と報告していた

### 発生時刻の特定

- 22:44:06 に放置によるディスプレイスリープと画面ロックが同時発生していた (`loginwindow` の `kLWLockFromDisplayDim`、`WindowServer` で内蔵・外付け双方とも `target_state=off`)。92 pass の実行はこれ以前、失敗実行はすべてこれ以降だった
- 22:44〜23:58 の `WindowServer` ログにディスプレイ構成変更の記録はなかった。失敗中も `NSScreen.screens` は 2 画面 (内蔵が主、外付けが上) を返していた

### 状態変化ごとの観測

| 状態 | ページ到達座標 | WebKit click |
|---|---|---|
| 22:44 の放置スリープ・ロック状態のまま | (-1059, 1243)、`HTML`、`mousemove` なし | 失敗 |
| `caffeinate -u -t 3` で点灯直後 (ロック維持) | (150, 125)、`BUTTON` | 成功 |
| 続けて `pmset displaysleepnow` で消灯 (ロック維持) | (150, 125)、`BUTTON` | 成功 |
| 消灯状態で別 WebKit を並行起動 | (150, 125)、`BUTTON` | 成功 |
| 点灯後の `just e2e` 全体実行 | — | 96 pass / 0 fail (52 秒) |

- **一度ディスプレイを点灯させると異常状態から回復する**。回復後はディスプレイ消灯、画面ロック、別 WebKit 並行起動だけでは再発しなかった
- `pmset displaysleepnow` による手動消灯では異常状態を再現できなかった

### 未特定事項

- 座標ずれの直接原因が、放置スリープ (`displaysleepnow` と経路が異なる) によるものか、長時間スリープによるものかは未特定。headless WebKit のウィンドウは画面外 (`screenX` / `screenY` が -10000) に配置されるため、スリープ中に古い画面情報でウィンドウ座標とスクリーン座標の変換が行われたという仮説は未検証
- `caffeinate -u -t 3` で必ず回復するかは 1 事例の観測のみ

## 実用的な示唆

- WebKit の E2E が `<html> intercepts pointer events` で一斉失敗し Chromium が通る場合は、コード調査の前にこの現象を疑う。最小ページで `mouse.down` の到達座標を見れば数秒で切り分けられる
- 回復手順: `caffeinate -u -t 3` でディスプレイを一度点灯させてから再実行する (画面点灯のみでロックは解除されない)
