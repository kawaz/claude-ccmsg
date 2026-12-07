# JSON 形式のコメントが実環境で到達し `comment_reply` で応答された観測記録

- Date: 2026-11-23
- 対象: ccmsg v0.334.0 (コメント形式を JSON 1 行化した版、protocol 2.16)、Claude Code 2.1.330、本リポジトリの統括セッション (モデル fable、auto mode、対話)
- 動機: [DR-0062](../decisions/DR-0062-comments.md) の「測ること」項目 5。前回計測 ([2026-11-22-dr62-comment-reply-measure](./2026-11-22-dr62-comment-reply-measure.md)) は XML 調ブロック時点のものだったため、JSON 1 行形式 (§4) と対応する description 1 文で `comment_reply` が呼ばれるかを確認する
- 方法: 隔離環境での実験ではなく実環境の観測。セッションは v0.334.0 の push 後に再起動 (resume) し、新 module と新スキルを読み込んだ。スキル一覧の ccmsg description には JSON 形式の指示 (`{"comment":"<cid>",…} の行が届いたら、コメントごとに mcp__ccmsg-v1__comment_reply { cid, body } で返し…`) が含まれていた。`mcp__ccmsg-v1__comment_reply` は deferred で、呼び出し前に `ToolSearch` でスキーマを読み込んだ

## 判明した事実

### 1. メッセージ全体への 3 件まとめコメントが 1 件 1 行の JSON で届き、各 1 回 `comment_reply` で返答された

- kawaz が webui から統括の 1 応答に対して「返信」コメントを 3 件まとめて送信したところ、セッションには 1 回のユーザ入力として 1 件 1 行の JSON が 3 行で届いた
- 形式は 3 行とも `{"comment":"<cid>","on":"msg_start_with:<その応答の冒頭 30 文字>…","body":"<本文>"}` (`cid` は `c76jj` / `cv53i` / `ceca1`)。`before` / `select` / `after` はなし。本文は改行を含まず、日本語句読点と半角英数字を含む
- 統括はコメントごとに `comment_reply` を 1 回ずつ、計 3 回呼び出した。戻り値は 3 回とも `<cid> (「<本文の冒頭>…」) への返信を記録した。この返信の cid は <新しい cid> (人がこれに返信すると "on":"comment:<新しい cid>" で届く)` の形式 (新 `cid` は `cfsgg` / `c90za` / `cjaaq`)
- 返信後、統括は応答本文も出力した。本文は返信内容の重複ではなく、返信からの変更点 1 件・worker 段取り・JSON 化の実環境結果報告のみだった

### 2. エージェント返信への返信も 1 行で届き、`comment_reply` で返答された

- kawaz が 1 の返信の一つ (`cid` `cjaaq`) に「返信」コメントを送信したところ、`{"comment":"cfubr","on":"comment:cjaaq","body":"…"}` の 1 行で届いた
- 本文は 2 段落だったが、JSON 文字列内で改行が `\n\n` にエスケープされ 1 行に収まっていた
- 統括は `comment_reply` を 1 回呼び出し (`cid` `cfubr`)、同形式の戻り値を得た (新 `cid` `cw2if`)

### 3. webui 上で返信吹き出しとして描画された

- kawaz の iPhone スクリーンショットで確認した。1 の返信 (`ceca1` への返信) が、`comment_reply ceca1 への返信` 見出し・元コメント引用・「元のコメントへ」ボタン・Markdown 描画された本文を備えた吹き出しとして TL に表示されていた

### 4. 本観測から言える範囲

- JSON 形式のコメントは 3 件まとめて送信しても 1 件 1 行で届き、改行を含む本文も 1 行に収まって届く
- 到達した全 4 件のコメントに対し `comment_reply` が 1 回ずつ呼ばれ、返信吹き出しとして正しく描画された

## 留意点 (差し引いて見るべき点)

- 当該セッションは当日継続して DR-0062 §4 の書き換えとスキル文面を扱っており、仕様をコンテキスト内に保持していた。「スキルの description 1 文だけで呼ぶか」の検証としては条件が甘い
- 前回のような事前知識のない別セッション、ccmsg ツール未ロード状態、および `/compact` 後での計測は未実施

## 未検証事項

- 範囲選択付きコメント (`before` / `select` / `after`) への返信
- ファイル箇所 (`file:`) コメントへの返信
- ユーザが送ったコメントへの返信 (`on:"comment:<人のコメントの cid>"`)
- `/compact` 後に `on:"comment:<cid>"` のみで文脈を辿れるか
- 長文 (2000 文字規模) や JSON 風の行を含む本文
- ツール実行中に送信した場合 (`queued_command` 行)
