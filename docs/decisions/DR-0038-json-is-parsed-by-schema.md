# DR-0038: データの形はスキーマで定義して型を導き、外から来る JSON は境界でスキーマに通す (valibot)。`as` と `any` は使わない

- Status: Accepted (2026-10-09、kawaz 裁定) — ✅ 実装済み (外から来る JSON はすべてスキーマで読む: 本番コードに素の `JSON.parse` は無い。§5 の lint は本番コードとテストの全体で error)
- Date: 2026-10-09

## Context

2026-10-09 の棚卸し時点で、本番コードには 65 箇所の `JSON.parse` があり、パース結果の扱いが不統一だった。

- **検証なしの `as` キャスト (14 件)**: daemon の依頼入口 (`JSON.parse(line) as Request`、58 op の信頼境界)、CLI 応答 (`as T`)、room の jsonl (`as StorageEvent`)、`claude agents --json` (`as AgentInfo`) など
- **暗黙の `any`**: webui の WebSocket 受信
- **`unknown` + 手書き型ガード (48 件)**: うち約 14 件は `unknown` / `Record<string, unknown>` のまま関数境界を越えて内部へ流入 (transcript 行を辿る daemon の fold 群、webui の `transcript-model`)
- **重複と不統一**: `isRecord` 相当のヘルパが 11 箇所に重複し、失敗表現も 7 通り存在した

型のない値が内部まで流れると、利用箇所ごとに検査が継ぎ足され、漏れが実害になる (例: hooks module で `String(request.v)` が throw し、try/catch とフォールバックを重ねる羽目になった)。

kawaz 2026-10-09: 「全てちゃんと型ガードすれば良いだけ、なんで unknown とか使いたがるんだよ。型のない JSON なんてそもそも扱う経路ゼロにしてください」「validate するな parse しろ、ってのは JSON.parse じゃなく Validator で parse しろって意味。valibot とか色々バリデーションライブラリあるでしょ。モダンでいい感じのを選択してそれを使って基本的に全てスキーマ定義するべき」。

## Decision

### 1. 外から来る JSON は、境界でスキーマに通して型を付ける

- プロセス外から流入する JSON (ソケット 1 行、HTTP / WebSocket、外部コマンド出力、ファイル、transcript jsonl、`localStorage`、hook stdin) は、受信直後の境界でスキーマに通し、**型付きの値または型付きの失敗**へ変換する。境界の内側へ `unknown` / `any` / `Record<string, unknown>` / 検証なしの `as` を持ち込まない
- TypeScript の型はスキーマから導出する (`v.InferOutput<typeof Schema>`)。型定義とスキーマを二重書きしない
- 失敗は throw せず値として返す (`v.safeParse`)。失敗時の振る舞い (拒否して理由を返す、当該行を捨てて継続、表示を劣化させる) は境界ごとに決めるが、失敗を表す型は 1 つに統一する
- `catch` で受ける値は TypeScript 仕様上 `unknown` になるため、`Error` 判定の分岐のみにとどめ任意の値を文字列化しない

### 2. スキーマライブラリは valibot

- **valibot (1.x)** を採用する (スキーマからの型導出、`safeParse` による値ベースの失敗表現に対応)
- **選定理由**: 関数単位で import する tree-shakeable な設計で webui バンドルサイズに有利。外部依存ゼロかつ Standard Schema 準拠
- **比較候補**: zod 4 (高機能だが同用途でバンドルが大きくなりやすい)、arktype (型表現は優れるがランタイムサイズと文字列 DSL の可読性で valibot を採用)

### 3. スキーマの置き場と外部形式 (transcript) の扱い

- **共有スキーマ (`packages/protocol`)**: プロセスを跨ぐ形式 (wire の Request / Response / StreamEvent、サイドカー依頼・返事、Claude Code transcript 行、`claude agents --json`、`sessions/<pid>.json`、agent の `meta.json`) を集約し、daemon・CLI・webui で共有する
- **単一パッケージ専用**: 設定ファイルや webui の `localStorage` 等は利用元パッケージに置く
- **Claude Code transcript のスキーマ設計**: 外部仕様で変化するため、使うフィールドのみ定義して未知フィールドは通す (strict にしない)。読めない行はその行のみ失敗扱いとし全体を止めない
  - **variant + Other**: 行・ブロック・attachment・tool は種別 (`type` / `name`) の variant で読む。Claude Code が追加する未知種別は「既知名以外の string」に絞った `Other` で受けて失敗にしない (既知種別で構造が壊れた値は `Other` に吸わせず失敗とする)。`Other` の残余フィールドは `JsonValue` で保持する
  - **読めない行の表示**: webui の Timeline では不正 JSON や既知種別の破損行について、失敗理由を明示した上で生文字列のまま折り畳んで表示する (空の turn 等に読み替えない)
  - **必須フィールド**: 実機で必ず存在する項目のみ必須とする (`queue-operation` に `uuid` はなく、metadata 行に `timestamp` はない)
  - **投影 (projection)**: 一部フィールドのみ参照する走査 (`uuid` / `cwd` / `timestamp` 等) は、同じフィールド定義から組んだ投影スキーマで読み、対象外フィールドの不正で落とさない
  - **遅延パース**: 呼び出し先で構造が決まる値 (`toolUseResult` や `tool_use.input`) は行段階では `JsonValue` で保持し、tool と突き合わせる段階で tool ごとのスキーマに通す (モデルの不正 input で行全体が失敗するのを防ぐ)
  - **`JsonValue` の深さ上限**: 配列・オブジェクトの入れ子は最大 256 段とし、超過時は失敗として返す (無制限再帰によるスタック溢れでの throw を防止。実機 transcript 約 320 万行の最深は 16 段)
  - **画像付き `queued_command`**: `prompt` が文字列ではなくブロック配列で届くため、本文抽出 (`queuedCommandPrompt`) は text ブロックのみを 1 ブロック 1 行で連結する

### 4. hooks module

- `hooks/composer-fill.ts` は Claude Code の module loader から読み込まれ実行時 import ができないため、valibot と protocol スキーマを 1 ファイルへバンドルするビルド手順を用意する

### 5. 型の付け方の水準: `as` と `any` は使わない

kawaz 2026-10-09: 「あらゆる箇所でまずスキーマとそこから型を作って signature も全て型付きで扱うべきで。as や any は禁止など。そのレベルを当たり前にしてください」。

- データ構造はスキーマで定義して型を導き、関数の引数・戻り値はすべて具体的な型で宣言する (`unknown` を受けて内部で調べる関数を作らない)
- `as` による型アサーションと `any` を禁止する (型を広げない `as const` のみ許可)。型が合わない場合はアサーションで黙らせず、スキーマを通すか型設計を修正する
- 非 null アサーション (`!`) も禁止する。欠損し得る値は型で表現し分岐で処理する
- `unknown` が現れてよい箇所は `catch` 束縛とスキーマ入力直前の境界 1 箇所のみとする
- これらは lint (oxlint の `typescript/no-explicit-any`、型アサーション禁止、非 null アサーション禁止) で機械的に検査し、段階移行の最後に error へ引き上げる

### 6. パースした値は加工せず、不変のデータとして扱う

kawaz 2026-10-09: 「immutable なデータオブジェクトであるべきでは?」 (外部値を通常 object に入れて `params[name]` で引き、未宣言名で prototype の `constructor` を拾った不具合への指摘)。

kawaz 2026-10-09: 「validator は外部データを JSON.parse したら何もせずそのまま渡すもんだろう。あと fallback? デフォルト値が必要ならスキーマで定義すべき」。

- **無加工入力**: `JSON.parse` の出力を前処理 (entries 分解や object 再構築等) せず、そのままスキーマへ渡す
- **深い不変型**: スキーマ出力型は `v.InferOutput` を深く readonly 化した型 (`parse.ts` の `Output<S>`) で表し、受け取り側で書き換えない (`v.readonly()` は 1 段しか効かず variant option に pipe できないため使わない)
- **動的キー参照の禁止**: `params[name]` のように外部 object を任意名で引く書き方を禁止する (kawaz 2026-10-09: 「そもそも params[name] なんてものが存在することがおかしい。params を validator にかけて型付きオブジェクトにして扱うべき」)
- **設定由来の動的スキーマ**: 許可キーが設定で決まる値 (例: session launcher テンプレートの `params`) は、宣言から `v.strictObject` スキーマを動的に組み立て (既定値は `v.optional(schema, default)`)、宣言外のキーは strict で拒否する。設定で宣言させるキー名には `__proto__` / `constructor` / `prototype` を命名規則で禁止する
- **不正値の救済禁止**: 型に合わない値はエラーで拒否して終わりにする (`v.fallback` で不正値を `null` 等へ読み替えず、失敗入力を部分再パースして細かく分類しない。kawaz 2026-10-09: 「不整値はくだらないケアとかする以前にエラーで弾いて終わりで良い。クソみたいな万能ケアをしようとするな」)。欠損時の既定値が必要な場合のみ `v.optional(schema, default)` で定義する
- **本文埋め込み JSON への適用 (2026-10-18)**: Monitor 通知の `<event>` が `...(truncated)` で切り詰められた ccmsg event 行は JSON として読めないため、正規表現で途中まで救済パースせず ccmsg メッセージ化しない (当該 transcript 行は通常表示のまま残し、同じ `<event>` 内の正常行のみメッセージとして扱う)

## Alternatives Considered

- **案 A: 手書きパース関数 (`(raw: unknown) => Result<T>`) に統一する**: 不採用。型定義とパース実装が分離して乖離する余地が残り、11 箇所の `isRecord` 重複のように書き手ごとの作法差も消えない
- **案 B: `as` で型を付け境界検査を省く**: 不採用。型が嘘をつき、daemon の入口で検証済みに見えながら各 op に `typeof` が継ぎ足される現状そのものになる

## Consequences

- 依存パッケージに `valibot` が加わる
- 置換は影響の大きい入口から順に進める: daemon 依頼入口 → webui WebSocket → CLI 応答 → Claude Code transcript 行 → 外部コマンド・ファイル → `localStorage` → hooks module (room jsonl は DR-0036 で読み取り専用化するため閲覧に必要な範囲のみ対象)
- lint による `as` / 素の `JSON.parse` 検出可否は実装時に確認し有効化する

## 関連

- [DR-0035](./DR-0035-user-input-via-composer-fill.md) — hooks module とサイドカーの依頼・返事
- [DR-0036](./DR-0036-retire-rooms-for-p2p.md) — room の廃止 (room jsonl の扱い)
