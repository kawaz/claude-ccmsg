# PLaMo 翻訳サーバ (`translate-server`) を webui 翻訳に使えるかの評価

- Date: 2026-11-06
- 対象: ccmsg v0.215.2（実 daemon、`ja(host)` = Translation.framework の helper）、`translate-server`（PLaMo 3 Translate 0.8B Q4_K_M、llama-server `--parallel 4 -c 16384`、caddy-app-proxy によるオンデマンド起動）
- 動機: `ja(host)` / `ja(browser)` の翻訳をローカルの PLaMo 翻訳サーバで置き換えられるかを評価する（DR-0023 の後継判断材料）
- 方法:
  - 素材: kawaz の個人面 transcript から英文段落を 15 個選定した（thinking 12 / assistant text 3。短い thinking、600〜1,000 字の推論、バッククォート・コマンド・式を含む文、箇条書きと番号付きリスト、日本語語彙が混ざる英文、`Bash` / `jj` を含む文）
  - PLaMo: `https://translate.kawaz-mbp.kawaz.jp/v1/chat/completions` に 1 段落 1 リクエスト、`temperature: 0`、`source_lang: en`。`form: plain` / `form: polite` / `plain` + glossary + context の 3 条件
  - host: 実 daemon の `daemon.sock` に user role で hello を送り、op `translate` を 1 段落 1 op で送信した（webui と同形式）。実 daemon の helper は kawaz の webui と共有のため、計測中に webui 翻訳が混入した可能性は排除していない
  - 品質判定は本調査の執筆者 1 名による。「意味の誤り」は原文照合による判断、「自然さ」は主観評価

## 1. 品質

### 1.1 客観的に比較できる差

| 観点 | PLaMo (plain / polite) | host |
|---|---|---|
| バッククォート内の保持（15 段落の全 span） | すべて保持 | すべて保持 |
| 段落内の改行数（リスト 2 段落を含む） | 原文と一致 (15/15) | 原文と一致 (15/15) |
| Markdown 構造 | 崩れなし | 番号付きリストの 1 項目で `3.「…` と番号後の空白が消え、リスト項目でなくなった (P13) |
| 余計な空白 | なし（plain / polite）。glossary + context 付与時は英数字と和文の間に半角空白が入る段落あり | `。 `（句点後の半角空白）が 4 か所 |
| 誤字 | なし | 「クロックスキア」(clock skew) |
| 文体の揺れ | plain で 2/15 段落が口語に崩れた（P03「〜するよ」、P14「確認してるんだけど…信用するかな」）。polite は 0/15 | 全段落が敬体 (0/15) |
| 決定性 | 同一入力 2 回、直列・4 並列とも 15/15 一致 | 同一入力 2 回で 15/15 一致 |
| 長文 1 リクエスト（8,584 字、21 段落） | 21 段落を保持 | 21 段落を保持 |
| 長文 1 リクエスト（12,931 字、29 段落、prompt 2,566 tokens） | **HTTP 200 のまま途中切断**（`finish_reason: "length"`、`total_tokens: 4096`、29 段落中 18 段落で終了） | 未計測 |

長文が切断される原因は、llama-server が `-c 16384 --parallel 4` のため 1 slot あたり 4,096 tokens（`server.log` の `n_ctx_slot = 4096`）に限られることにある。入力と出力の合計が 4,096 tokens を超える段落は途中で切れる。英文はおよそ 4〜5 字/token、訳文も入力と同程度の token 数になるため、1 段落 7,000〜8,000 字前後が上限の目安となる（2 点の観測からの見積もりであり、厳密な境界は未計測）。

### 1.2 意味の誤り（原文との突き合わせ、執筆者の判断）

| 段落 | 種類 | PLaMo plain | host |
|---|---|---|---|
| P02 | 短い thinking | workers →「作業員」、filing →「届け出」 | workers →「労働者」、filing →「提出」 |
| P05 | バッククォート多数 | なし | checks out →「チェックアウトしています」、dedupe →「デデュプレイング」 |
| P07 | `jj` を含む text | held (止められた) →「保持される」 | なし |
| P09 | `Bash` を含む thinking | なし | 時制 (shouldn't →「すべきではありませんでした」) |
| P10 | 長い推論 | なし | partial then recovers →「部分的に回復してから」、a write deadline being hit with a slow client →「書き込み期限が遅いクライアントで満たされた」 |
| P11 | 長い推論 | does not work out where auto-compact fires →「自動圧縮のトリガー箇所で動作しない」、decision-record →「判定レコード」 | clutter →「混乱」 |
| P12 | 箇条書き | no exclusion (排他制御) →「除外がなく」 | 同じく「除外はありません」。says "confirm …" →「確認できます」 |
| P13 | 番号付きリスト | consuming `jti` and challenge only after … の係り受けを誤る、cannot be replicated →「再現不可能」 | 係り受けを誤る (PLaMo と同じ)、burns the URL →「破損します」 |
| P14 | 日本語の語を含む英文 | なし（文体の崩れのみ） | inclined to trust →「信頼する傾向があります」 |
| P15 | 日本語の語を含む英文 | claim →「請求項」、contract →「契約書」、stray を落とす | stray →「散逸した」 |

意味の誤りがあった段落数は PLaMo plain が 6、host が 9。P01 / P03 / P04 / P06 / P08 は双方とも誤りなし。

例（P10 の一部）:

- 原文: `… which has a different symptom shape (partial then recovers) and could have an entirely separate cause like a write deadline being hit with a slow client`
- PLaMo plain: あちらは症状の現れ方が異なり（一部が書き込まれた後に復旧する）、低速なクライアントによる書き込み期限切れのような、全く別の原因が考えられる。
- host: 異なる症状パターン（部分的に回復してから）を持ち、書き込み期限が遅いクライアントで満たされたなどのまったく別の原因がある可能性のある画像/Chromeケース

例（P07）:

- 原文: `The edit itself is done; it's the commit that's held.`
- PLaMo plain: 編集自体は行われ、保持されるのはコミットだ。
- host: 編集そのものは完了しています。保留されているのはコミットです。

### 1.3 主観評価（自然さ）

- PLaMo は語順を日本語に組み替えており、長い推論（P10 / P11 / P13）でも一文ずつ読める。host は英語の語順を残した直訳調で、長い段落ほど読みにくい（P10 の例）
- PLaMo plain は thinking の独白に合う常体だが、短い段落で口語（「〜するよ」「〜かな」）に崩れることがある（1.1）。polite には崩れがない
- host はカタカナ語が多い（「サブスクリバー」「ステーブル」「デデュプレイング」）。PLaMo は識別子らしい語（`stable`、`subscriber-0`）を英字のまま保持する

### 1.4 glossary + context（1 パターン）

`glossary` に `Bash` `jj` `commit` `push` `daemon` `DR` `issue` `classifier` `workspace` `config` を同形で指定し、`context` に「coding agent がリポジトリで作業するときのメモ (jj、シェル、DR)」を付与した（両者を同時付与したため効果の切り分けは未実施）。

| 語（原文に出現する段落） | plain で英字のまま / 訳語 | glossary + context で英字のまま / 訳語 |
|---|---|---|
| commit | 1 / 2 | 2 / 1 |
| push | 1 / 5 | 5 / 1 |
| classifier | 0 / 2 | 2 / 0 |
| config | 1 / 6 | 6 / 2 |

（plain の「英字のまま」はバッククォート内コマンドに含まれる分）

- 改善例: P02（「メンバー」「記録しておく」）、P11 冒頭（「auto-compact がどこで発火するか分からない」）、P13 の係り受け（「検証成功後にのみ `jti` とチャレンジを消費する」）、P15（「帯域幅に関する主張」）
- 不徹底: P07 は「コミット」のまま、P08 は「プッシュ」と「push」が混在
- 悪化例: P11 で原文の引用句（`"nothing is migrated or overwritten"` 等）を訳さず英語のまま残し、後半 2 節を 1 節に結合して意味が変わった。また半角空白の挿入規則が段落ごとにぶれた

### 1.5 その他の観測

- 長文 1 リクエストの中では、同じ段落でも人名 `kawaz` を「カワズ」とカタカナ化した（12,931 字の 1 リクエストで 4 か所）。1 段落 1 リクエストでは `kawaz` を含む 8 段落すべて英字のまま保持された
- 原文に代名詞がない箇所（`… came from kawaz, who may be planning …`）に「彼は」を補った（長文 1 リクエストで 1 件）

## 2. 速度

| 計測 | PLaMo | host |
|---|---|---|
| 1 段落、110〜290 字（P01〜P09、P14、P15） | 0.12〜0.36 s | 1.37〜4.40 s |
| 1 段落、640〜980 字（P10〜P13） | 0.62〜1.13 s | 5.88〜9.21 s |
| 15 段落（計 5,000 字）を直列 | 5.55 s (Python)、5.07 s (Bun) | 52.4 s、51.3 s |
| 15 段落を 4 並列 | 2.43〜2.63 s（Python 3 回）、2.48 / 2.57 s（Bun 2 回） | 並列不可（helper は直列） |
| 15 段落を一斉送信（webui と同形式） | 2.34 / 2.80 s（Bun、初回応答 0.13 s） | 51.9 s（初回応答 1.24 s、以後 1 段落ずつ） |
| 長文 8,584 字 1 リクエスト（prompt 1,768 / 出力 1,912 tokens） | 8.5 s | 81.3 s |
| cold start | 未計測（サーバ停止不可の制約）。`server.log` 上のモデル読み込みは 1.6〜1.7 s（2 回分）。`translate-server` の DR-0003 では cold start 約 7 s | helper 起動と prepare 約 1.4 s (DR-0023) |

- 15 本を一斉送信しても 4 並列と合計時間はほぼ変わらない（llama-server が 4 slot 超過分をキュー待ちさせる）。合計時間の観点では呼び出し側で同時実行数を 4 に制限する必要はない
- host の数値は実 daemon の helper を webui と共有した状態での計測値。OS の on-device モデル混雑（DR-0023 §7）の影響有無は未確認

## 3. 到達性と失敗時の振る舞い

### 観測した事実

- `translate.kawaz-mbp.kawaz.jp` は tailnet の IPv4 であり、daemon 稼働ホスト自身を指すため daemon から到達可能。iPhone / iPad の webui は daemon の WS を経由するため、端末から `translate-server` へ直接到達する必要はない
- **cold start 時の 302 を POST のまま辿れない**: caddy-app-proxy は 502 時に `redir {uri} 302` を返す（Caddyfile）。302 に自動追従すると curl `-L` も Bun の `fetch`（既定 `redirect: "follow"`）もメソッドを GET に変えて再送する（手元の 302 返却テストサーバで双方確認）。`/v1/chat/completions` への GET には llama-server が `404 {"error":{"message":"File Not Found"…}}` を返す（実サーバで確認）。したがって cold start 時の初回翻訳は「302 → GET → 404」で失敗する。呼び出し側は `redirect: "manual"` で 302 を受け、同じ POST を再送する必要がある（実サーバの cold start 経路での通し確認は未実施）
- 長い段落は HTTP 200 のまま途中切断される（1.1）。成功判定には `finish_reason` の確認が必要
- 同一ホストの FQDN に curl で接続すると IPv6（tailnet の ULA）が接続できず、毎回約 205 ms 待ってから IPv4 にフォールバックする（`curl -6` は 5 s で timeout）。Bun の `fetch` は 2 回目以降 1〜2 ms でこの遅延は出なかった。IPv6 接続失敗の原因は未調査
- caddy-app-proxy の README には idle 自動停止機構の記載がない。llama-server は一度起動すると手動停止または再起動まで常駐する（計測時点で 16 時間稼働、RSS 900 MB）

### 未観測

- `translate-server` の起動失敗時（ensure の 30 s timeout）に caddy が返すレスポンス
- tailscale 停止時の fetch エラー形式と所要時間
- 処理中リクエストを呼び出し側が abort した際に llama-server が slot を解放するか

## 4. 置き換え方針（論点）

### 推奨案: daemon の op `translate` に経路指定を追加し、`ja(plamo)` タブを並べてから host 撤去を判断する

理由:

- 速度は全項目で約 10 倍。直列キューに起因する問題（translate-queue-cancel issue）の大半は PLaMo 経路では発生しない（長文 8.5 s、4 slot 並列）
- 品質は 15 段落全体では PLaMo の方が誤りが少なく読みやすいが、段落単位では host が優れる例もある（P07、P11 冒頭、P15）。15 段落のみで「全面優位」とは断定できない
- DR-0023 の翻訳比較タブは「利用可能な経路を並べて比較する」設計であり、`ja(plamo)` 追加はその方針に合致する。撤去は実運用比較の後に判断できる

判断軸の比較:

| 軸 | `ja(plamo)` を追加 | host を差し替え |
|---|---|---|
| 実運用での品質比較 | 可能 | 不可（host が消える） |
| 維持するコード | 両経路（Swift helper、watchdog、sendChain と HTTP client） | HTTP client のみ |
| tailnet / translate-server 不在時 | host が残る | 翻訳タブが消える |
| op の形 | 経路指定引数または別 op が必要 | 現行のまま |

### 個別の論点

- **op の形**: webui タブが経路別になるため、リクエストで経路を指定する必要がある（`translate` に経路引数を追加するか、経路ごとに op を分ける）。capability probe（空の `texts`）も経路別に必要
- **直列キューとの関係**: PLaMo 経路は `sendChain` も helper kill も不要。タイムアウトは fetch の `AbortSignal` で制御でき、詰まった 1 本が他をブロックしない（llama-server の 4 slot が埋まっている間のみ待機）。webui からのキャンセル手段がない課題は残る。abort 時の slot 解放有無は未観測
- **段落の扱い**: PLaMo は段落内改行を保持するため、host 向けの「段落ごとに batch 分割して連続改行を畳む」処理は不要。一方、1 段落が 4,096 tokens を超えると切断されるため、長大段落の扱い（分割または切断時の原文フォールバック）が必要
- **キャッシュ**: `temperature: 0` で決定的なため、キーは（経路、form、glossary、context、モデル）+ 段落。webui は現在も段落単位のメモリキャッシュ（512 件）を持つ。daemon 側に置けば端末（Mac / iPhone / iPad）間で共有できる。再翻訳は 1 段落 0.1〜1 s のため、永続化の要否は再訪頻度次第
- **`form` の既定値**: thinking の独白には常体が合うが、plain は 2/15 段落で口語に崩れた。polite には崩れがない。どちらを既定にするかは kawaz の好みで判断する
- **glossary / context**: 識別子や段落文脈の解釈には効く一方、引用句の未訳残留や節結合による意味変化など悪化もある。既定付与の可否は追加比較が必要
- **差し替え時に削減できるもの**: Swift helper（`packages/translate-helper`）、swiftc / Xcode CLT 依存、watchdog 期限設計、`sendChain`、連続改行畳み込み、「macOS 限定」の制約
- **新たに増えるもの**: `translate-server`・caddy-app-proxy・tailnet への依存、URL 設定の配置場所、302 を POST のまま再送する処理、`finish_reason` 検証、llama-server 常駐メモリ（起動後は常駐、900 MB）

## 5. 未検証

- cold start の所要時間と 302 POST 再送経路（実サーバ停止不可のため）
- `translate-server` 起動失敗時および tailscale 停止時の挙動
- abort 時に llama-server が slot を解放するか
- 1 段落が途中切断され始める文字数の境界
- glossary と context それぞれの単独効果（今回は同時付与）
- 品質判定は 1 名・15 段落のみ。`ja(browser)` とは未比較
