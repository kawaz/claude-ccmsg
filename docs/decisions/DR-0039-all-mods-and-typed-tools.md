# DR-0039: classic hook を全廃して hooks module 1 本に寄せ、エージェントが使う ccmsg の口を typed tool にする

- Status: Accepted (2026-10-15) — ✅ 実装済み (段 1〜6: API error を transcript の行に一本化、classic hook の全廃、typed tool `send` / `say` / `peers` と skill、最初の turn の前の案内、webui から走行中の subagent への直送、旧 op `message_send` / `address_send` と CLI の `post` / `reply` / `peers --addresses` の削除、§9 の subscribe の廃止と知らせの注入、§3 の `agent_id` 付きの送信の `$.session.send` への切り替え (2026-11-11)、§10 の teammate の待機通知への注記 (2026-11-26))。§3 の tool `launch` の状態は [DR-0018](./DR-0018-session-launcher.md) が持つ
- Date: 2026-10-15

## Context

エージェントが ccmsg を使う口は 2 種類あり、どちらも入出力に型が無い。

- **CLI**: `ccmsg post <sid>` / `ccmsg reply <mid> --to <sid>` (op `message_send`、[DR-0036](./DR-0036-retire-rooms-for-p2p.md) §1)、`ccmsg peers`、`ccmsg say`。エージェントは本文を引数として書くので、クォートの有無で本文の切れ目がぶれ (DR-0036 §1 は本文をクォートしない書き方に合わせて語を連結する規則を持つ)、長い本文は truncate の回避が要り、送るたびにコマンド実行の 1 アクションが要る。CLI はエージェントがセッションへメッセージを入れる口として誰でも叩ける
- **SendMessage の横取り** ([findings 2026-10-09-sendmessage-hook-for-ccmsg-addresses](../findings/2026-10-09-sendmessage-hook-for-ccmsg-addresses.md)): `to` が `ccmsg:` で始まる SendMessage を module の `session.send` hook が受け、daemon が宛先を解決して peer 注入する。宛先の綴り (`ccmsg:<sid>` / `ccmsg:<sid>.<pid>` / `ccmsg:path:<dir>`) という規約を利用者に覚えさせ、model が読む結果の文面は harness が決め (本来の SendMessage の成功の文面と揃わず、`to` が 1 つなので結果も 1 値)、hook が throw すると harness が宛先を agent 名として探す (同 findings の「判明した事実」)。エージェント向けの案内は CLI の help にしか無い (issue `2026-10-13-agent-guidance-for-ccmsg-addresses`)

plugin と Claude Code のつながりも 2 本ある。

- **command hook**: hooks.json の SessionStart (matcher `startup|resume|clear|compact`) が `hooks/session-start.ts` を起こし、state file (transcript_path / cwd / repo / ws / repo_root / branch) を書いて `daemon start` を detached で起こす
- **hooks module** (`composer-fill.bundle.js`): engine event (`session.start` / `session.end` / `session.measure` / `turn.start` / `turn.complete` / `prompt.submit` / `session.send`) と、classic event 5 つ (`classic.SessionStart` / `classic.Stop` / `classic.StopFailure` / `classic.PostModelSwitch` / `classic.UserPromptSubmit`) を hook する ([findings 2026-10-15-mods-reference-opportunities](../findings/2026-10-15-mods-reference-opportunities.md) の「ccmsg が今使っている Mods の機能」)

2 本の経路は読み込まれる条件が違う (module が読まれず command hook だけが走るセッションの集合は未検証、同 findings の B5「全廃の障害と前提」)。加えて、組織が管理する機械 (managed settings のある機械、Team / Enterprise の組織) では built-in の `sec-default` が user tier の `classic.*` hook を飛ばすと、rules リポの reference `claude-mods/overview` の `sec-default` 節と context-notify の DR-0003 (`claude plugin validate` の注記の文面) が記録している。そこでは ccmsg が classic で取っている `/clear` 後のサイドカーの起こし直し、`prompt.send` の受け付けの確認 ([DR-0035](./DR-0035-user-input-via-composer-fill.md) §5)、effort、API error の分類、モデル切替の追従が働かない (同 findings の「食い違い 1」。ccmsg では未検証で、kawaz の各 config home が該当するかも未確認)。

Claude Code 2.1.299 の実機で、classic を使わずに同じことができる口を確かめた。

- classic.SessionStart の各 source に当たる mods の event と、`$.state` と module の生死 ([findings 2026-10-15-mods-event-matrix-startup-resume-clear-compact](../findings/2026-10-15-mods-event-matrix-startup-resume-clear-compact.md) の「classic.SessionStart の各 source と mods の event」「`$.state` と module の生死」)
- 最初の turn の前に model へ文脈を入れる口ごとの到達 (同 findings の「最初の turn の前の注入: 口ごとの到達」)
- `$.tool.register` で登録した tool が対話・`-p`・subagent の request に載り、model の呼び出しが `tool.call` の handler に届くこと (同 findings の「`$.tool.register` の可視範囲と typed call」の「結論」)
- `agentId` 付きの `$.session.append` が走行中の subagent の次の request にだけ載ること (同 findings の「`agentId` 付きの `$.session.append` で走行中の subagent に文脈を入れる」)
- 本 DR の前提 (`/clear`・`/resume`・`/model` の拾い方、busy 中の入力、`daemon start`、tool の登録の寿命と結果の形、API error の行、handler の待ち、自動 compact の後の案内) (同 findings の「DR-0039 の前提の probe」。結果は「前提の確認」の節)

kawaz 2026-10-15 の方針: エージェントに使わせる口は CLI でなく `$.tool.register` の typed tool にし、宛先は部分指定で解決して config dir 跨ぎは裏で行い、`ccmsg:` 接頭辞のような規約を利用者に課さない。say も typed tool にする。CLI はエージェントがメッセージを入れる口を持たない。classic hook は残さず全部 mods に寄せる。module の無いセッション向けのフォールバック経路は作らない。

## Decision

### 1. classic hook を全廃し、plugin の経路を hooks module 1 本にする

- hooks.json は `{ "modules": [...] }` だけにする。command hook の SessionStart (`hooks/session-start.ts`) と、module 内の `classic.*` の hook はすべて削る
- 今 classic で行っていることは、§2 の対応表の mods の event で行う
- module は関心ごとのファイルに分ける: `session-lifecycle` (composer の有無、session id とその世代、state file)、`module-pipe` (daemon と繋ぐ中継プロセスと、それを通るやりとり、[DR-0071](./DR-0071-module-pipe-connection.md))、`daemon-requests` (daemon からの依頼の振り分け)、`session-facts` (main thread の model / effort / window / turn)、`subagents` (走行中の subagent、`agent.append` と `agent.send`)、`prompt-send` (webui の入力の fill と受け付け、下書きの復元)、`guidance` (§5 の案内)、`tools` (§3 の tool)。下に engine の型 (`engine`)、facts とその送信 (`facts`) を置き、エントリ `hooks/register.ts` は `bus` と tool の登録を呼ぶだけ
- engine への登録は `bus` が観測する event ごとに matcher なしの 1 本だけ持ち、その event を見る関心の処理を書いた順に呼ぶ。各関心は入力を自分のスキーマで読み、どの入力が自分に関わるか (`/clear` と `/resume`、`/model`、subagent の turn、composer からの prompt) を読んだ後に判定する。失敗 (読めない入力、処理の throw) はその関心だけを log して外し、他の関心の処理は止めない。engine は同じ event を matcher なしで 2 回登録する module を読み込まず、登録を分けても内側の hook の throw で外側の hook の後の部分が走らない (2.1.308、[findings 2026-10-23-mods-duplicate-on-and-nesting](../findings/2026-10-23-mods-duplicate-on-and-nesting.md))。`{}` の matcher で関心ごとに登録する形は、engine が `{}` を matcher なしと同じに扱った時点で module ごと読み込まれなくなるので使わない。engine の matcher は、同じ event に 1 本しか無い tool.call (tool ごと) だけに使う
- 組織が管理する機械で飛ばされる user tier の hook (`classic.*` の他に `prompt.context` / `prompt.attachment` / `session.compact` 等、reference `claude-mods/overview` の `sec-default` 節の表) を、ccmsg の機能が成り立つための前提に使わない。`session.compact` だけは §5 の案内の足し直しに使い、飛ばされた時に失うものを Consequences に書く

### 2. classic の各口の置き換え

| 今の口 | 用途 | mods での拾い方 | 根拠 |
|---|---|---|---|
| command hook SessionStart `startup` / `resume` (`--resume` / `--continue`) | state file の書き出しと `daemon start` | `session.start` の after から `$.process.run` で `bin/ccmsg sidecar begin` を呼び、state file を書いて daemon を起こす。cwd は `$.session.root()`、`repo_root` / `branch` は begin が bump-semver で引く | `session.start` は startup・resume・continue のどれでも起きる (event-matrix 実測、対話と `-p`)。hot reload でも起きるので冪等にする (同実測)。最初の `session.start` は await されるので、起動を待たせない形にする。CLI と同じ形 (stdio ignore、`detached`) で子を起こすスクリプトに対し、`$.process.run` は 25〜26 ms で返り子は生き残った (probe 2/2)。実物の `ccmsg sidecar begin` の所要は daemon が無い時 0.38 s、いる時 0.28 s で、module は待たずに走らせる (「前提の確認」の「実装時に確認したこと」) |
| 同 `clear`、module の `classic.SessionStart (clear)` | 新しい sid でサイドカーを起こし直し、事実を読み直し、turn を idle にし、新しい sid の state file を書く | `session.end` (`reason: 'clear'`) で旧 id の世代を進め、`command.run` を `{ command: 'clear' }` で hook して `await next(e)` の後に `$.session.id()` を読み直し、新しい sid の state file を `$.process.run` で書く | `command.run` の `next(e)` が resolve するのは新しい session の `classic.SessionStart (clear)` の dispatch の後 (event-matrix 実測 2/2)。その後で読んだ `$.session.id()` は新しい id だった (probe 2/2) |
| セッション内の `/resume` | 同上 | `command.run` を `{ command: 'resume' }` で hook し、after で `$.session.id()` を読み直して同じことをする。`session.end` (`reason: 'resume'`) で旧 id の世代を進める | `command.run (resume)` → `session.end (resume、旧 id)` → `classic.SessionStart (resume)` の後に after が resolve し、`$.session.id()` は再開した id。`session.start` は起きない (probe 2/2) |
| 同 `compact`、module の `classic.SessionStart (compact)` | state file の書き直しと model / window の読み直し | 事実の読み直しはしない (§5 の印を置く `session.compact` の hook だけを持つ) | session id は変わらない (event-matrix 実測)。compaction で変わるのは使用量だけで次の `session.measure` で取り直せる、というのは B5 の表の読みで、compaction の後の使用量の再取得は未観測 |
| `classic.Stop` の `effort.level` | 本体の turn の effort | `turn.step` を `async function*` と `yield* next(e)` で hook し、`e.agentId === undefined` の request の `e.effort` を取る (context-notify の `turn.step` の hook と同じ形、B17) | 実測 (mods-vs-transcript findings、context-notify DR-0003)。request の時点で分かるので今より早い。effort 非対応のモデルでは key が無い |
| `classic.PostModelSwitch` | 切替直後の model と window の読み直し | `command.run` を `{ command: 'model' }` で hook し、after で `$.session.model()` と `$.session.usage().context.window` を読み直す。request ごとの値は `turn.step` の `e.model` でも取れる | `/model` は picker (既定として保存・この session だけ) でも引数付きでも `command.run (model)` を通り、after は `classic.PostModelSwitch` の後に resolve した (probe 4/4、うち切替あり 2)。`config.set` (key `model`) は既定として保存する時しか起きないので使わない |
| `classic.UserPromptSubmit` | `prompt.send` の受け付け (DR-0035 §5 の成功の時点) | `prompt.submit` の hook で `origin.kind === 'composer'` と fill した文の一致を見て、`next(e)` が resolve し結果が `{ drop }` でない時点を受け付けとする。書きかけの復元は今も同じ event でしている | idle では `prompt.submit` が `classic.UserPromptSubmit` より先に起きる (event-matrix の event 列)。busy 中 (tool の実行中) の Enter でも `prompt.submit` は Enter の時点で起き、`next(e)` は 9〜15 ms で resolve した。queue された prompt は別の turn にならず、実行中の turn の次の request に入った (probe 2/2)。model が応答を stream している最中の Enter でも `prompt.submit` は Enter の時点で起きて受け付けになり、queue された prompt はその turn の終わった後の別の turn に入った (「前提の確認」の「実装時に確認したこと」) |
| `classic.StopFailure` の `error` / `last_assistant_message` | API error の分類と表示文 | daemon が transcript の API error の行 (`isApiErrorMessage`) から、表示文と分類を読む。module のあるセッションも同じ経路にし、module は API error を事実として送らない。分類は行の `error` 欄 (`authentication_failed` / `invalid_request` / `unknown` 等) を読む (分類は残す、kawaz 2026-10-15) | mods では表示文しか取れない。API error の行は `$.session.append` の door `response` (`origin: { kind: 'model', model: '<synthetic>' }`) で通り表示文を持つが、分類は `e` に無く、`turn.complete` は `reason: 'error'` だけを持つ。順序は `session.append (response)` → `classic.StopFailure` → `turn.complete` → `session.append (notice)` (probe、529 / 500 / 400 / 429)。daemon の今の transcript の読み (`classifyApiErrorRow`) が導くのも表示文だけで、表示文から分類を導く処理は無い (分類は今 `classic.StopFailure` からだけ来ている)。transcript の行は `error` 欄を持つ (実 transcript で確認) ので、分類を残すにはこの欄を読む。module の表示文と transcript の分類を突き合わせて 1 つの事実にすると経路が 2 本になるので、行 1 つから両方を読む。要る事実のために既にある経路を使うもので、§7 の言うフォールバックではない。行の `error` 欄の語彙は `classic.StopFailure` の分類に含まれ、`kind` は open な文字列のまま読む。retry が有効な時は、retry が尽きた時に最後の error の行を 1 本だけ書く (「前提の確認」の「実装時に確認したこと」) |

- `turn.*` / `turn.step` は subagent の loop でも起きるので、本体の事実は `agentId` の無いものに絞る
- transcript path を返す `$` は無い。daemon が sid から解決する今の経路 (`resolvePendingTranscripts`) を使う (Consequences)

### 3. エージェントが使う ccmsg の口は typed tool にする

module が `session.start` で `$.tool.register` により tool を登録し、`tool.call` の handler で答える。登録した tool は対話・`-p`・subagent の request の `tools` に載り、handler では呼び手の session id (`$.session.id()`、subagent からの呼び出しでも本体の id)、cwd (`$.session.cwd()`)、subagent なら `e.agentId` が取れる (event-matrix の `$.tool.register` の「結論」)。

- **セッション間の送信**: 入力は宛先の `session_id` と本文 (`{ session_id, text }`)。daemon がその id の生きているセッションを探し、config dir が違うセッションにも peer 注入 ([DR-0034](./DR-0034-peer-socket-injection.md)) で届ける。config dir を跨ぐことを利用者に意識させず、宛先の綴りの規約 (`ccmsg:` 接頭辞) を持たない。宛先を `session_id` 1 つにするのは、届く相手を `peers` で見てから送るため (kawaz 2026-11-11、[findings 2026-11-11-peers-tool-usage](../findings/2026-11-11-peers-tool-usage.md))。ディレクトリや名前で宛てると、送る時に誰に届くかが見えない
  - daemon の op は `send_message` (宛先の候補は `peer_list`) で、module は daemon の `POST /op` ([DR-0046](./DR-0046-module-op-over-http.md)) で頼む。wire の op の名は本家の SendMessage / user prompt / user message と対照させ、composer を通る本物の prompt (`user_prompt`、DR-0035 §1) と文脈を足すだけの message (`user_message`、§6) の違いを名前で表す (kawaz 2026-10-18)
  - `send` の入力に `agent_id?` を足し、指定した時は宛先のセッションの subagent / teammate `agent_id` に届ける。目的は、親でないセッションからその agent に確実に話しかけられること: 相手が走行中でも、待機中でも、turn の最後の応答の最中でも、終わっていても、届いて読まれる。今の turn への割り込みはこの用途では要らない (kawaz 2026-11-11)。用途は、組み込みの SendMessage が使えない時に人の意思で agent に届ける道で、`send` の description には「subagent への連絡は通常 SendMessage、`agent_id` は SendMessage が使えない時」と書く (kawaz 2026-10-18)
    - 経路: daemon がそのセッションの module に依頼 `agent.send` (`{ agentId, from, text }`) を渡し、module が `$.session.send({ to: { agentId }, text })` で送る。§6 の `agent.append` (`$.session.append`) は loop が走っていない agent (待機中の teammate、終わった subagent) を断り、最後の応答の最中に足すと成功を返しても読まれないことがあるので、この用途には使わない。`send` は待機中の teammate を起こし、終わった subagent を transcript から resume し、走行中の subagent には今の turn の次の request で、走行中の teammate には今の turn の後の新しい turn で読まれる ([findings 2026-11-10-session-append-vs-send](../findings/2026-11-10-session-append-vs-send.md))
    - 本文の頭に送り主の分かる印 `ccmsg:<送り主の session_id> から:` を付ける (§6 の人の印と対称)。受け手には engine の封筒 (subagent には「The coordinator sent a message while you were working」、teammate には `<teammate-message teammate_id="team-lead">`) が付き、送り主は親に見え、plugin 名も model の読む文に出ないので、本当の送り主を示すのはこの印だけになる (同 findings、印はどの封筒でも残った)。teammate 宛てでは印の行が封筒の `summary` にもなる。受け手がこの封筒に SendMessage で返すと親に届き、本当の送り主には戻らないので、skill に「本文が `ccmsg:<session_id> から:` で始まる親からの文には ccmsg の `send` で返す」と書く。`send` で起きた agent は turn の終わりに親を起こす (idle_notification / task-notification)。この代償は受け入れる (kawaz 2026-11-11)
    - 宛先は agent で送り主のセッションそのものではないので、送り主自身のセッションも宛先から除かない
    - 複数の run: daemon はそのセッションの生きている run に順に聞き、届いたと答えた run で止める (2 重に届けない)。`no_agent` (その run の Claude Code がその id の transcript を持たない) なら何も届いていないので次の run に聞く。`refused` (id は分かったが届けなかった) はその run の agent なので止める。答えが無い (期限 5 秒) か `agent.send` の result の形でない答えは、届いたかもしれないので止めて `unconfirmed`
    - 古い module: `agent.send` を知らない module (この変更より前の plugin で起動したセッション) は知らない op の行を答えずに捨てるので、その宛先は期限で `unconfirmed` になる ([DR-0047](./DR-0047-session-rename-via-command-run.md) §3 の `session.rename` と同じ扱い)。版の比較や能力の名乗りで分岐するガードも、古い module に `agent.append` で送る後方互換の経路も作らない。古い module のセッションは webui の Status と状態行が黄色になり、人が再起動する
    - 結果は宛先ごとに `delivered` / `unconfirmed` / `not_delivered` (`no_agent`・`no_module`・`refused`・`session_changed`・`ended`) で、他の宛先と同じ文面で返す。`delivered` は agent の受信箱に入ったことで、読まれたことではない。`no_agent` は「そのセッションにその agent_id の subagent / teammate が居ない (agent_id の誤りか、別のセッションの agent)。agent_id と宛先のセッションを確かめて送り直す」と model に返す。Claude Code の届かなかった理由の原文 (`Agent "<id>" could not be resumed: No transcript found ...` 等) は daemon.log にだけ残し、model には見せない (長く、`team-lead` 経由で返せという SendMessage 向けの助言を含み、ccmsg の送り主には当てはまらないため)
    - daemon 自身が subagent の `launch` の結果を知らせる時 (DR-0018 §3.7、印は `ccmsg:daemon から:`) も同じ経路を通る。ccmsg からセッションの中の agent へ届ける口を 2 本持たないためで、tool の「結果は終わった時にこの会話に届く」という約束も、その subagent が turn を終えていれば resume して届けることで守れる。代償として、resume された subagent の turn の終わりに親のセッションへ task-notification が行く
  - 面 (config dir) で絞らない。一覧 (`peers`) と送信 (`send`) は同じ解決元で、daemon が検出した config dir と hello で名乗られた config dir の全部のセッションを対象にする (kawaz 2026-10-18)
  - 1 回の送信が届くのは宛先の 1 セッションだけ。そのセッションの生きている run (プロセス) が複数あれば全部に書き、どれかが受け取れば届いたとする。複数のセッションに送るなら、`peers` で引いた `session_id` ごとに送る
  - 宛先が送り主自身なら送らず、理由 (`self`) を返す
  - 結果は「届いた / 届かなかった理由 / 届いたか確かめられなかった」(DR-0036 §1 の区別) を model が読める文で返す。送り直しで二重に届くのを避けるため、確かめられなかった時はそう示す
  - `send` に宛先を選ぶほかの field (`cwd` / `name` / `pid` / `cwd_prefix`) を書いた呼び出しは、落として `session_id` だけで送ることをせず、何もせずに断る。`peers` に `cwd_prefix` 以外の field (`cwd` / `name` / `send` の field) を書いた呼び出しも、落として全セッションを返すことをせず断る
- **人への知らせ**: say を tool にし、これをエージェントが人に知らせる口の正とする。発声・webui の 🔔・既読は [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) が定める
- **宛先の候補**: 相手を探す口 (今の `ccmsg peers` の役割) も、エージェントが使う口なので tool にする
- **セッションの起動**: 別のセッションを起動する口も tool `launch` にする。入力 (claude のオプション名を field にした 1 つの object)、権限 (session role から起動できる)、結果の形、description は [DR-0018](./DR-0018-session-launcher.md) §3 が正本で、登録の形と handler の流儀はこの節に従う (kawaz 2026-10-25)
- **許可の依頼**: auto mode の classifier に止められたエージェントが人に許可を求める口も tool `permit` にする。入力、経路、記録、webui のバブルは [DR-0040](./DR-0040-permit-request-tool.md) が正本で、登録の形と handler の流儀はこの節に従う (kawaz 2026-10-25)
- **名前と引数**: tool は `send` / `say` / `peers` / `launch` / `permit` / `comment_reply` の 6 つ (model からは `mcp__<plugin>__<name>` で見え、plugin 名が接頭辞になるので tool 名に `ccmsg_` は付けない)。`launch` は [DR-0018](./DR-0018-session-launcher.md) §3.7、`permit` は [DR-0040](./DR-0040-permit-request-tool.md)、`comment_reply` は [DR-0062](./DR-0062-comments.md) §5 が入力・description・field の説明の正本で、この項は `send` / `say` / `peers` の形を定める。`send` の引数は `{ session_id, agent_id?, text }`、`say` は `{ text }`、`peers` は `{ cwd_prefix? }` (kawaz 2026-11-11)。`peers` の `cwd_prefix` は前方一致 (realpath 同士、そのディレクトリ自身も含む) で、リポの全 worktree や面全体を 1 回で引ける (kawaz 2026-10-25)。`peers` の結果は 1 セッション 1 行で、`session_id` (`send` にそのまま書く)、見分ける手がかりの `name` と `cwd` (realpath)、送れない時 (hooks module が無い) の注記を載せる。description と input schema の形は下の「mods の tool の作り方」に従い、description は各 tool の使い方を持つ (文面は `hooks/tool-descriptions.ts`)。field の説明は `send` の `agent_id` (`subagent / teammate の id`) と `say` の `text` (`日本語`。読み上げられる文は日本語で書く、kawaz 2026-11-06) だけ
- **skill**: plugin に ccmsg の skill (SKILL.md) を足す。skill は tool をフルネーム (`mcp__ccmsg-v1__send` 等) で列挙して 1 行ずつ使い所を書き、使い方は各 tool の description にあると書く。本文に持つのは tool を呼ぶ前に読む決まりだけ: 届いた封筒への返し方 (`from` が `ccmsg:` で始まる相手には送信の tool の `session_id` にその id を渡す) と返信しない知らせ (自分の session id、`ccmsg:daemon`、本文 `.` だけの文)、subagent / teammate の時の `ccmsg:<session_id> から:` の印の読み方、コメントの JSON の行の読み方と `comment_reply` での返し方、図の書き方 (kawaz 2026-11-26、2026-11-30)。tool の使い方の正本は tool の description に置き、§5 の注入文には置かない
- **登録の形**: tool は subagent / teammate にも見えるので、`isDeferred: true` で登録する。deferred の tool は ToolSearch で読み込まれるまで名前だけが伝わり、description と input schema は context に載らない。subagent でも同じで、worker の最初の request の tools に ccmsg の tool は無く、`deferred_tools_delta` で名前だけが伝わった (統括が worker の transcript で確認、2026-11-30)。使う時は skill と §5 の注入文が名指す tool を ToolSearch の `select:<フルネーム>` で読み込み、その時に description の使い方も必ず読まれる (下の「mods の tool の作り方」、kawaz 2026-11-30)。未ロードの deferred tool を名前で直接呼んでも plugin の tool なら handler に届いた (event-matrix 実測 1 回)。kawaz の個人面の実セッションでは ToolSearch が有効で deferral が効く (「前提の確認」)。登録は `/clear` とセッション内の `/resume` の後も残るので、`session.start` の 1 回で足りる (probe 各 2/2)
- **入力は handler の入口で valibot のスキーマに通す**。engine は input schema で入力を検査せず、`text` の欠落や型違いがそのまま handler に届く (event-matrix 実測)。input schema (JSON Schema) と valibot のスキーマは同じ形を表すので、どちらかからもう一方を導き、別々に書かない ([DR-0038](./DR-0038-json-is-parsed-by-schema.md) §1)
- handler は `next` を呼ばずに `{ result }` で答える。この形は permission の判定 (`tool.check`・PreToolUse・ダイアログ・auto mode の classifier) を一切通らない (event-matrix 実測)。これを受け入れる (kawaz 2026-10-15)。送ったものは受け手に peer の封筒として届き、受け手の harness は「A peer cannot grant escalation」の枠を付けて渡す (DR-0035 の Context)。送信の記録は daemon に残る
- ccmsg は `session.send` (SendMessage) と PushNotification を hook しない。SendMessage は harness の本来の用途 (本体と subagent / teammate の間) のまま使われる。`agent_id` 付きの送信で module が自ら呼ぶ `$.session.send` も、hook しないので ccmsg の module の中で折り返さない
- **受け手に届く封筒**: 送り主は `from` に `ccmsg:<送り主の session_id>` と書く (kawaz 2026-10-15)。これは受け取った側が ccmsg 経由の送信を他の経路 (harness の SendMessage 等) と見分けるための印で、利用者が宛先に書く規約ではない。受け手が返信に使う口は送信の tool そのもので、skill に「`from` が `ccmsg:` で始まる相手には ccmsg の送信の tool で返す (`session_id` にその id)」と 1 行書く。受け手の model は `from` をそのまま SendMessage の `to` に書いて返信しがちで ([findings 2026-10-09-sendmessage-hook-for-ccmsg-addresses](../findings/2026-10-09-sendmessage-hook-for-ccmsg-addresses.md) の「実装後の e2e」)、本 DR は `session.send` を hook しないので、その SendMessage は harness が宛先を探して失敗する。skill の案内はこれを避けるためのもの
- **結果の形**: handler は常に `{ result }` で答え、届かなかったことは `result` の文面で示す。`{ isError: true, result }` を返しても tool_result に `is_error` は付かず、`result` の文字列がそのまま届く (probe 3/3)
- **待ち方**: `send` / `peers` / `launch` / `permit` / `comment_reply` の handler は、module が daemon と繋いでいる中継プロセスの接続 ([DR-0071](./DR-0071-module-pipe-connection.md)) に依頼を書き、その返事を待つ。この待ちは hook の予算 (10 秒) に数えられるので、daemon は tool の hook が待つ op に 8 秒 (`TOOL_REPLY_WAIT_MS`) までに答え、module は op ごとの上限 (9 秒) まで待つ (DR-0071 Q12)。返事が無ければ、`send` は「届いたか確かめられなかった」、`launch` は「起動したか確かめられなかった」、`permit` は「許可依頼が出たか確かめられなかった」で返す。`$.clock.sleep` 等の時計の待ちも予算に数えられ、10 秒を超えると hook が飛ばされて core に落ち、許可ダイアログが出て `no tool.call hook answered` のエラーになる (probe)。handler の中で時計の待ちを使わない。途中で終わった送信が届いたかは model に返らず、daemon の送信の記録が正になる
- `-p` / SDK のセッションと codex は、kawaz 2026-10-09 の判断 (`-p` で別セッションとやりとりするユースケースはほとんど無い) に従い対象外にする。tool は対話のセッション (composer を持つセッション) にだけ登録し、`-p` / SDK のセッションには登録しない

#### mods の tool の作り方

mods で tool を作る時の規約 (kawaz 2026-10-25、2026-11-26、2026-11-30)。ccmsg の tool は汎用ツールではなく、型と制御性 (入力を valibot で読む、結果を文で返す、permission を通らない) のために MCP tool にしているだけで、model に見つけてもらう必要が無い (発見性はゼロでよい)。tool は deferred で登録し、description と input schema は ToolSearch で読み込まれた後の request にだけ載る。使わない tool の説明は context に載らず、使う tool の説明は読み込む時に必ず読まれる。

- **description**: tool の使い方・field の決まり・結果の読み方・注意の正本にする (kawaz 2026-11-26、2026-11-30)。入力の例、field の組み合わせ、結果の文ごとの次の行動、使わない場面を、その tool を読み込んだエージェントがそれだけで呼べるように書く。言葉は skill と tool の結果の文に揃えて日本語にする。文面は `hooks/tool-descriptions.ts` に置く
- **skill**: tool 名の列挙と 1 行の使い所と、tool を呼ぶ前に読む決まり (届いた封筒・印の文の読み方と返し方、コメントの行の読み方と返し方、図の書き方) だけを持つ。tool の使い方は書かず、各 tool の description にあると書く。skill の description (常に context に載る) は、tool の名前と読む場面と、コメントの行が届いた時の返し方の 1 文を持つ ([DR-0062](./DR-0062-comments.md) §5)
- **field の description**: field 名で中身が分かるもの (`cwd` / `model` / `text` 等) には付けない。名前だけでは中身が決まらないもの (`resume` が session id であること等) にだけ、数語で付ける。field の決まり (書き方、長さ、組み合わせ) は tool の description に書く
- **input schema の型**: 各 field の型 (`string` / `boolean` / `integer`) と enum の値、`required`、短い description だけを見せる。object でない値のどれか 1 つの field (valibot の union) は、各候補を同じ形にして field の中の `anyOf` で見せる (候補の値と、それ以外の文字列も書けることを示す `launch` の `model`、DR-0018 §3.7)。top-level には `anyOf` / `oneOf` を置かない。schema はエージェントがコードでなく context で読むものなので strict さは多少軽んじてよく、model が読んで意味を持たないメタのキー (`$schema` / `$id` / `title` / `additionalProperties: false` 等) は出さない (知らない field を断るのは handler の valibot のスキーマ)。`minLength` / `pattern` / `format` / 範囲 / field の組み合わせ等の細則は書かない。細則は handler が入口で読む valibot のスキーマ (従来どおり厳密) が持ち、合わない入力は「<tool> の入力が形に合わないので何もしていない: <理由>」の短い文で返して model に書き直させる
- **導き方**: input schema は handler の valibot のスキーマから変換で導き、変換が細則のキーを落とす (`hooks/tool-input-schemas.ts` の `toolInputSchemaOf`)。手書きの別のスキーマを増やさない ([DR-0038](./DR-0038-json-is-parsed-by-schema.md) §1)
- 汎用ツールとして配る plugin の tool なら、tool 自体の説明は見つけてもらえる程度に持ってよい。input schema に「言わなくても分かる」細則を書かないのは同じ

### 4. CLI は人の口と module の transport の 2 面に縮める

- **人の口**: `daemon` / `status` / `stop` / `origins` 等、人が端末で使うもの
- **module の transport**: module が起こすもの。`sidecar begin` (`$.process.run`、セッションの開始と `/clear`・`/resume`) と、daemon との接続を持つ中継プロセス `sidecar pipe` (`$.process.open`、[DR-0071](./DR-0071-module-pipe-connection.md))。module と daemon のやりとり (tool の依頼、事実、会話の行、案内の URL、daemon からの依頼とその返事) はどれも中継プロセスの接続を通る
- セッション間の送信と宛先の候補は CLI のコマンドを持たない。tool `send` は §3 の宛先と本文を受けて宛先の結果を返す op `send_message`、tool `peers` は op `peer_list` を、module が中継プロセスの接続で daemon に頼む ([DR-0071](./DR-0071-module-pipe-connection.md))
- エージェントがメッセージを入れる口を CLI から削る: `ccmsg post` / `ccmsg reply` (op `message_send`)、`ccmsg peers` の `addresses` (宛先の綴り)
- `subscribe` を廃止し、`notify` の配送をセッションへの注入に付け替える (§9)
- サブコマンドごとの最終の振り分けは実装時に行い、判断の軸は「エージェントが呼ぶ口か」とする
- webui からの人の入力 (op `user_prompt`、user role、DR-0035 §1) は人の口なので変えない
- 例外: `ccmsg secret take <ID>` はエージェントが呼ぶ CLI として置く ([DR-0052](./DR-0052-secret-handoff-to-session.md) §10)。人が webui から渡した秘密の値を標準出力に書き、パイプで次のコマンドに渡す。値を tool の結果で返すと会話に入るので、パイプで受けるコマンドでなければ成り立たない

### 5. 最初の turn の前に、エージェント向けの案内を会話に入れる

- `prompt.submit` の before で、その会話に案内を入れた記録が無ければ `$.session.append` (`type: 'user'`) で案内を足して記録を置く (event-matrix の推奨 E)。記録は `$.store` (plugin の key-value の置き場。config dir の下のディスクにあり、セッション・resume・reload をまたいで残る) の `guided:<session id>` に持つ。`session.compact` の after で記録を「入れていない」に戻し、次の `prompt.submit` の before で足し直す (同 I)
- 記録は session id ごとなので、案内は会話に 1 回だけ足す。会話の id はプロセスより長く生きる (`--resume`、セッション内の `/resume`) ので、resume した会話には足し直さない。`/clear` は新しい id の会話を始めるので足す。hot reload では記録が残るので二重にならない。E の append は対話と `-p`、startup / resume / continue / `/clear` で次の request に載った (同 findings の実測)
- 記録の寿命は最後に使ってから 30 日。`session.start` の後に、寿命を過ぎた記録を掃く。案内の入っている会話では、記録が 1 日より古い時だけ prompt の時に時刻を書き直す。寿命を過ぎて resume した会話には、もう一度足す
- I は手動 compact (1 回) と自動 compact (probe 2/2) の後に足し直された。自動 compact はその turn の `turn.start` の後に起きるので、compaction 直後の request には案内が無く、次の turn の request から載る (1 turn 遅れる)
- `-p` (`session.start` の `isInteractive: false`) のセッションには案内を入れない。§3 で `-p` を送受信の対象外にしているため (E 自体は `-p` でも届く、event-matrix 実測)
- 案内には、webui を外から開く URL を `ccmsg_url: <url>` の 1 行で添える (エージェントが人を webui のセッションへ案内するリンクの先頭に使う、kawaz 2026-10-23)。値は案内を足す時に daemon の `POST /op` の `ping` で聞いた `webui_url` で ([DR-0046](./DR-0046-module-op-over-http.md))、daemon が信頼する proxy の Origin (`CCMSG_HTTP_ALLOW_ORIGIN`、tailscale serve の自動許可、`ccmsg origins add` の file の順) のうち loopback でない最初の http(s) のもの。HTTP の listener が無い時、該当が無い時、daemon に聞けない時は行を出さない
- 案内には、web UI が図と数式を描けること (言語を指定したコードブロックの色付け、`svg`・`mermaid` のコードブロック、`$…$` の数式) と、説明が分かりやすくなるなら応答でも md ファイルでも積極的に使って良いことを書く (kawaz 2026-11-24「せっかく使えるようにしたのに誰も活用しない」「あんまクドクド書かずに自主性に任せる感じで簡潔に」、文面は kawaz 2026-11-25)。図の書き方は skill の末尾にあるが、skill は封筒が届いた時などにしか読まれないので、使えること自体は案内で先に伝える。いつ使うかの列挙、描かれない場所の注意、skill への誘導は書かない
- 注入する案内は、tool の使い方が各 tool の description にあり ToolSearch で読み込むと読めることと、届いた封筒への返し方が skill (§3) にあることへの誘導に留め、tool の使い方そのものは書かない (kawaz 2026-11-30)。文面は `hooks/guidance.ts` の `GUIDANCE` に置く。DR-0035 §4 のとおり、サイドカーの socket path と依頼の形式は案内にも skill にも書かない

### 6. webui から走行中の subagent へ文脈を直送する

- webui から走行中の subagent に書いた文は、op `user_message` (user role) で daemon に届き、daemon が module の中継プロセスの接続で module に渡し、module が `$.session.append({ message: { type: 'user', ... }, agentId })` で足す。子の次の request で、直前の tool_result と同じ user message の後ろの text block として載り、本体の request には載らない (event-matrix の agentId 付き append の実測 5/5)。実 model では、subagent (`run_in_background` の指定の有無を問わず、この環境ではどちらも background で起きる) と in-process の teammate に届いた (findings 2026-10-18-subagents-teammate-vs-subagent、各 2/2 以上)。split pane (tmux / iTerm2) の teammate は別プロセス・別セッションの loop で、leader では `agentId` 付きの `turn.*` が起きず、append は `no running loop` で拒まれる (3/3)。観測の契機はどれも timer で、stream の途中、`-p` の子・workflow の agent、peer socket やサイドカーの依頼を契機にした append は未観測
- 足す本文の頭には「ユーザから (ccmsg 経由):」の印を付け、model が自分の task の外からの言葉として読めるようにする。入り口が webui かどうかは本質でないので、印は ccmsg に抽象化する (kawaz 2026-10-18)
- 人が走行中の subagent に文脈を足すこの経路は、今の turn への割り込みが目的なので `append` を使う。§3 の `send` に `agent_id` を渡したセッションからの送信は、止まっている agent にも届けるのが目的なので別の依頼 (`agent.send`、`$.session.send`) を通り、この経路を使わない。サイドカーの `agent.append` は人の入力だけを運び、送り主を持たない
- 既知の制約 ([findings 2026-11-10-session-append-vs-send](../findings/2026-11-10-session-append-vs-send.md)): `append` は待機中の agent (待機中の teammate、終わった subagent) に届かず `refused: no running loop` で断られる。agent が turn の最後の応答を stream している最中に足すと成功を返すがその turn では読まれず、in-process の teammate では後の turn でも読まれなかった (2/2)。webui はこの場合も足せたものとして入力欄を空にする
- module は `agentId` 付きの `turn.start` / `turn.complete` を畳んで、走行中の subagent の `agentId` の一覧をセッションの事実 (DR-0035 §3) の subagent の節として daemon に送る。webui は直送の宛先をこの一覧から選ぶ (transcript の `Agent` の結果からは子が今走っているかが分からないため)。宛先を選ぶのはセッションの入力欄 (FAB で開く composer、DR-0035 §1) のヘッダの select で、option は main と一覧の各 subagent で、ラベルは agent の名前だけ (Agent tool の spawn の `name`、agent tree から agentId で引き、引けなければ id。走っていない TL の agent も同じ)。一覧が無い (module が subagent について何も言わない) か空なら select は出さず、宛先は main だけ。Timeline が subagent の TL を出している間はその subagent を選んだ状態で開き、TL の agent が変わると選択もそれに戻る (人が選んだ宛先は TL の agent が変わるまで保つ)。TL の subagent が一覧に無い (終わった) 時もその option を足して選び、送れば下の「届かなかった (subagent が走っていない)」が出る。main 宛ては `user_prompt`、subagent 宛ては `user_message` で送り、subagent 宛ての間は足されるのが文脈であって権限ではない旨を入力欄の近くに出し、単発の effort (DR-0041 §6.3) は付けない。Status タブには直送の入力を置かない。これは findings 2026-10-15-mods-reference-opportunities の B1 (agent tree の生存判定を event にする) の一部を先に入れることになる。一覧に出るのは同じプロセスで回る loop (subagent と in-process の teammate) で、split pane の teammate は出ない。split pane の teammate は直送の宛先ではなく別セッションで、ccmsg でどう扱うかは issue split-pane-teammate-sessions で決める。`turn.*` の `agentId` は直送の宛先と同じ値 (同実測: `turn.*`・`$.agent.list()` の `id`・`tool.call` の `agentId`・`Agent` tool の結果の `agentId` はすべて一致)
- 終わった子と存在しない id への append は `refused: no running loop is <agentId>` で拒まれる (同実測)。module はこれを「届かなかった (subagent が走っていない)」として daemon に返し、webui に出す。文言では終わった子と存在しない id を区別できないので、区別して示さない
- これは会話への文脈の追加であって user prompt ではない (transcript では `isMeta` の user 行)。permission や classifier の判断を変える権限の付与には使わない (§8)。classifier がこの行をどう読むかは未検証
- 足した文は subagent の transcript にだけ残り、親のセッションの transcript には残らない。行は `isMeta`・`origin: { kind: "plugin", name: <plugin の名前> }`・text block 1 つの user 行で、同じ形の行は ccmsg 自身の案内 (§5) や他の plugin の注入にも使われるので、人の文と分かるのは本文の頭の印の行だけになる。印の文字列は protocol の `AGENT_APPEND_MARK` に置く。webui の TL は、印の行と改行で始まるこの行を人がセッションに打った prompt と同じユーザの発言 (`user-prompt`) として、fold に入れず同じ吹き出しに描き、吹き出しには印の後の本文だけを出す ([findings 2026-11-17-agent-send-not-shown-in-timeline](../findings/2026-11-17-agent-send-not-shown-in-timeline.md))。agent の TL は開いている間その agent の transcript を購読する (DR-0025 §4) ので、足した文の行は agent の jsonl に書かれた後に届き、送った直後に吹き出しとして出る
- 本体への人の入力は今までどおり composer への fill + Enter (DR-0035 §1) で、この経路は subagent 宛てに限る

### 7. module の無いセッションは no_module の 1 状態とし、フォールバック経路を作らない

- no_module の判定は DR-0035 §5 の `input_readiness` と同じ材料で行う: その sid を名乗って生きている run (module の中継プロセスの接続が名乗った run。前の版の module ではサイドカーの名乗り、[DR-0071](./DR-0071-module-pipe-connection.md) §5) が無ければ no_module。未 trust の workspace、safe mode、`--bare`、`disableAllHooks` / `allowManagedHooksOnly` / policy、`allowManagedModsOnly` で module が読まれないセッション、module を持たない古い plugin のセッション、module が中継プロセスを起こさない `-p` / SDK のセッション (DR-0071 §7) と `$.process.open` の無い Claude Code のセッション (DR-0071 §8) がこれに当たる
- no_module のセッションは ccmsg の機能 (送信・say・人の入力・受信) を持たない。そのために CLI での送信、PushNotification の利用、`ps` での探索、classic hook の併用といった別経路を作らない
- 送信の tool が宛先ごとに見る状態は `ready` (生きている run がある)、`no_module`、`session_changed` (その sid を名乗った run が今は別の sid で名乗っている、/clear・/resume)、`ended` (終了した)。語彙は DR-0035 §5 の `input_readiness` に揃える (端末の有無 `no_terminal` は peer 注入に関わらないので見ない)。`ready` 以外の宛先には送らず、その状態を理由として返す

### 8. やらないこと

- 同一セッションの中の SendMessage (本体と subagent / teammate の間) には触らない。typed tool はセッション間の送信・say・宛先の候補・セッションの起動に限る。同一セッションの中の連絡まで tool に寄せると、harness の SendMessage と経路が 2 本になる
- 同じ config home のセッション同士でも、セッション間の送信は送信の tool で行い、harness の SendMessage の名前での直接送信は案内しない (kawaz 2026-10-13 の裁定)
- §7 のフォールバック経路を作らない。経路が 2 本あると、どちらで届いたか・どちらが壊れているかの切り分けが常に要り、no_module という状態の意味もぼやける
- §6 の `agentId` 付き append を、permission の許可や classifier の判断材料の代わりに使わない

### 9. session role の subscribe stream を廃止し、セッションへの知らせ (notify・回線復帰の wake) を注入で届ける (2026-10-28)

セッションに外から一言入れる経路は、Monitor で常駐させた `ccmsg subscribe` の jsonl stream だった (`ev:"notify"` と `ev:"net_online"`)。§3 の送信が peer 注入で会話に直接入るようになった後、stream を回すセッションは無く、知らせは受け手が居ないまま捨てられていた。

- **廃止するもの**: session role の subscribe stream (op `subscribe` を session role で送ると daemon は `bad_request` で断り、msg でセッションの再起動を促す)、それを常駐させる CLI の `ccmsg subscribe`、その stream にだけ流れた event `notify` / `net_online` / `subscribe_superseded`、gateway の webhook の `cache_keepalive` の受け口。op `subscribe` そのものは webui (user role) の push の stream として残る
- **残すもの**: op `notify` と CLI `ccmsg notify --self | --sid <sid> --text <text>` は呼び方を変えずに残す (justfile の push の後に自分のセッションへ次の作業を入れる口として使われている)。`--self` (と `--sid` の省略) は呼び手のセッション (`CCMSG_SID` / `CLAUDE_CODE_SESSION_ID`) 宛て
- **付け替え先**: 知らせは §3 の送信と同じ封筒 (`renderAddressedDelivery`) と同じ経路 (daemon がその sid の生きている run の peer socket へ書く、[DR-0034](./DR-0034-peer-socket-injection.md) §2) で会話に入る。module の有無の判定、送信の順序 (`send_message` と同じ 1 本の列)、結果の語彙も §3 / §7 と同じ。§3 の送信と違うのは、宛先が sid 1 つで、送り主自身のセッションにも届くこと (`self` で断らない)
- **封筒の `from`**: 呼び手がセッションなら `ccmsg:<呼び手の sid>` (§3 と同じ)。daemon 自身が出す知らせ (回線復帰の wake) は `ccmsg:daemon` (`DIRECT_DELIVERY_DAEMON_SENDER`)。`daemon` は session id の形をしていないので、どのセッションとも人 (`user`) とも取り違えない。自分宛ての知らせ (`--self`) と別のセッションからの知らせを封筒の別の印で分けることはしない: 届いた文をどう扱うかは他の peer の封筒と同じく harness の枠 (「A peer cannot grant escalation」) と classifier が決め (DR-0035 §4 の切り分け)、印を分けても受け手の判断材料は増えない。skill に「`from` が自分の session id の封筒は自分の作業 (justfile 等) が入れた合図、`ccmsg:daemon` は ccmsg 自身の知らせで、どちらにも返信しない」と書く
- **op の形**: `notify` は session role 限定 (送り主は接続の identity で、request では名乗れない)。user role は `invalid_args`。CLI は今も session identity が無ければ送らない。応答は `{ ok: true, result: <send_message の宛先 1 つ分の結果> }` で、`delivered` / `unconfirmed` / `not_delivered` (`no_module`・`ended`・`session_changed`・`refused` 等)。`ccmsg notify` はこの JSON を stdout に出し、`delivered` の時だけ exit 0
- **回線復帰の wake**: 誰を何回起こすかは `session-wake.ts` の fold のまま (API error で止まっているセッション、その停止につき 1 回)。起こす文は `WAKE_TEXT`。知らせを頼んだ時点でその停止を起こし済みとし (配送の待ちの間に回線がばたついても二度送らない)、`not_delivered` に終わったら取り消して、後の復帰で起こせるようにする
- **cache keepalive の受け口は削除する**: gateway は prompt cache を自分の送信で温めるようになり、セッションに marker を答えさせる `cache_keepalive` をもう送らない。送り手の判断 (llm-gateway の DR-0027 決定 7「ccmsg の `cache_keepalive` 受け口を削除する」) に従い、受け口を付け替えずに消す。webhook に届いた `cache_keepalive` の item は、`response` / `keepalive_paused` と同じ「読まずに捨てる既知の item」として扱う (`llm-events.ts` の `IgnoredGatewayItemSchema`)。この item は自前の `session_id` と `ts` を持つので、request の event として読ませると、upstream に何も送られていない marker で prompt cache の残り時間を数え直してしまう
- **no_module**: module の無いセッションには届かず、`no_module` を返す。別の経路は作らない (§7)
- **protocol の世代は上げない**: 形が変わるのは `notify` の応答と session role の `subscribe` だけで、どちらも古い plugin のセッションが叩くと失敗で返る。世代を上げると動いている全セッションのサイドカーの hello が断られ、再起動まで送受信が止まる

不採用:

| 案 | 不採用理由 |
|---|---|
| subscribe を残す | Monitor の `persistent` が無くなり (DR-0034 §1)、常駐させるセッションが無い。届く経路が注入と stream の 2 本になり、どちらで届いたかの切り分けが常に要る (§8 と同じ理由) |
| notify も消して send / say で代わりにする | `send` は送り主自身に届かない (§3、`self`)。justfile から自分のセッションに次の作業を入れる用途は呼び手のセッションが宛先で、`send` に自分宛てを許すとエージェント向けの口の意味が変わる。say は人への知らせで、会話には入らない |
| 自分宛ての知らせを別の印 (`ccmsg:self` 等) にする | 受け手が見分けても扱いは変わらない (上の「封筒の `from`」)。webui の吹き出しは送り主の sid で描くので、実在しない送り主を増やすだけになる |

### 10. teammate の待機通知が main の会話に届いたら、1 文の注記を足す (2026-11-26)

teammate が turn を終えて待機するたびに、main の会話に待機通知 (`{"type":"idle_notification",...}`、teammate の最後の応答が `result` に載る) が届いて turn が始まる。main はそのたびに「前と同じ通知です。やることはありません」のような応答を返し、TL の雑音になっていた (kawaz 2026-11-26)。

- **足す文**: `続く待機通知に新しい中身が無く、人に伝えることも無ければ、応答の本文は nothing_to_reply の 1 語だけにする。` (文面は kawaz の承認 2026-11-26)。語は [DR-0062](./DR-0062-comments.md) §5 の「この応答の本文には、人に伝えることが無い」の 1 語で、webui の TL は本文がその 1 語の応答を畳む (DR-0062 §12)。文は `hooks/idle-note.ts` の `IDLE_NOTE` に置き、語は protocol の `NOTHING_TO_REPLY_TEXT` から組み立てる
- **足す口**: door が `note`・origin が `engine` の `session.append` の hook で、`next` の後に (行が会話に入ってから) `$.session.append` (`type: 'user'`) を await する。この hook が済んでから通知に応える turn が始まるので、足した行はその turn の最初の request に、通知の行と同じ user message の中で通知より前に、plugin の注記 (`Note from the ccmsg-v1 plugin, not from the user:`) として載る。文面が「続く待機通知」と後ろを指すのはこの並びのため
- **足す条件**: main の会話 (`agentId` の無い行) で、行の中の `<teammate-message ...>` の封筒が 1 つ以上あり、全部の中身が `type: "idle_notification"` の JSON の時だけ。待機通知が複数まとまった行にも 1 回。teammate の普通のメッセージと 1 行にまとまった時は足さない (返事の要るメッセージへの応答を 1 語に畳ませうる)。同じ teammate でも毎回足し、覚えておく state を持たない。読めない形の行には何も足さず素通しし、append が断られても通知の行はそのまま会話に入る
- **口の根拠** (Claude Code 2.1.332 の実測、[findings 2026-11-26-idle-notification-events](../findings/2026-11-26-idle-notification-events.md)): 待機通知は `session.receive`・`session.append`・`turn.start` に現れ、`prompt.submit` と `agent.report` には現れない (18/18) ので、§5 の案内と同じ `prompt.submit` の口は使えない。測った口のうち、main が待機中・main の turn の途中に届いた・普通のメッセージとまとまった、のどれでも通知の turn の最初の request に載ったのはこの口だけだった (9/9)
- **弱点**: 待機通知の見分けは engine の行の文面 (`<teammate-message>` の封筒と中の JSON) に依り、版で変わりうる。足した行は会話に残り、以後の request に毎回載る (待機通知のたびに 1 行増える)。注記を読んだ model が 1 語で答えるかは model 次第で、実の model では測っていない

不採用:

| 案 | 不採用理由 |
|---|---|
| `turn.start` (main) で append | main では多くが間に合わず (実測 0/5)、次の turn (人の次の prompt の turn) の最初の request に回った。待機通知への注記が人の prompt に紛れ込む |
| `session.receive` で append | main が turn の途中だと、通知を受け取った時点で走行中の turn の次の request に入り、通知の turn には載らない |
| `session.receive` の `text` か行の `content` を書き換える | 通知そのものが変わる。`text` に足すと teammate の封筒の中に入って teammate の言葉として読まれ、`content` に block を足すと TUI に人が打った prompt の行として描かれ、transcript の通知の行も変わる |
| `session.receive` で待機通知を覚えて行と照らす | 行に足すのは変わらず、受け取りから行までの間 (turn の途中なら数秒以上) の state が増えるだけ |

## 前提の確認

Proposed の時点で前提として挙げた項目を、findings 2026-10-15-mods-event-matrix-startup-resume-clear-compact の「DR-0039 の前提の probe」(代役の API と隔離 config home、2.1.299) と実セッションの debug log で確かめた。

| 確かめたこと | 結果 | 本 DR への帰結 |
|---|---|---|
| `command.run (clear)` の after で `$.session.id()` が新しい id | 成り立つ (2/2) | §2 の clear の行 |
| セッション内の `/resume` で新しい id が読める | 成り立つ。`command.run (resume)` の after、`session.start` は起きない (2/2) | §2 の `/resume` の行 |
| busy 中の Enter で `prompt.submit` が Enter の時点で起きる | 成り立つ (tool の実行中、2/2)。queue された prompt は同じ turn の次の request に入る | §2 の受け付けの行 |
| `$.process.run` で detached の子を起こして待たずに返る | 成り立つ (代役のスクリプト、2/2) | §2 の startup の行 |
| `/clear` と `/resume` の後に tool の登録が残る | 成り立つ (各 2/2) | §3 の登録の形。登録し直さない |
| `/model` が `command.run (model)` を通る | 成り立つ (4/4)。after は `classic.PostModelSwitch` の後 | §2 のモデル切替の行 |
| `{ isError: true }` が model に error として届く | 成り立たない (3/3) | §3 の結果の形。文面で示す |
| API error の行が `session.append` を通り、分類と表示文が読める | 表示文は読める (door `response`)、分類は読めない | §2 の API error の行。transcript の行から読む |
| handler が待てる上限 | `$.process.run` の待ちは予算に数えられない。時計の待ちは 10 秒で飛ばされる。Esc で `aborted` | §3 の待ち方 |
| 自動 compact の後に案内が足し直される | 成り立つが 1 turn 遅れる (2/2) | §5 |
| kawaz の個人面の実セッションで `isDeferred` が効く | 効く。debug log の `[ToolSearch:optimistic]` は `mode=tst-auto, result=true` が約 177 万行で、`disabled` は 826 行 (統括が確認) | §3 の登録の形 |

実装時に確認したこと (代役の API と隔離 config home、どれも本 DR の判断を変えなかった):

- model が応答を stream している最中 (request の応答待ち) の busy の Enter: `prompt.submit` は Enter の時点で起きて受け付けになった (webui の入力で 163 ms)。queue された prompt は実行中の turn の次の request ではなく、その turn の終わった後の別の turn (`promptSource: "queued"`) に入った。tool の実行中の Enter (「前提の確認」) とは入る turn が違う
- 実物の daemon の起動: `ccmsg sidecar begin` (state file の書き込みと daemon の起動) の所要は daemon が無い時 0.38 s、いる時 0.28 s。module は待たずに走らせるので、最初の `session.start` は待たされない。サイドカーも begin の後でなく横で起きるので、新しいセッションの最初の名乗りは state file より先になりうる (launch で起こしたセッションで peers の repo / ws / cwd が空のまま残った、2026-11-08)。begin は書いた所在でそのセッションとして daemon に hello し、サイドカーは名乗るたびに state file を読み直す
- retry が有効な時の API error: 途中の試行では transcript に行を書かず、retry が尽きた時に最後の error の行を 1 本だけ書いた。retry が成功した時は error の行を書かなかった
- transcript の API error の行の `error` 欄の語彙: 実 transcript で `server_error` / `invalid_request` / `rate_limit` / `unknown` / `authentication_failed` / `model_not_found` / `billing_error` と欄の無い行で、どれも `classic.StopFailure` の分類 (engine の型定義の 13 語) に含まれた。`kind` は open な文字列のまま読む

未観測:

- §6 の直送の、応答の stream の途中・`-p` の子への到達
- `prompt.submit` の `text` の末尾空白の扱い (受け付けの照合は `classic.UserPromptSubmit` で測った許容を流用している)

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| classic を併用する (command hook の SessionStart と module の `classic.*` を残す) | 読み込みの条件が違う 2 本の経路を持ち続けることになる。組織が管理する機械では user tier の `classic.*` が飛ばされる (Context) |
| エージェント向けの口を CLI のまま残す (`ccmsg post` / `reply` / `peers` / `say`) | 本文の切れ目のぶれ、長い本文の truncate の回避、1 アクションが残り、引数に型が無い (Context)。typed tool なら入力の形を schema で示せ、本文は tool の入力として全文が渡る |
| SendMessage の横取りを続ける | `ccmsg:` の綴りの規約を利用者に課す。model が読む結果の文面は harness が決めて ccmsg の結果を正確に表せず、hook の throw が harness の宛先探しに落ちる ([findings 2026-10-09-sendmessage-hook-for-ccmsg-addresses](../findings/2026-10-09-sendmessage-hook-for-ccmsg-addresses.md))。harness の本来の宛先 (本体と subagent) と同じ tool に ccmsg の宛先が混ざる |
| 宛先の解決を送り主と同じ面 (config dir) のセッションに絞る | 面を跨いで届けることが本来の用途で、到達範囲は SendMessage の横取りの時と同じ (同じ config dir の集合を読む)。絞ると面を跨ぐ相手に送る口が無くなる |
| ccmsg の口を MCP server で出す | module の無いセッションでも動く口になり、§7 と逆になる。セッションごとに別プロセスが常駐する |
| module の無いセッション向けに CLI / PushNotification / `ps` / classic のフォールバックを持つ | §8 のとおり。kawaz 2026-10-15 の方針 |
| tool の handler で `next(e)` を呼んで permission を通す | `next(e)` は permission の判定の後に core まで降り、`no tool.call hook answered` のエラー結果が返る (event-matrix 実測)。permission を通した上で自前で答える形は、2.1.332 では `tool.run` の hook で答える形がある ([findings 2026-11-25-agy-tool-claude-code-probes](../findings/2026-11-25-agy-tool-claude-code-probes.md)、[DR-0066](./DR-0066-agy-conversation-tool.md) の C15) |
| tool の handler から `$.tool.check` を呼んで permission の判定だけを受ける | 未検証。送信の tool は permission を通さないことを受け入れた (§3) ので、要らない |
| 案内を `session.start` の after で append する (event-matrix の口 A) | `/clear` と compact で届かず、hot reload で重複する |
| 案内を `classic.SessionStart` の `additionalContext` で入れる (口 C) | 全場面で届くが classic で、本 DR の目的と逆 |
| 案内を `prompt.context` の独自 block で入れる (口 D) | resume で作り直されず古いまま。組織が管理する機械では飛ばされる |
| 案内を `turn.start` の before で append する (口 F) | その turn の request に間に合わず、後から prefix を変えて prompt cache を切る |
| `tool.describe` で SendMessage の説明に案内を足す (B3 の第 1 案) | セッション間の送信は SendMessage でなく送信の tool で行う (§3) ので、SendMessage の説明は案内の置き場にならない。返信の案内は skill と §5 に置く |
| tool の handler から daemon へ `$.http.fetch` (`socketPath`) で直接話す (B10) | [DR-0046](./DR-0046-module-op-over-http.md) で採った。この DR の時点の見送りの理由: daemon に HTTP の op の endpoint と session role の名乗り方の設計が要り、`socketPath` が任意の UDS に繋がるかはリファレンス自身が未確認。transport は今の CLI (`sidecar` 系) のままにする (Consequences にコスト) |

## Consequences

- 置き換わる判断: SendMessage の横取りによるセッション間の送信は、§3 の送信の tool に置き換わる。[DR-0035](./DR-0035-user-input-via-composer-fill.md) の §3 (事実を取る classic の event、「daemon はセッションの起動 (SessionStart) で立つ」) と §5 (成功の時点を `classic.UserPromptSubmit` とする定め) は §2 の対応表に置き換わる。[DR-0036](./DR-0036-retire-rooms-for-p2p.md) §1 の CLI の直送と、v2 の契約に揃えた返信行 (`Reply with: ccmsg reply <mid> --to <sid> <text>`) は §3 の送信の tool に置き換わり、返信行の形の v2 との整合は崩れる (封筒の `from` の `ccmsg:<sid>` は残り、返信は skill の案内で送信の tool に導く、§3)。DR-0036 §3 の「人へ知らせるのは PushNotification で足りる」は say の tool に置き換わる。[DR-0027](./DR-0027-tl-ccmsg-canonical-lookup.md) §6 の送信の認識 (`ccmsg-direct-transcript.ts` が agent の `ccmsg post` / `reply` の Bash 呼び出しを認識する部分) には、送信と say の tool の tool_use の形を足す
- 移行の順序: 「tool と新しい op を足す → 旧 op (`message_send` / `address_send`) を deprecate する → 次のリリースで旧 op を削る」。動いているセッションには前の版の module が残りうる (DR-0035 §3) ので、daemon が旧 op を先に削ると、旧 module の SendMessage の横取りがその場で壊れる。旧 module のセッションは再起動 (か `/reload-plugins`) で新しい module になる
- op の改名も同じ順序を踏む: 「新しい名の op を足す → 旧名の op は改名先を案内する → 次のリリースで旧名の op を削る」。旧名を別名として受ける互換は持たない。改名先の案内は daemon の拒否 (`invalid_args`) の msg が担い、旧名と改名先 (削った op は送信の tool) の表は protocol の `RETIRED_OPS` 1 か所に持つ。msg は送り手が古い版であることと、再起動で最新の plugin が載ることを告げる
- 組織が管理する機械では次のものが効かない (reference `claude-mods/overview` の `sec-default` 節の記述で、ccmsg では未検証): `session.compact` の hook が飛ばされるので compact の後の案内の足し直し (§5) が起きない。managed の `allowedMcpServers` がある間は user tier の `$.tool.register` が拒まれるので、§3 の tool が登録されず、そのセッションは送信と say を持たない (§7 により別経路は無い)
- transcript path の出所: module には transcript path を返す `$` が無く、state file にも書かないので、module のあるセッションも daemon の `resolvePendingTranscripts` (未入力のセッションについて poll ごとに config dir を走査する) で探し、走査の対象は全セッションになる。走査のコストは測っていない
- §5 の案内は会話に 1 回入り、resume では足し直さない。compaction の後にもう 1 回入る (案内は compaction で summary に置き換わる。`preservedSegment` の付く compaction で末尾の行が残った例は 1 回ある、event-matrix 実測)。記録の寿命を過ぎて resume した会話にも、もう一度入る
- tool 1 つの entry は約 0.5 KB (event-matrix の「context のコスト」で、説明 54 字・property 5 つの entry が 487 byte)。deferred が効く間は、読み込まれるまで一覧の名前 1 行だけになる。hot reload で説明を変えても本体の request は session 開始時の説明のまま (同実測)
- daemon が立つ契機は、module の `session.start` と `/clear`・`/resume` の後 (`ccmsg sidecar begin`)、人の CLI になる。tool は daemon を起こさない (daemon が居なければ、何もしていないと返す)。module の無いセッションは daemon を起こさない
- セッションの所在の名乗りは state file 経由で渡す。`ccmsg sidecar begin` が `<state dir>/sessions/<sid>.json` に `cwd` (module の `$.session.root()`)・`repo_root`・`branch` (bump-semver で引く) を書き、CLI が session として hello する時 (begin 自身、サイドカーの名乗りのたび、人やスクリプトが叩く CLI) にそれを読んで hello に載せる。`CCMSG_CWD` / `CCMSG_REPO_ROOT` / `CCMSG_BRANCH` があればそれが勝つ。transcript path は state file に無い (書き手の module が知らない) ので、`CCMSG_TRANSCRIPT_PATH` で上書きされない限り daemon が config dir の下から探す (上の transcript path の項)
- protocol から消えるもの: `hook-input.ts` (SessionStart の stdin)、`ccmsg-address.ts` の宛先の文法のうち `ccmsg:<sid>.<pid>` と `ccmsg:path:<dir>` (`ccmsg:<sid>` は封筒の `from` の綴りとして残る)、op `message_send` / `address_send` (移行の順序のとおり次のリリースで)。足すもの: tool の入力のスキーマ、宛先と本文を受ける送信の op、webui から subagent への直送の依頼 (サイドカーの op)、セッションの事実の subagent の節 (走行中の `agentId` の一覧、§6)
- 案内の追従: CLI の help (「人に知らせるには PushNotification を使う」「SendMessage で `peers` の address に送る」)、rules 側でエージェントに PushNotification を案内している記述を、say の tool と送信の tool に合わせる。PushNotification の 🔔 表示 (DR-0027 §6.3、transcript の tool_use の読み取り) は残すが、エージェントには案内しない
- 外部の案内: rules リポで `ccmsg` の CLI をエージェントに案内している記述は、plugin の tool の description・skill・§5 の案内に合わせて追従させる。正本は plugin 側 (tool の description・skill・§5) に置き、issue `2026-10-13-agent-guidance-for-ccmsg-addresses` の候補 (a) skill と (b) 起動時の案内 (classic でなく §5 の形) を取り、(c) rules 側は正本にしない。v1 の plugin は今 skill を持たないので、§3 の skill が初めての skill になる。v2 の plugin の `ccmsg:ccmsg` skill は v2 の口の案内で、本 DR では触らない
- `turn.step` を hook する (§2) ことで、DR-0035 §3 の「`turn.step` を hook すると応答の断片がすべて module を通るので使わない」は撤回になる。断片が module を通るコストは測っていない (B17。context-notify は同じ形で本番で使っている)
- module は API error を事実として送らなくなり、daemon は module のあるセッションも transcript の API error の行を tail する (§2)。今は module のあるセッションを tail から外している (`session-errors.ts`) ので、tail の対象が全セッションに戻る
- tool の呼び出しでは CLI の process は乗らない。`send` / `peers` / `launch` / `permit` / `comment_reply` は中継プロセスの接続 ([DR-0071](./DR-0071-module-pipe-connection.md)) で頼み、`say` は handler が入力を読むだけ
- `claude plugin validate` は push の依存 (`just ci` の `validate`) で担保し、GitHub CI では runner に `claude` が無いので検査されない
- hooks.json を `modules` だけにすると、Mods に対応しない古い Claude Code の build が `modules` を含む hooks.json を丸ごと捨てるかは未確認 (reference `claude-mods/overview` の未確認)。本 DR の前提の実測は 2.1.299 で行った。plugin が要る Claude Code の最低版は plugin の manifest の `engines` では示さない (効くのは git の url からの install だけ)。module が読み込まれる最低版 (2.1.330、`agent.report` を hook するため) は [DR-0060](./DR-0060-btw-mode.md) が書き、README はインストールの節にその版を書く
- DR-0035 §4 のとおりサイドカーには認証が無いので、§6 の直送の依頼も同じ uid のプロセスが規約 path に書けば通る。足されるのは文脈であって権限ではない (§6) ので、DR-0035 §4 の切り分け (抜け道は classifier に任せる) をそのまま適用する
- 使用量を `turn.step` の後の `$.session.usage()` で request ごとに取り、transcript の fold を外す形 (B17) は、§2 で `turn.step` を hook するので同じ hook に足せる。本 DR の範囲外
- issue `2026-10-14-mods-consolidation-and-turn-events` の 1 (classic を mods に寄せる) と issue `2026-10-13-agent-guidance-for-ccmsg-addresses` (エージェント向けの案内の置き場) は、本 DR の実装で片付く

## 関連

- [findings 2026-10-15-mods-event-matrix-startup-resume-clear-compact](../findings/2026-10-15-mods-event-matrix-startup-resume-clear-compact.md) — event の対応、注入の口、`$.tool.register` の制約、agentId 付き append の実測
- [findings 2026-10-15-mods-reference-opportunities](../findings/2026-10-15-mods-reference-opportunities.md) — classic 全廃の対応表 (B5)、宛先の案内 (B3)、`turn.step` で effort (B17)、組織が管理する機械 (食い違い 1)
- [findings 2026-10-14-mods-vs-transcript-information-sources](../findings/2026-10-14-mods-vs-transcript-information-sources.md) — module で取れる事実の棚卸し
- [DR-0035](./DR-0035-user-input-via-composer-fill.md) — hooks module、サイドカー、セッションの事実、人の入力、`input_readiness`
- [DR-0036](./DR-0036-retire-rooms-for-p2p.md) — セッション間の直送と say
- [DR-0027](./DR-0027-tl-ccmsg-canonical-lookup.md) §6 — TL の送信・PushNotification の表示
- [DR-0038](./DR-0038-json-is-parsed-by-schema.md) — tool の入力をスキーマで読む
- [DR-0034](./DR-0034-peer-socket-injection.md) — peer 注入 (受け手への配送はこのまま)
- kawaz/claude-context-notify の DR-0003 — classic を使わない hooks module の参照実装 (`turn.step` の hook、`$.tool.register`、`$.session.append`)
