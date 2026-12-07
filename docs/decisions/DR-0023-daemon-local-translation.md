# DR-0023: daemon 経由のローカル翻訳 (Safari 等 Translator API 非対応ブラウザ対応)

Status: Accepted (Phase 0 PoC 全項目成立 2026-07-17 — findings/2026-07-17-macos-translation-poc.md)
Date: 2026-07-17
Sponsor: kawaz

## 1. 背景

thinking の英日翻訳は現在 Chrome built-in Translator API (ブラウザローカル、無料) のみで、Safari 等の非対応ブラウザでは翻訳タブ自体を出していない。kawaz 要件は以下のとおり。

- Safari でも翻訳したい
- リアルマネーコストをかけない (= クラウド AI 翻訳は使わない)
- daemon が動作するホスト OS のローカル翻訳機能を daemon 経由で利用できないか

## 2. 調査結果 (実機 macOS 26.5)

- **Translation.framework が存在する** (`/System/Library/Frameworks/Translation.framework`、translationd 同梱)。macOS 15+ の Swift API `TranslationSession` でプログラムから利用できる
- **標準 CLI は無い** (`translate` 等は未収録)。Shortcuts の翻訳アクション経由 (`shortcuts run`) という迂回策はあるが、事前にユーザが Shortcut を作成する必要があり配布に不向き
- **制約**: `TranslationSession` は **UI コンテキスト前提の API** (SwiftUI の `.translationTask` modifier 経由が正規)。headless CLI から非公開実装依存を避けつつ NSApplication レスで動作するかを PoC で確認する必要がある (framework 直リンクの CLI で動作する報告はあるが要実機検証)
- **言語モデル**: 初回に OS がダウンロードする (設定 > 言語と地域 > 翻訳言語)。en→ja はダウンロード済みなら完全オフラインで動作する

## 3. 設計案

### 3.1 構成 (kawaz 案の具体化)

```mermaid
flowchart LR
  UI["webui (BubbleFooter タブ列)"] -->|"ja(plamo)"| Plamo["PLaMo 翻訳サーバ"]
  UI -->|"ja(browser)"| Chrome["Chrome Translator API"]
  UI -->|"ja(host): ws.translate (1 op = 1 段落)"| Daemon["daemon (translate op + watchdog)"]
  Daemon -->|"stdin/stdout JSONL"| Helper["translate-helper (Swift 常駐子プロセス)"]
  Helper -->|"TranslationSession"| FW["macOS Translation.framework"]
```

- **translate-helper CLI (Swift、リポにバンドル)**: stdin でテキスト (JSONL バッチ) を受け、stdout に翻訳結果を返す。`Translation.framework` を直リンクする。ビルド済みバイナリを release に同梱するか、初回に daemon が `swiftc` でビルドする (Xcode CLT 必須) — 配布方式は PoC 後に決定する
- **daemon**: 新 op `translate` (`text[] → text[]`) を追加する。helper は**常駐子プロセス** (stdin/stdout JSONL ループ) として保持する。PoC 実測でプロセス起動 + prepare が ~1.4s/件と重く、都度起動は成立しないため。常駐させれば prepare 済みセッションを再利用でき、操作あたり数百 ms 級を見込む (Phase 1 で実測)。macOS 以外や helper 不在の環境ではエラーを返す (webui はタブ非表示にフォールバック)
- **webui**: 排他フォールバックではなく**翻訳比較タブ**にする (kawaz)。thinking のタブ列を `original / ja(plamo) / ja(browser) / ja(host)` とし、利用可能な翻訳経路をすべて並べる。タブ列は thinking fold 本文枠の直下にある足元の行 (`BubbleFooter`) の hover ツールバーに配置する (他バブルの翻訳タブと共通部品、[DR-0049](./DR-0049-webui-plamo-translation-tab.md) §8)
  - `ja(plamo)`: ブラウザが PLaMo 翻訳サーバへ直接段落を送る経路 ([DR-0049](./DR-0049-webui-plamo-translation-tab.md))
  - `ja(browser)`: Chrome built-in Translator API (AI 翻訳。勝手意訳の実績あり — kawaz: 「禿げてるね → そんな、かっこいいですよ！」級のクソ翻訳が起きる)
  - `ja(host)`: daemon `translate` op (macOS Translation.framework。辞書的で信頼度が高め)
  - 利用可能な経路のタブだけを表示する (Safari は host のみ / daemon 非対応 OS + Chrome は browser のみ等)。いずれの経路も使えない場合は翻訳タブを非表示にする

### 3.2 判断根拠

- Shortcuts 経由はセットアップ依存かつ遅い (プロセス起動が秒単位) ため不採用
- クラウド API (DeepL free 等) は kawaz 要件 (ローカル以外不使用) により除外

## 4. Phase 分割

| Phase | スコープ |
|---|---|
| Phase 0 | 本 DR + **PoC**: (a) Swift CLI から `TranslationSession` が headless で動作するか、(b) 日英混在テキストの扱い (kawaz) — 丸ごと投げて日本語部分を保持したまま英語部分だけ翻訳されるか、改行が保存されるかを実機検証 |
| Phase 1 | helper CLI 本実装 + daemon `translate` op |
| Phase 2 | webui フォールバック配線 |

PoC が NG (headless 不可) だった場合の代替案: メニューバー常駐の極小 `.app` として helper を作る (UI コンテキストを満たす)、または断念して報告する。

### 混在テキストの扱い (kawaz)

現行の browser 翻訳は改行 (段落) 単位で「日本語を含むか」を判定して翻訳可否を分岐している (`translate.ts`)。しかし、**改行を挟まず英→日に切り替わる段落**では前半の英語が未翻訳のまま残る既知問題がある。host 翻訳の方針は以下のとおり。

- **第一候補 = 丸ごと投げる**: `TranslationSession` が日本語部分を壊さず英語部分だけ訳し、改行も保存するなら分岐ロジック自体が不要 (PoC (b) で判定)
- 改行が保存されない場合のみ、改行区切り分割 → 各断片翻訳 → 改行 join に落とす。その場合も断片単位の日本語判定スキップが必要かは、PoC の翻訳品質 (日本語をそのまま返すか) を見て判断する

## 5. Addendum (2026-07-18): バッチ廃止 + per-request watchdog

Phase 2 で導入した webui 側バッチャ (同一 tick の複数 thinking を 1 op に結合) では、fold 展開時に全 thinking (実測 48 件、14,699 chars) が 1 リクエストに結合され、`Translation.framework` の `translations(from:)` が巨大入力で応答しなくなった (実測: 単文 1.8s、16 件 10k chars で 89s、48 件 14.7k chars で >120s 無応答)。さらに helper の pending に timeout が無かったため、一度詰まると daemon 再起動まで全翻訳が永久停止する事故が実機で発生した。

kawaz 裁定: 「まとめずに 1 件ずつ並列に翻訳し、返ってきたやつから反映すればいい」。対応は以下のとおり。

- **webui**: `createHostTranslateBatcher` を廃止し、各 `ThinkingSegment` が単独の `ws.translate([text])` を送信する (1 op = 1 テキスト、到着順に独立反映)。fold 展開で数十 op が並んでもローカル WS では誤差範囲。翻訳キャッシュ (`hostTextCache`) と probe 経路は現状維持とする
- **daemon**: `translate-helper` に per-request watchdog を追加する。deadline は入力長連動 (`10s + 1s/100chars`、上限 120s、`translateWatchdogTimeoutMs`) とする。超過時は helper を kill して pending 全件を明示エラーで失敗させ、次リクエスト時に既存の死後 respawn 機構で復帰させる (1 リクエストの詰まりで全体を止めない)
- **Swift helper**: 変更なし (1 テキスト / リクエストなら現行の逐次処理で十分)

## 6. Addendum (2026-07-19): host 経路の段落分割 + 日本語 skip

全文送信では、日本語主体の thinking に Latin 文字が 1 つでも含まれると全文が翻訳対象になり、既に日本語の段落まで helper へ送られてしまう。browser 経路と同じ段落境界・日本語判定を host 経路にも適用する (kawaz 裁定)。

- thinking テキストを `\n\n` で段落分割し、空段落またはひらがな・カタカナ・漢字を含む段落は原文のまま保持する
- 翻訳対象の英語段落だけを `ws.translate([paragraph])` へ送信する。**1 op = 1 段落**を維持し、バッチャは再導入しない
- 段落 op は `Promise.all` で並列実行し、入力順に `\n\n` で再結合する
- request / daemon / helper が失敗した段落は原文へフォールバックし、成功した他段落の訳を保持する
- host キャッシュは全文ではなく段落単位をキーにする。成功結果のみ再利用し、失敗時はエントリを削除して helper 復帰後の再試行を許可する

## 7. Addendum (2026-10-18): watchdog 期限を OS モデルの混雑に合わせる + 段落内の改行

- **watchdog**: 期限を `60s + 1s/100chars、上限 240s` に引き上げる。OS 自身の文章解析が同じ on-device モデルを使っている間は 1 文の翻訳に最大 30.6s かかり、11s の期限では待機中の正常な helper まで kill していた (実機再現)。「進捗の有無で判断する」案は採らない: helper は応答まで stdout / stderr に何も出力せず、待機中でもハングでもプロセスは生存しているため外部から区別できない。一方でハング自体は実在する (14.7k 文字の 1 段落が推論停止のまま 12 分返らない) ため、期限による回復機構は維持する (計測値は `docs/findings/2026-07-17-macos-translation-poc.md`)
- **段落内の改行**: `Translation.framework` は単独の改行を空行に広げる挙動がある。§4 の「改行が保存されない場合」に該当するが、行ごとに分割すると文中の改行で文脈が途切れる。そこで daemon はテキストを空行で段落分割して batch の要素として送り、訳文中の連続改行を 1 つに畳む (段落は定義上空行を含まないため安全)

## 8. 関連

- kawaz (要件)
- `packages/webui/src/client/translate.ts` — 現行 browser Translator API 実装
