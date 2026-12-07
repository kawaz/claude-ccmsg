# DR-0060: webui からセッションの会話に残さない横道の質問 (btw) を fork subagent に聞く

- Status: Accepted (2026-11-22・2026-11-23、kawaz 裁定。裁定は末尾の「裁定」) — ✅ 実装済み (module の `hooks/fork-ask.ts` と sidecar の op `fork.ask` / `fork.stop`、`hooks/tools.ts` の `comment_reply` の断り、`hooks/subagents.ts`、daemon の `btw-fork.ts`・`btw.ts`・`session-status.ts` の agent の木、protocol の `btw.ts` (前置き)・`entrypoint.ts`、webui の SESSIONS の `Non-interactive`。btw の記録・保存・配り方・画面は [DR-0062](./DR-0062-comments.md) §14)
- Date: 2026-11-22

## Context

稼働中のセッションの文脈を踏まえた横道の質問をしたいが、そのやりとりを本体の会話 (model に送るコンテキスト) には残したくない場面がある。Claude Code の TUI には組み込みの `/btw` があるが、webui からは利用できない。kawaz の指示 (2026-11-22) の要点:

> /btw モードを作りたい。FAB の入力フォームに [ ] btw なチェックボックスを置く。

> ドキュメント内の細かい記述を修正したい時に、メインコンテキストに無駄なコンテキストを足したくない、みたいなときに、btw で一発指示して修正させる使い方は普通にありそう。その場合も修正したことは (本体に) 伝える必要はなく、必要なら僕が伝える。

> 質問したデバイスのみに表示されるのはもったいないので、セッション毎の保存をする ccmsg 内の場所に、そのセッション内のどことセットかを {ts, 直前の uuid, btw プロンプト, レスポンス} な感じで保存しておけば、それがセッションにあれば別デバイスにも配れて、webui 側でマージすれば良さそう。

kawaz の案 (2026-11-23): mod が本体の会話を引き継いだ fork subagent (tool あり) を起動し、完了通知が本体の会話に入る前に mod が握りつぶして、回答本文を daemon に返す。

### 調査で判明した前提 (Claude Code 2.1.330 実測、[findings 2026-11-23-btw-via-agent-fork](../findings/2026-11-23-btw-via-agent-fork.md))

- hooks module の `$.agent.spawn({ subagentType: "fork", prompt, description })` は、本体の会話を引き継いだバックグラウンド subagent を起動する。fork は本体の tool・permission mode (auto mode の classifier を含む)・model・effort を継承し、ファイルの読み書きも可能。`model` を渡しても無視され、effort の欄は存在しない
- fork の最初の request は、本体が最後に送った request の末尾に合成の `Agent` tool_use と指示を追加した構成になり、本体の prompt cache をすべて読む (新規作成は 600〜1,250 token)。fork を実行しても本体の次の request の cache は外れない
- plugin が起動した fork の完了通知は本体の会話に入らない。さらに `agent.report` hook で `{ consumed }` を返せば、将来のバージョンで挙動が変わっても会話に入らず、`/compact` 後に `task_status` も残らない
- 回答は fork の `turn.complete` の `answer` と `agent.report` の `text` に全文で届く。`turn.complete` の `usage` は fork の全 request の合計値。token 単位のストリーミングは無い
- `$.agent.call({ tool: "TaskStop", input: { task_id } })` で停止できる
- 本体の turn の途中でも即座に実行でき、本体の turn は止まらない。fork は本体の書きかけの応答を参照しない
- `/compact` と `/clear` の直後 (本体が次の request を送る前) に fork を起動すると、指示の後ろに instructions 等の attachment が付いて cache を作り直し、3 件中 1 件で指示を見失った
- fork が tool を使うと、本体の transcript に `type: "tools-used"` の行 (tool 名の一覧) が残る。TUI の下部には agent の一覧が表示される
- `$.agent.limits()` は `{ concurrent: 20, … }`
- 別プロセスの `claude -p --resume <sid> --fork-session` は transcript から会話を再構築するため、長いセッションでは本体の送信内容と途中から差異が出て prompt cache が外れた ([findings 2026-11-22-btw-fork-cache-miss-opus-session](../findings/2026-11-22-btw-fork-cache-miss-opus-session.md))。一方、`$.model.fork` は cache をすべて読むが tool を使えない ([findings 2026-11-22-native-btw-from-module](../findings/2026-11-22-native-btw-from-module.md) §4)

## 目的

稼働中のセッションの文脈を踏まえた質問・依頼を webui から投げ、その回答を同じセッションを見ているすべての webui (別デバイスを含む) で、会話のどの時点で聞いたかが分かる位置に表示する。質問と回答は本体の会話に入らず、本体の次の応答にも影響しない。

増やしたくないもの:

- **本体の会話への副作用**: btw は本体の会話・セッション単位の model/effort 上書き・prompt のキューのいずれにも影響しない
- **claude プロセス**: btw のために別プロセスを起動せず、稼働中セッション内で fork する
- **SESSIONS 判定用の独自フラグ**: 非対話セッションの判定は Claude Code の `entrypoint` 1 つで行い、btw 専用の印を別途持たない

## Decision

### 1. 経路

```mermaid
sequenceDiagram
    participant W as "webui (user role)"
    participant D as "daemon"
    participant M as "hooks module"
    participant F as "fork subagent"

    W->>D: "comment_add (btw: true)"
    D->>M: "sidecar op: fork.ask { key, prompt }"
    M->>F: "$.agent.spawn (subagentType: fork)"
    F-->>M: "agent.report (text) -> { consumed }"
    F-->>M: "turn.complete (usage)"
    M-->>D: "fork.ask result { answered / empty / not_answered }"
    D->>D: "回答レコード保存・daemon.log 記録"
    D-->>W: "ev: comment (全購読 webui へ配信)"
```

webui (user role) が btw コメントを追加 (`comment_add` の `btw: true`、[DR-0062](./DR-0062-comments.md) §14) → daemon が対象セッションの hooks module に sidecar op `fork.ask { key, prompt }` を依頼 → module が fork を起動 (§2) し、回答を受け取って (§4) `fork.ask` の結果として返す → daemon が回答レコードとして保存する。

- **依頼先の run**: 対象セッションで稼働中の run のうち、`describe` で `fork.ask` 対応を返した最初の 1 つ。フォールバック経路は持たない。失敗時はすべて回答レコードを `failed` とし、原因と次のアクションをエラー文に含める
  - 稼働中の run が無い: `no_module` (セッションが別 id に移っていれば `session_changed`)
  - `fork.ask` 非対応の module のみ: `old_module` (再起動を促す)
  - `describe` が 5 秒以内に応答しない: `no_answer`
- btw の記録・保存・配信・TL と FAB の UI・キャンセルと再実行 op・アンカー (質問時点の transcript 末尾行) は [DR-0062](./DR-0062-comments.md) §14 を正本とする

### 2. fork の起動方法 (module)

- `$.agent.spawn({ subagentType: "fork", prompt: <前置き + 質問>, description: "ccmsg btw" })` で起動する。fork は本体の会話・tool・権限 (auto mode なら classifier が fork の tool を判定) を継承し、ファイルの書き込みも制限しない
- `$.session.version()` が 2.1.330 未満なら起動せず `old_engine` (バージョン付き) を返す。spawn が拒否されたら `denied` を返す
- **`/compact` と `/clear` の直後**: 本体の `session.compact` (precompute・skip・agentId 付きを除く) および `command.run` の `clear` の直後から、本体の `turn.step` (agentId 無し) が来るまで、`fork.ask` は `not_ready` を返す。回答レコードは「本体が次に応答した後にもう一度」の文で `failed` になる (この間の fork は指示を見失いうるため、Context)
- **module の再読み込み (hot reload)**: 再読み込み前に起動された fork は、`$.agent.list()` 上で `type: "fork"`・`description: "ccmsg btw"`・`spawnedBy` ありのものとして判別し、その `agent.report` を吸収 (§4) して `comment_reply` を拒否する (§4)。`/compact`・`/clear` 直後の状態は再読み込みで消去される
- **subagent 一覧と agent ツリーからの除外**: module が facts で送る subagent 一覧 (`hooks/subagents.ts`) と、daemon が transcript の `subagents/*.meta.json` から構築する agent ツリー (`agentType: "fork"`・`description: "ccmsg btw"`・`pluginSteered: true`) から btw の fork を除外する。本体の transcript に残る `tools-used` 行は webui の TL で描画しない。TUI の agent 一覧は Claude Code 側の表示なので消さない

Design rationale: 別プロセス (`claude -p --resume --fork-session`) で fork すると長いセッションで prompt cache が外れる (Context)。`$.model.fork` は cache を読むが tool を使えず、btw で細かい修正を頼む用途 (kawaz) を満たせない。稼働中セッション内の fork subagent なら、本体の request をそのまま継ぐため cache が効き、tool も利用できる。

### 3. プロンプトの前置き

質問の先頭に次の前置きを付与する (protocol の定数 `BTW_PROMPT_PREFIX`)。fork の指示は Claude Code 組み込みの fork 指示文 (報告形式で返す、冒頭に課題の言い直し 1 行を書く等) の後ろに置かれるため、この前置きで上書きできる。

```
<btw>
これは btw (本体の会話の横道) です。ここまでの会話の文脈を踏まえて、下の質問・依頼に答えてください。このやりとりは本体の会話には残らず、答えは人が webui で直接読みます。
- 下の質問・依頼に頼まれたことだけをする。依頼に無い本体の作業の続きはしない
- 答えは親のエージェントへの報告でなく、質問した人が直接読む答えとして、質問した人の言語で書く (課題の言い直しの行や報告の見出しを付けない)
- 本体は止まっていない。本体は独立に作業を続けていて、turn の途中ならまだ作業している (書きかけの分はここに見えない)
- 既定では say / PushNotification / ccmsg の send・comment_reply 等で人や他のセッションに知らせず、結果は答えの本文に書く (依頼に知らせ方の指示があればそれに従う)
</btw>

<質問・依頼>
```

- `<質問・依頼>` は btw コメントのブロック ([DR-0062](./DR-0062-comments.md) §4。添付は `[FILE<N>:<name>](<path>)` に展開済み)
- 「親のエージェントへの報告でなく … 課題の言い直しの行や報告の見出しを付けない」: これが無いと英語の報告体裁や課題の言い直し行が出力された (findings 2026-11-23 §5)
- 「本体は止まっていない」: 組み込み `/btw` の前置きと同趣旨。本体が応答中のユーザ発言の直後に質問が並ぶため、この文が無いと本体の作業を続けかけたり、「本体はいま何をしているか」に待機中と誤答したりした (findings 2026-11-22-native-btw-from-module §4)
- ファイル書き込みを禁止する文は入れない (裁定 3)

### 4. 回答の受け取り方

- module は起動した fork の `agentId` ごとに待ち合わせる。`agent.report` hook は自身が起動した fork (および §2 の再読み込みで判別した fork) の通知だけを `{ consumed }` で吸収し、他の通知は `next(e)` に流す。usage は同 `agentId` の `turn.complete` hook で取得する
- イベントの到着順は問わない。`agent.report` が先なら `turn.complete` を最大 2 秒待ち、来なければ usage なしで返す。spawn の戻りより先に届いたイベントは、spawn 実行中であれば戻りを待ってから判定する
- 回答本文は `agent.report` の `text`。`completed` かつ本文ありなら `answered { text, usage?, effort? }`、本文無しなら `empty`、`failed` / `stopped` はその種別で `not_answered` を返す
- `usage` は fork の全 request の合計 (tool を使うと request 数ぶん cache 読み込み量が加算される)。`effort` は fork の初回 request の level
- daemon は完了時に daemon.log へ `comment_btw_end` (`elapsed_ms`、`ran_effort`、usage の 4 token 数、失敗時は `reason`) を記録する。usage で cache 書き込み量が読み込み量を上回った場合 (本体の cache を読めず書き直した場合) は warn ログ `comment_btw_cache_miss` (session_id、回答 cid、4 token 数) を追加する。質問・回答の本文はログに出力しない
- **`comment_reply` の拒否 (module)**: fork は本体の tool を継承するため `comment_reply` を呼び出せる。module の tool handler は btw の fork (`agentId`) からの呼び出しを daemon に送らず、「この横道からは使えないので、回答は応答本文に直接書く (本文がそのまま btw の答えになる)」旨の文を返して拒否する。他の subagent / teammate からの呼び出しは [DR-0062](./DR-0062-comments.md) P6 に従い拒否する

### 5. キャンセルとタイムアウト

- ユーザがキャンセル (`comment_btw_cancel`) すると、daemon は回答レコードを `canceled` にし、同一 run の module へ `fork.stop { key }` を送る。module は `$.agent.call({ tool: "TaskStop", input: { task_id } })` で fork を停止する。spawn 途中に届いた stop は起動直後に停止する。`fork.stop` の結果は `stopped` / `not_running` / `refused`
- daemon は fork の回答を最大 30 分待ち、タイムアウト時は `fork.stop` を送って回答を `failed` にする (tool を複数回使う依頼は長時間になりうるための見積もり)。module の `describe` と `fork.stop` の応答待ちは 5 秒
- daemon 終了時は、稼働中の btw の回答を `canceled` (「daemon が止まった」) にし、`fork.stop` を送る (到達は待たない)
- daemon.log に `btw_fork_stop` (session_id、key、`why=canceled|timeout`、結果) を記録する

### 6. model と effort

- fork は本体の model と effort で動作し、btw 側で変更できない (spawn は model を無視し、effort 引数も持たない)。FAB で btw を選択中は effort を選べない ([DR-0062](./DR-0062-comments.md) §14)
- 回答レコードの `model`: セッションの main 会話で最後に回答した正式 model id (transcript で sidechain でも `<synthetic>` でもない最後の assistant 行の `message.model`)。セッションが 1M コンテキストで動作している場合 (セッション自身の表記が `[1m]` 末尾、または module 計測の context window が 1,000,000 以上) は `[1m]` を付与する。transcript に該当 family の回答が無い場合はセッション自身の表記を使う
- 回答レコードの `effort`: module が返した fork 初回 request の level。返らない場合はセッションの現在値 (セッション通しの上書き effort → 無ければ module が報告するセッション自身の effort → 無ければ transcript 最後の回答の effort。単発の上書きは対象外)

### 7. 並行実行と本体状態との関係

- **同時実行**: 許可する。btw は送信と同時に fork を起動し、待ち行列を持たない。同時実行数の上限は Claude Code 側 (`$.agent.limits().concurrent`) に委ね、ccmsg 側では数えない
- **本体が応答中**: 許可する。fork は本体が最後に送った request までを文脈とし、書きかけの応答は見ない。本体の応答は止めず、完了も待たない
- **本体の `/compact`・`/clear` 直後**: §2 の `not_ready`
- **本体終了済みのセッション**: 稼働中の run の module が無いため実行不可 (§1 の `no_module`)
- **resume 直後** (本体がまだ request を送っていない状態): 実行可能。fork は終了前の本体の最終 request を引き継ぐ

### 8. SESSIONS の非対話セッション

- 非対話セッション (`entrypoint` が `sdk-cli` / `sdk-ts` / `sdk-py`、protocol の `SDK_ENTRYPOINTS`) は、owner ツリー ([DR-0043](./DR-0043-sidebar-folds-and-globals.md) §10) や Errors / Waiting (§12) に入れず、`others` の下にある最下部の fold `Non-interactive (n)` にまとめる。既定は閉じ、開閉状態は他の fold と同様に `ccmsg.sessionList.folds` の `non-interactive` キーで保存する (裁定 1)
- `entrypoint` は agents 行 (`AgentInfo.entrypoint`) から取得する。agents 行が無いセッション (peers 行のみ、`entrypoint` を書かない古い Claude Code) は対話セッションとして扱う

## 裁定

kawaz 2026-11-22:

1. **対話でないセッション全般を一番下の閉じた fold `Non-interactive` にまとめる** (§8)
2. **fork の中の副作用は前置きの指示だけで扱う** (§3)。前置きは既定として「知らせない」と書き、依頼の文に知らせ方の指示があればそちらに従わせる
3. **前置きは §3 のとおり**。ファイルの書き込みを止める行は付けない

kawaz 2026-11-23:

4. **btw の fork は、mod が本体の会話を継いだ fork の subagent (tool あり) として起こし、終わりの知らせは mod が握りつぶし、答えの文を daemon に送る** (§2、§4)

## Alternatives Considered

| 案 | 採らない理由 |
|---|---|
| 本体の組み込み `/btw` を module の `$.command.run` で実行して答えを拾う | TUI 画面にしか出ない回答を webui へ運ぶ口が無い (findings 2026-11-22-native-btw-from-module) |
| 別プロセス `claude -p --resume <sid> --fork-session --no-session-persistence` で fork する | transcript から再構築した会話が本体の送信内容と途中から異なり、長いセッションで prompt cache が外れる (Context)。別プロセスと起動コマンドも必要になる |
| `$.model.fork` で回答を得る | tool を使えず、btw で細かい修正を頼む用途を満たせない |
| 本体のセッションに質問を送り、回答後に transcript から消す | transcript は Claude Code の所有物であり ccmsg が書き換えない。本体の次 request の文脈も変わる |
| 完了通知を `prompt.submit` hook で `{ drop }` する | transcript と画面に「Prompt dropped by a hook」の行が残り、task も未完了扱いで残る (findings 2026-11-23 §3) |
| `/compact`・`/clear` 直後も fork を起動する | 指示の後ろに attachment が付いて指示を見失う場合があり、cache も作り直す (Context) |
| fork 内の `comment_reply` を settings の `permissions.deny` で止める | fork は本体の権限を継承するため、本体側からも `comment_reply` が使えなくなる |
| 回答を質問したタブのみに保持する (ブラウザ storage / メモリ) | kawaz の指示に反し、別デバイスで同じセッションを開いた時に表示できない |

## Consequences

- **protocol**: sidecar op `fork.ask` / `fork.stop` とその結果型、`FORK_DESCRIPTION`、`BTW_PROMPT_PREFIX` / `btwPrompt`、`SDK_ENTRYPOINTS` / `isInteractiveEntrypoint`。btw の記録と op は [DR-0062](./DR-0062-comments.md) の Consequences を参照
- **module**: `fork-ask.ts` の待ち合わせと `agent.report` / `turn.complete` / `turn.step` / `session.compact` / `command.run` hook、`comment_reply` の拒否、subagent 一覧からの除外
- **daemon**: `btw-fork.ts` (run 選択・`fork.stop`・タイムアウト・失敗文)、`btw.ts` (回答レコードの model / effort・アンカー・終了記録とログ出力)、agent ツリーからの除外
- **webui**: SESSIONS の `Non-interactive` fold。TL の `tools-used` 行を描画しない
- btw 1 回ごとに model request が 1 回以上走りコストが発生する (ただし prompt cache は本体のものを読む)
- fork は本体の権限のままファイルを書き換えうる。書き換え内容は本体の会話に載らないため、本体は次にファイルを読むまで変更を知らない
- btw の fork には Claude Code 2.1.330 以降が必要 (`$.agent.spawn` の fork と `agent.report`)。それ以前のバージョンでは `agent.report` を hook する ccmsg module ごと読み込まれない (2.1.321・2.1.325〜2.1.328 の `claude plugin test` で `hooks module did not load: "agent.report" is not an event`、2026-11-23)。plugin の `engines` は追加しない (git URL からの install 経路でしか効かないため)
- 自前の起動コマンドが `print` 等の claude print オプション field を受ける形になっていても、daemon はそれらを起動入力に含めないため害は無い
- 「持たない」制約を守る試験の観点:
  - `fork.ask` が起動する fork は `subagentType: "fork"` で、前置き付き全文を prompt にし、effort を渡さない
  - 自身が起動した fork の `agent.report` のみを consume し、他の subagent 通知は本体へ流す
  - btw の fork からの `comment_reply` は daemon に送らず拒否する
  - `/compact` と `/clear` の後、本体の次の `turn.step` まで fork を起動しない
  - btw の fork は facts の subagent 一覧にも daemon の agent ツリーにも出ない
  - キャンセルとタイムアウトで `fork.stop` が同じ run へ送られる
  - `fork.ask` 非対応の module や module の無いセッションの btw は、原因と次のアクションを文に含む `failed` になる
  - `entrypoint` が `sdk-cli` の行は owner ツリーにも Errors / Waiting にも出ない

## 関連

- [DR-0062](./DR-0062-comments.md) §14 — btw の記録・保存・配信・UI
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) — hooks module と sidecar
- [DR-0041](./DR-0041-request-model-effort-override.md) — セッション通しの上書き (effort の読み方)
- [DR-0043](./DR-0043-sidebar-folds-and-globals.md) §10、§12 — SESSIONS ツリーと Errors / Waiting
- [findings 2026-11-23-btw-via-agent-fork](../findings/2026-11-23-btw-via-agent-fork.md) — mod から起動する fork の実測
