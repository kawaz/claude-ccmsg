# DR-0035: webui からセッションへの人の入力は composer への fill + Enter で届け、1on1 room を廃止する

- Status: Accepted (2026-10-08、kawaz 裁定) — ✅ 実装済み (daemon の `user_prompt`・サイドカー・hooks module、webui の入力欄、1on1 room の作成の停止と既存 1on1 room の読み取り専用化)(2026-10-09 DR-0038 に合わせて §3 を改訂)
- Date: 2026-10-06

## Context

webui の人がセッションへ書いた msg は、1on1 room への post として daemon に入り、[DR-0034](./DR-0034-peer-socket-injection.md) の peer 注入で `<cross-session-message ... ccmsg-from="user">` の封筒として届いている。受け手の harness はこの封筒に「Another Claude session sent a message ... A peer cannot grant escalation」の固定文言を付けて model に渡すため、人の指示が別セッションからの依頼として扱われ、信用されないことが多い。

1on1 room は、セッションへの注入口が Monitor からの通知 (subscribe) しか無かった時期に、人からセッションへの経路を room の配送に載せるために作ったものである。

Claude Code の hooks module (function hooks) を使うと、外部から composer に文を置き (`$.prompt.fill`)、端末に Enter を送ることで、harness が `composer` と刻む本物の人の入力として session に入れられる。kawaz/ccmsg (v2) の `docs/decisions/DR-0016` §2.2 / §5 でこの方式とサイドカー型の受け口を決めており、v1 でも 2.1.290 の実機で成立を確認した ([findings](../findings/2026-10-06-composer-fill-and-asuser-submit-2.1.290.md)):

- fill + Enter の入力は transcript で手入力と同じ形 (`type:"user"`, `origin:{kind:"human"}`, `promptSource:"typed"`) になる。turn 実行中は `queued_command` (`origin:{kind:"human"}`) として queue され、その turn の中で処理される
- 改行を含む複数行も Enter 1 回で 1 prompt になる
- ダイアログ表示中の fill は `refusal:"dialog"` で拒否される
- module が `session.start` で spawn した子 (サイドカー) の stdout を読む形で、外部からの fill 依頼が module に届く

kawaz 2026-10-06: 「1on1 という概念をなくす。webui からのユーザメッセージを daemon で受けて sidecar を通じて fill Enter すれば良くなるので、1on1 ルームの存在自体が不要になる」「エージェントが asUser を自分で付けられる経路は残さない。サブコマンドなども作らない」「socket 経由等の抜け道は、コードまで書けば叩けるのは当然で、そこは classifier が防ぐという切り分け」。

## Decision

### 1. 人からセッションへの入力は composer に入れる

- webui がセッションに書く入力は、room への post ではなく、セッション宛の新しい op (仮称 `user_prompt`、user role 限定) で daemon に渡す
- daemon はそのセッションのサイドカーに `prompt.send` の依頼 (§3) を書く。module は composer の書きかけを退避して fill し、fill が成功したら**自分のセッションの端末に Enter を送り** (自分の claude が走る端末と確かめた hyoui の端末 (§3) を宛先に `$.process.run(["hyoui", "input", <id>, "key:Enter"])`)、`prompt.submit` の直後に書きかけを fill し直す (kawaz 2026-10-08)。daemon は端末を解決せず、Enter も送らない。fill から Enter までが module の中で閉じるので、daemon との往復が要らず、人の打鍵が混ざりうる間も短い (2.1.291 実測で fill から `classic.UserPromptSubmit` まで 55ms。[findings](../findings/2026-10-06-composer-fill-and-asuser-submit-2.1.290.md) §9)
- module は結果 (成功、または届かなかった理由) を依頼への返事として daemon に返し (§3)、daemon がそれを webui への応答にする。daemon が返事を待つのは期限 (12 秒) までで、過ぎたら未確認として返す (§5)
- 頭が `/` の文は、slash コマンドでなくプロンプトとして入れる (kawaz 2026-11-22)。webui は送る文の前後の空白を除き (JS の `trim` の範囲、中は触らない)、daemon は prompt の文の頭 (空白の後) の `/` と直後の ASCII の語の文字 (`^\/\w*`、0 文字も可) をバッククォートで囲んで `prompt.send` に渡す (`quoteLeadingSlash`、protocol の `landed-prompts.ts`)。例: `/rename red` → "`/rename` red"、`/ 1文字の…` → "`/` 1文字の…"、`/設計の話` → "`/`設計の話"、`/foo/bar.ts` → "`/foo`/bar.ts"
  - Claude Code の composer は、頭の空白 (半角・全角・改行) を除いた文が `/` で始まると slash コマンドとして読み、無いコマンドや形の合わない名前は `Commands are in the form /command [args]` / `Unknown command` になって model に届かない。打鍵・fill・貼り付けのどれでも同じで、plugin の `$.prompt.submit` は `/` で始まる文を拒む (2.1.330、[findings](../findings/2026-11-22-fab-leading-slash.md))。頭をバッククォートにした文はプロンプトとして届き、transcript の人の行にもバッククォートのまま残る
  - 囲むのは daemon の `userPrompt` (人のプロンプトがセッションに入る唯一の通り道) で、webui の入力でも daemon が人の記録から送る文でも同じく効く。送り手が記録する「送った文」は人が書いたままで、照合 (§5) は両方を囲んだ形で比べる
  - bash mode のコマンド (§3 の `mode: "bash"`) は囲まない。シェルの行で、頭の `/` はパスである
- 入った文は人の入力そのものなので、返信はセッションの通常の応答 (TL) になる。返信方法の指示行は付けない
- webui の入力欄のパネルの大きさ (kawaz 2026-11-25): 幅は PC で `min(40rem, 100vw - 4rem)`、スマホの幅 (app.css の 720px の境の内側) で画面の幅いっぱい (右の余白も持たない)。本文の欄の既定の高さは 7rem に PC で 3 行、スマホの幅で 1 行を足したもので、上端のつまみと右下の resize で変えられる。本文の欄の md | source の切り替えは DR-0010 §15
- webui の入力欄のパネルの縦の余白は詰める (kawaz 2026-11-25: スマホでは入力中の高さが貴重)。パネルの上下の padding は `--space-5`、子 (見出しの行・本文の欄・添付のピル・注意の帯・下の操作の行) の間は `--space-3` で、左右の padding (`--space-9`) は変えない。幅で分けない。詰めるのは余白だけで、ボタンの大きさ (× と 📎・📋 の当たり、3 分割の送信のボタンの高さ 28px・タッチの端末で 36px、DR-0062 §15) は変えない。添付のピルの内側の余白は、語の側が `--space-3` `--space-9`、× の側が `--space-3` `--space-8`、タッチの端末 (`pointer: coarse`) では両側とも `--space-8` `--space-11` (高さ・幅の最低 44px はそのまま)。ピルの規則はコメントのフォームの添付と共通
- タッチの端末 (`pointer: coarse`) では、入力欄のパネルの見出しの × と下の行の 📎・📋 の押せる範囲を、見た目の大きさ・並び・高さを変えずにボタンの透明な疑似要素で縦横 36px (2.25rem) に向けて広げる (kawaz 2026-11-25)。隣の押せるもの (隣のボタン・md | source・本文の欄・宛先のエージェントの select) とパネルの外の手前で止めるので、その辺は 36px に届かないことがある (× の縦はパネルの上の padding と本文の欄との間まで、📎 と 📋 は間の gap の真ん中で分け、📋 の右は md | source との gap の真ん中まで)
- webui の入力欄のパネルのキー (kawaz 2026-11-30): Esc で閉じる (✕ と同じ)。条件はコメントのフォーム (DR-0062 §3) と同じで、IME の変換中の Esc は変換のもので閉じず、送信中は閉じない。`select` の上の Esc はその選択を閉じるもので、パネルは閉じない (effort の `OverrideSelect`)。Tab / Shift+Tab は本文の欄と送信の 3 分割のボタンの選ばれている区画の間だけを回り、3 分割のボタンの ← / → は選ぶ区画を替える (DR-0062 §15 の「キーボード」「Tab の巡回」)
- webui の入力欄 (FAB とそのパネル) は Terminal タブでは出さない (kawaz 2026-11-12: ターミナルの画面の右下に重なり、ターミナルは自分の入力を持つ)。隠すのは表示だけで、書きかけ・添付・開閉・位置は他のタブに戻ると隠す前のまま
- 人の入力の記録の正本はセッションの transcript であり、daemon の room jsonl には残らない

### 2. 1on1 room を廃止する

- `create_room` の `kind:"1on1"`、webui の 1on1 room の自動作成、1on1 向けの `reply_via` 分岐 (`Reply in your normal assistant response`)、session 発の 1on1 post の `reply_via_tl` 拒否を削る
- 既存の 1on1 room は archive 扱いで読み取り専用として残し、新規には作らない (過去の会話は webui で読める)
- room そのもの (通常 room / broadcast room) も廃止し、セッション間のメッセージは p2p にする (kawaz 2026-10-06: 複数セッションで見える部屋は初期に数回使っただけで、セッション間メッセージは p2p で足りる。room を作った動機だった「人との直接会話を他セッションへ無駄にリレーする」問題は、セッション間メッセージの規約で起きなくなった)。room の廃止と p2p への移行は範囲が大きいので別の DR で扱い、本 DR は人の入力の経路と 1on1 の廃止に限る。したがって、人が room に書いた msg を fill + Enter にするかは問わない

### 3. サイドカーと hooks module

- plugin と Claude Code の繋がりは hooks module 1 本 ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §1)
- module は `session.start` と、セッションの id が変わった時 (`/clear`・`/resume` の `command.run` の後) に `ccmsg sidecar` を spawn し、その stdout を読む。サイドカーは自分の Unix socket を bind し、書かれた行を stdout に写すだけで、判断・状態・依頼の解釈を持たない。依頼の種類が増えてもサイドカーは変わらない
- サイドカーに書く行は op を名乗る依頼 (1 行に JSON 1 つ): `{"v":1,"op":"<op>","id":"<id>","args":{...}}`。module は id を持つ依頼すべてに返事を 1 つ返す: `{"id","ok":true,"result":{...}}` か `{"id","ok":false,"error":{"code","message"}}`
  - `ok:false` は op が途中で失敗し、何が変わったか分からないこと (`internal`) を表す
  - `ok:true` は op が動いたことを表し、op の結果は `result` に入る。op は動いたが目的を果たせなかった (例: 人の入力が届かなかった) ことは `result` の中で言う
  - 依頼として読めない行 (知らない op、読めない `v`、op の取る形でない `args`) は、module が log に残して返事をしない。daemon は期限で未確認として扱う。型に合わない入力はエラーで弾いて終わりにし、読み直して分類しない ([DR-0038](./DR-0038-json-is-parsed-by-schema.md) §6)
- 依頼を op 名で表すのは、mods の `$` からしか取れない情報や操作 (またはその経路で取る・触る方が簡単なもの) を、後からセッションの外から使う口として足せるようにするため (kawaz 2026-10-09)。書かれた文をそのまま fill + Enter する形を先に入れると、別の依頼を足したくなった時に行の形そのものを変えることになり、daemon と module の切り替えのタイミングに困る。op を足すのは daemon と module の間の取り決めで、サイドカーは変えない
- op:
  - `prompt.send` (args `{ text }`): §1 の人の入力。fill し、自分の端末に Enter を送り、fill した文の `prompt.submit` (§5) で受け付けを確かめ、書きかけを戻すまでを行う。Enter まで行うので fill ではなく send を名乗る。result は `{ outcome: "accepted" }`、`{ outcome: "not_delivered", reason }`、`{ outcome: "unconfirmed" }` のどれか。`unconfirmed` は module 自身にも届いたか分からない時 (Enter の後に受け付けの `prompt.submit` が来ず composer からも文が消えていた、Enter の後にセッションの id が変わった、fill の後に id が変わり書きかけを戻せたと確かめられなかった (composer にもう文が無い、戻す fill がダイアログ等で拒否された、戻した後も composer に文が残る)) で、daemon は webui に未確認として返す。Enter の前にセッションの id が変わって (/clear、/resume)、文を入れずに止めた時と、入れた文を書きかけに戻せたと確かめた時は、届いていないことが確かなので `not_delivered` / `session_changed` とする。戻せたと確かめられないまま `session_changed` と返すと、daemon が次の run に送り、composer に残った文が後の Enter でもう一度入りうる。op が途中で失敗したこと (`ok:false`) と、op は動いたが人の入力が届かなかったこと (`not_delivered`) は分ける
  - `prompt.send` の `mode: "bash"` は、文を人の bash mode のコマンド (composer に `! <command>` と打って Enter したもの) として入れる (kawaz 2026-11-06、permit バブルの「! で実行」([DR-0040](./DR-0040-permit-request-tool.md) §11) のため)。無ければ通常の prompt。op を増やさず入力の区別にするのは、書きかけの退避・自分の端末への Enter・受け付けの待ち・戻しの流れが prompt と同じで、違うのは composer への入れ方と受け付けの印だけだから。手順と受け付けは 2.1.319 の実測による ([findings 2026-11-06-permit-bang-run](../findings/2026-11-06-permit-bang-run.md))
    - 入れ方: 書きかけを読み、composer を空にする fill (`replace` の fill は bash mode を抜けるので、次の `!` は文字でなく mode の切り替えになる。ダイアログ中ならここで断られ、キーは送らない) → 自分の端末に `!` を打ち、画面が bash mode を示すまで hyoui の `wait:` で待つ (`─\n!\x{a0}`: composer の上の枠の次の行が `❯` でなく `!` と NBSP で始まる。会話に入った bash mode の行は `!` と ASCII の空白で描かれるので当たらない) → コマンドを `append` の fill で足す (`append` は bash mode を保つ) → Enter。`!` ごと fill すると bash mode にならず通常の prompt として model に送られるので使わない。`!` の後に切り替わりを待たずにコマンドを入れると、`!` がコマンドの後ろに回ることがある
    - 受け付け: bash mode の Enter では `prompt.submit` が起きない。Enter がコマンドを composer から取った時に起きる `prompt.change` (`origin.kind: "clear"`) で `accepted` とする。`<bash-input>` の行が会話に入るのはコマンドが終わった後なので、長いコマンドでは受け付けの待ちに間に合わず、使わない。turn の実行中は待ちの列に入り、turn の後に実行される
    - 書きかけは `clear` の時に fill で戻す (通常の入力として戻る)。`!` の打鍵か切り替わりの確認に失敗した時は書きかけを戻して `not_delivered` / `enter_failed`、コマンドを足す fill が断られた時は書きかけを戻してその理由で返す。どちらもコマンドは composer に入っていないので届いていないことが確か
    - 単発の上書き ([DR-0041](./DR-0041-request-model-effort-override.md) §4) は持たない。上書きを有効にする時点の `prompt.submit` が起きないため
    - daemon の `user_prompt` も同じ `mode` を取り、そのまま `prompt.send` に載せる。1 回の依頼の上限は `!` の打鍵と待ち (2 秒) の分だけ延び、12 秒の期限に収まる
  - `describe` (args `{}`): module が読む `v` の一覧、実行できる op の一覧、module と同じ plugin の ccmsg の版を返す (`{ v: [1], ops: [...], version? }`)。daemon が「この module で何ができるか」を問い合わせるための op。module はセッションの起動時に読まれるので、plugin を更新した後も、動いているセッションには前の版の module が残りうる
  - `session.facts` (args `{}`): module が Claude Code から読んだセッションの事実 (下の「セッションの事実」) を、今の全体のまま返す。daemon は run の `sidecar_hello` を受けた時にこれを問う。module より後に立った daemon (再起動・更新) は、module がそれまでに送った事実を持たないため
- 返事は module が daemon の op `sidecar_reply` (session role) で、daemon の `POST /op` ([DR-0046](./DR-0046-module-op-over-http.md)) から渡す。返事は依頼が届いた sid を名乗り、daemon はそれを同じ process が以前に走らせた id として認める (DR-0046 §3)
  - daemon は返事を、依頼を書いた session の sid から来た時だけ受け、同じ id の返事は最初の 1 回だけを有効にする。依頼と返事の対応付けは op に依らず、`user_prompt` はその上で `prompt.send` の result を読む
- socket の名前は `<sid>.<run id>.sock` (0600)。run id は module が読み込まれた時に引く値 (読み込みの時刻と乱数、英小文字と数字で 16 文字まで) で、module の 1 回の読み込みの間は、サイドカーを起こし直しても、セッションの id が変わっても (/clear、/resume) 同じものを使う。同じ sid の run が複数あっても run ごとに名前が分かれる。module とサイドカーは harness の pid を知らず、探さない (祖先を `ps` で辿る方法は sandbox の中では使えない)。置き場は v1 の daemon の state dir の下の `sidecars/` の 1 か所にし、kawaz/ccmsg (v2) の sidecar dir とは分ける。state dir が深く socket の path が `sun_path` (macOS 104 バイト、Linux 108 バイト) を超えても、サイドカーの bind と daemon の connect はその path のまま通る (Bun は長い path を自分で扱う。Bun 1.4.2 の macOS で 232 バイトの path を実測。[findings](../findings/2026-10-18-unix-socket-long-path-bun.md)) ので、別の置き場に逃がさない。v1 と v2 の plugin は同じ環境に並んで入りうる (kawaz の環境では両方入っている) ので、同じ dir だと同じ run の 2 つのサイドカーが互いの socket を unlink し合う
- サイドカーは socket を bind したら daemon に繋ぎ、そのセッションとして hello してから `sidecar_hello` で run を名乗る。名乗りは run id、run の開始 (module の読み込み時刻)、module が `$.env.get` で読んだ `CLAUDE_CONFIG_DIR` と、自分の端末と確かめた `HYOUI_SESSION_ID` (下の「端末の確かめ」。無ければ省く)。module が依頼を実行する時に使う値と同じものを名乗るので、daemon の判定 (§5 の `input_readiness`) と module の振る舞いが食い違わない。socket の path は名乗りに含めず、daemon が sid と run id から state dir の規則で組み立てる (送り手の言う path に daemon が書き込む形にしない)
- 端末の確かめ: `HYOUI_SESSION_ID` は子のプロセスに継がれるので、別のセッションの Bash から起こした claude は、起こした側の端末を指す値を持つ。module はこの値の端末を、自分の claude が走る端末と確かめた時だけ自分の端末とし、名乗りと Enter・`!` の宛先に使う。確かめはサイドカーを名乗る前と、まだ分かっていない時の `prompt.send` で行い、`hyoui status <id> --format json` の `child_pid` と、module が `$.process.run` で走らせた shell の親の pid (`/bin/sh -c 'echo $PPID'`。module の子の親は claude。2.1.332 で実測) が一致することを見る。hyoui の子はその PTY を制御端末にした session leader なので、claude がその子そのものなら、その hyoui の PTY が自分の端末である ([findings](../findings/2026-11-25-prompt-send-enter-terminal-check.md))。process group の一致 (`ps -o pgid=`) を使わないのは、macOS の `ps` は setuid で、sandbox-exec の下では起動できないため (sandbox-exec で包んだセッションが確かめられなくなる)。確かめられない時と一致しない時は、端末の無い run と同じに扱う: 名乗りに載せず、`prompt.send` はキーを送らず composer に触らずに `no_terminal` を返す
  - 分かったことは run の間持ち、確かめ直さない: 一致した、一致しない、値が無い、hyoui の端末の子が終わっている (生きている claude はその子ではない)。2 つの pid はプロセスが生きている間変わらない
  - 読めなかった時 (hyoui が無い、`hyoui status` や shell が失敗する・時間切れになる・読めない出力を返す、`child_pid` が無い) は一時的でありうるので、その時は端末の無い run として扱い、結果を持たない。次の `prompt.send` とサイドカーの起こし直しで確かめ直す。`prompt.send` で確かめ直して一致したら、返事を送った後にサイドカーを終わらせ、死んだサイドカーと同じ起こし直しで端末ありとして名乗り直す
  - 2 つのコマンドはそれぞれ 500 ms で打ち切る (`$.process.run` 越しの実測の最大 74 ms の約 7 倍。`prompt.send` の中で確かめ直しても、bash mode のコマンドで daemon の 12 秒の期限に 1 秒残る)
  - 届くのは hyoui の子として claude が走る起こし方 (`hyoui run [--detached] -- claude`、`sandbox-exec` のように exec で claude に置き換わる wrapper) だけで、claude を exec しない wrapper (claude が hyoui の孫になる)、login shell の中で `claude` を打ったセッション、hyoui の中の tmux・ssh 越しのセッションは `no_terminal` になる
- 名乗った接続は張ったままにし、daemon はその接続が開いている間をその run の生存とする。サイドカーが去る時 (socket を閉じる時) は接続が閉じ、daemon はそれで run が去ったことを知る。daemon が止まって接続が切れたら、サイドカーは daemon を起こさずに繋ぎ直しを続け (間隔は 250ms から倍にして 5 秒まで)、次に立った daemon に名乗り直す。daemon を起こさないのは、人が止めた daemon をセッションの寿命の子が蘇らせないため。daemon はセッションの開始 (`ccmsg sidecar begin`、[DR-0002](./DR-0002-daemon-supervision.md) §2) で立つ
- daemon は run と harness の process を自分で対応付ける。agents の行 (DR-0034 §5、Claude Code の `sessions/<pid>.json`) のうち、名乗りの config dir で同じ sid の行で、startedAt が run の開始に最も近く、同じ sid の別の run がまだ取っていない行の pid をその run の pid とする。名乗りの時点で行が無ければ後の poll で引く。daemon はサイドカーが harness の死を知っていることに頼らず、pid の分かった run を pid が生きていない時に生きている run から外し、pid の分からない run を、名乗りの後に始まった poll がその config dir で sid の行を返さなかった時に外す
- サイドカーは harness の死を、module が読む出力 (stdout) の socket の終わりで知って去る。module はこの socket に書かないので、読むと harness のプロセスが去った時にだけ終わりが来る (Claude Code 2.1.302 の `$.process.spawn` は子の stdout / stderr を socket で渡す)。harness だけが死んで残ったサイドカーは、daemon の再起動のたびに死んだセッションを名乗り直し、どの poll にも出ない sid として peers に残り続けるため、書き込みの失敗を待たずに去る。出力が socket でない時 (端末、pipe) は読まず、書き込みの失敗で知る
- サイドカーが死んだら module が spawn し直す (連続即死は backoff)。module の unload では再起動しない
- セッションの事実: module は Claude Code から読める、transcript には残らない (か遅れて残る) セッションの事実を daemon に送る。今送るのは、セッションが名乗る model (`$.session.model()`、起動時の `[1m]` を保つ。transcript の `message.model` は落とす)、Claude Code が使っている context window (`$.session.usage().context.window`、環境変数の上書きを含む) とその使用量 (`context.tokens`)、本体の turn の effort (本体の request の `turn.step` の `effort`。`$` に effort を返すものは無い)、本体が turn に応答中か (`turn.start` から `turn.complete` まで。セッションの始まりと `/clear`・`/resume` では idle)、走行中の subagent の一覧 ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §6) (調査は [findings 2026-10-14-mods-vs-transcript-information-sources](../findings/2026-10-14-mods-vs-transcript-information-sources.md))
  - 送る時: `session.start` の後と、`/clear`・`/resume` の `command.run` の後 (この 2 つでは `session.start` が起きず、新しい id は `command.run` の後に分かる) に、turn を idle にして model と window と subagent の一覧を読み直す。`/model` の `command.run` の後 (切替では `session.measure` が起きない) に model と window を読み直し、`session.measure` のたびにその `context.window` と `context.tokens` を取る。effort は本体の request の `turn.step` で、turn の最初の request (`index` 0) のものだけを取る (単発の上書き ([DR-0041](./DR-0041-request-model-effort-override.md)) が最初の request を変えた turn では、後の request はセッションの effort でなく、その turn の effort を名乗るため)。対応の根拠は DR-0039 §2 の表
  - API error は事実に含めない。daemon が transcript の API error の行から、表示文と分類を読む (DR-0039 §2)
  - 送り方: daemon の op `session_facts` (session role) を、daemon の `POST /op` ([DR-0046](./DR-0046-module-op-over-http.md)) で送る。daemon を起こさない。人が止めた daemon を毎 turn の送信が蘇らせないためで、届かなかった事実は次に立った daemon が `session.facts` で問う
  - 毎回、知っている事実の全体を送る (差分にしない)。daemon は受けた事実でそのセッションの事実を置き換え、module が組み立てた時刻 (`at`) が今持つものより古ければ捨てる (module からの送信と `session.facts` の返事は行き違いうる)。module は送信を 1 本ずつ流し、送信中に変わった分は次の 1 本にまとめる
  - composer を持たないセッション (`-p` / SDK) も送る。サイドカーは持たないが、daemon と webui はそのセッションを表示する
  - daemon は事実をセッションが忘れられる (agents poll に出なくなる) まで持ち、session status の `context` に重ねる: window は module のものだけ、model と effort は module のものを優先する。使用量は transcript の fold と module の新しい方を使う (同じ定義の値で、module のものは本体の turn ごと、transcript のものは assistant 行ごとに来るので、tool の続く turn の途中は transcript の方が新しい)。module の無いセッションの window は推定しない (webui は分母を出さない)
  - 応答中かは session status の `turn` (`{ state: "responding" | "idle", since }`) に載せ、webui はそのセッションの Timeline の末尾に「応答中」の行を出す。transcript は応答の行を応答が終わってから書くので、それまで Timeline には何も出ない。idle にするのは turn の終わりと、セッションの始まり・`/clear`・`/resume` の時だけで、compaction では触らない (compaction は turn の途中でありうる)。sidebar の行の状態も同じ事実から出す: daemon は agents の行に、そのセッションの事実の turn を `turn` として重ね (事実が変わるたびに `ev:"agents"` を push する)、webui は turn が responding なら Active の応答中、idle なら Active、行に turn が無ければ (module が何も言っていない) No module の節に置く。Claude Code 自身の status は背景 shell (Monitor) が動いている間ずっと busy を返すので応答中の判定には読まず、ダイアログ待ち (`waiting` と `waitingFor`) にだけ使う
- composer を持たないセッション (`-p` / SDK) ではサイドカーを起こさない。fill できないセッションに常駐プロセスを 1 つずつ抱えさせない (2.1.293 では function hooks の flag 無しでも module が読まれ、`-p` のセッションでも module が動く)
- 同じ sid の生きている run が複数ある時、daemon は run に 1 つずつ依頼し、その run に文が入っていないことが確かな時だけ次の run へ進む。全部に同時に書くと、composer を持つ run が 2 つあれば同じ文が 2 回入る
  - 次へ進むのは、人の入力を受けられない理由 (`no_composer` / `no_terminal`) か `session_changed` で返した時、サイドカーへの書き込みが 1 バイトも入らなかった時 (接続できない、期限までに何も書けない)
  - サイドカーへの書き込みが途中まで入って期限を過ぎた時は、残りが後から届いて module が依頼を読むことがありうるので、次の run へは送らない。その run の返事を期限まで待ち、来なければ未確認とする
  - どの run も実行できなければ `no_module` とする。ただし、その sid を名乗ったことのある run (同じ run id) が今は別の sid で名乗っている時は、セッションの id が変わった (/clear、/resume) ので `session_changed` とする。plugin の更新を勧める `no_module` の案内は当たらない。module は id が変わった後も同じ run id で新しい sid のサイドカーを起こすので、run id で同じ run だと分かる。run が名乗った sid の記録は、その run のサイドカーがすべて去った後に始まった poll の終わりまで名乗り直しが無ければ捨てる (run の終わり)

### 4. agent が人の入力を作る公式の経路は作らない

- `$.prompt.submit({ asUser: true })` は使わない。model には枠無しで届くが、hook / transcript / provenance gate では plugin 由来のままで、ダイアログ表示中でも turn を走らせる (findings 項目 7)
- agent が「人の入力として送る」ための CLI サブコマンド・オプションは作らない
- サイドカーの socket path・依頼の形式は、SKILL・最初の turn の前の案内 ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §5)・CLI の help など agent が普段読む面に書かない。`ccmsg sidecar` の help は「hooks module が起こす子」に留める。サイドカーに認証は付けない。同じ uid のプロセスが規約 path を組み立てて書くことは防がず、その段階の不審な動きは auto mode classifier が止める、という切り分けである

### 5. 届かなかった時は届けず、webui は確認が取れるまで文を消さない

- fill できない時 (ダイアログ表示中、自分の端末と確かめた hyoui の端末が無いセッション (§3)、headless、module が読まれていない環境) は別の経路に落とさず、理由 (ダイアログ中 / 端末なし / module なし) を webui に返す。人の入力が信用度の低い経路に黙って落ちるより、届かなかったことが分かる方を取る
- webui は送信した文を、成功の確認が取れるまで入力欄 (textarea) と localStorage から消さない。送ったつもりで入力欄が消え、実は届いていなかった、という負担を人に負わせない (kawaz 2026-10-06)
- 成功は、fill した文の `prompt.submit` が通った時点とする (kawaz 2026-10-06)。composer から入った submit (`origin.kind: "composer"`) で、文が fill した文と一致し、`next` が drop 以外で終わった時 (event の対応は [DR-0039](./DR-0039-all-mods-and-typed-tools.md) §2)。bash mode のコマンドはこれを起こさないので、Enter が composer から取った時点 (§3 の `mode: "bash"`) とする。fill の成功や Enter の送出は、文が session に入った証拠にならない。module はこの時点で `prompt.send` の返事 (`accepted`) を返し、daemon が webui に返す
- `prompt.submit` は turn 実行中でも Enter の時点で起きる (tool の実行中の Enter では `next` が 9〜15 ms で resolve し、応答の stream の最中の Enter でも Enter の時点で受け付けになった。DR-0039 の「前提の確認」)。したがって busy でも成功の報告は Enter 直後に返せる。transcript の `queued_command` 行や `session.append` は model に届いた時点で現れるので、成功判定には使わない
- 人の入力かどうかは、submit の出所 (`origin.kind: "composer"`) と、fill した文との一致 (`samePrompt`、下の照合と同じ部品) で判定する
- 一定時間内に成功も失敗も返らない時、webui は「未確認」と示し、文は残したまま送信済みかもしれないことが分かるようにする (実際には届いていて報告だけが失われた場合に、人の再送で二重になるのを避ける判断材料。届いていれば TL に人の発言として現れる)
- 未確認の送信は、送った文がセッションの transcript に人の発言として現れたら届いたものとして webui が自分で消す (kawaz 2026-11-22: 重い処理の最中や Waiting の間に送ると、transcript に載るのが待ちの期限より後になり、載った後も人が「届いていたので消す」を押すまで注記が残っていた)。消し方は「届いていたので消す」と同じ (記録を消し、下書きが送った文のままなら下書きも消す)。ボタンは照合できない時の逃げ道として残す
  - 照合の材料: 送った文 (記録の本文の placeholder を送信の時と同じく解決した文) と、daemon が `user_prompt` を受けた時刻 (daemon の時計)。その時刻以降の時刻を持つ人の発言の行の本文と比べる
  - 比べ方: 両端の空白を除き、頭の `/` を §1 のとおり囲んだ形で一致 (`promptTextKey` / `sameLandedText`、protocol の `landed-prompts.ts`)。記録の `/rename red` と transcript の "`/rename` red" は同じ文になる。harness は人の入力を取る時に、待機中に送った文は末尾の空白・改行を、turn の最中に送った文は先頭の空白も落とす。中の空行・タブ・行頭の空白は残り、長い文 (約 2900 字) も畳まれず、添付のリンク (`[FILE1:x.txt](/tmp/…)`) もそのまま。続けて送った 2 件は連結されず 1 件 1 行 (Claude Code 2.1.330、`user_prompt` の経路の実測、[findings 2026-11-22](../findings/2026-11-22-dr62-btw-cache-and-prompt-concat.md))。module が受け付けを判定する照合 (`samePrompt`、hooks/prompt-send.ts) も同じ部品を使う
  - 人の発言の行は 2 つの形で来る: 待機中や応答の文の stream 中に送ったものは `type:"user"` の行 (stream 中のものは `promptSource:"queued"` で、時刻は dequeue の時)。tool の実行中に送ったものは `type:"user"` の行が出ず、`type:"attachment"` / `attachment.type:"queued_command"` の行 (`attachment.prompt` が文、`origin.kind:"human"`、時刻は enqueue の時) になる。照合は両方を見る。どちらも TL が人の発言 (`user-prompt`) として描く行で (DR-0058 §11)、後者が人のものかは `queuedPersonPrompt` (protocol) が決める
  - 1 つの行は 1 つの送信にだけ当てる。同じ文を 2 回送った時は、古い送信から順に、まだ当てていない最も早い行を当てる (`pairLandedPrompts`、protocol の `landed-prompts.ts`)
  - 照合の契機と行の取り方: 入力欄は Timeline の窓の外 (Files / Status) でも出るので、窓の行は使わない。daemon が peers の行に載せる `last_user_input_at` (transcript の人の入力の時刻、TL を開いていなくても push される) が、未確認の送信のどれかの比べる時刻 (下記) 以降になった時 (開いた時に既にそうなら開いた時) に、op `prompt_rows` に最も古いその時刻を `since` に付けて聞き、返った行から人の発言を取り出して照合する。発言の判定を webui の TL の 1 か所に置き (DR-0058 §11 と同じ)、照合は記録を持つ webui (localStorage が正本) で行う
  - 比べる時刻は daemon の時計に揃える: transcript の行の時刻はセッションの機械 (daemon と同じ) の時計で書かれ、webui の端末 (iPad 等) の時計とはずれうる。端末の時計で比べると、端末の時計が進んでいる時にすぐ載った行を送る前の行と見て消せない。そこで daemon は `user_prompt` の `unconfirmed` の返事に、依頼を受けた時刻 (`received_at`) を付け、webui は記録に `receivedAt` として持つ。返事を失った送信 (接続が切れた、webui の期限が来た、送信中にページが消えた) は daemon の時刻を持たないので、送った時刻 (端末の時計) で代える
- 届かないことが送る前から分かる理由 (module が無い、hyoui の端末が無い、セッションの id が変わった、終了した) は、daemon が `input_readiness` として peers の行と session_status に載せ、webui は入力欄の近くに原因と対処を出す。判定は送信と同じ材料 (サイドカーが名乗った生きている run と、名乗りの `HYOUI_SESSION_ID`) で行い、run の名乗りと去り (§3) を契機に push する
- 送る前の表示と、送って同じ理由で届かなかった時の表示は同じ文言にする。入力欄は無効化せず、送る瞬間にしか分からない理由 (ダイアログ等) は送信の結果で返す
- Terminal タブも同じ判定を使い、端末が無い (`no_terminal`) か終了した (`ended`) セッションでは iframe を出さず、その場所に同じ語彙で原因と対処を出す。黒いままの iframe では再描画待ちか端末が無いのか見分けがつかないため

## Alternatives Considered

- 案 A: 1on1 room を残し、room 配送の中で人の msg だけ fill + Enter に切り替える
  - 不採用理由: 1on1 room は注入口が subscribe しか無かった時期の器で、composer に入れられるなら room を経由する意味が無い。room を残すと、人の入力の記録が transcript と room jsonl に二重になり、webui の TL で突き合わせが要る
- 案 B: `$.prompt.submit({ text, asUser: true })` で入れる
  - 不採用理由: §4 のとおり、harness から見て人の入力にならず、ダイアログ中でも turn が走る。hyoui が不要になる利点はあるが、人の入力と同一であることを優先する
- 案 C: サイドカーへの依頼に daemon だけが知る token を付ける
  - 不採用理由: 同じ uid の agent は `hyoui input` で今も任意の端末に打鍵でき、token は完全な境界にならない。公式の経路を作らず、抜け道の利用は classifier に任せる (§4)

## Consequences

- webui: `OneOnOneComposer` はセッション宛の入力欄になり、`user_prompt` を送る。届かなかった時・未確認の時の表示と、確認が取れるまで文を残す保持 (§5) が要る
- daemon: `user_prompt` op、サイドカーへの依頼の書き込み、返事の受け取り (`sidecar_reply`) を持つ。1on1 room の作成・配送・`reply_via` の 1on1 分岐を削る
- plugin: hooks module と `ccmsg sidecar` サブコマンドが入る (返事の経路は DR-0046 の `POST /op`)。function hooks が無効な環境では §1 の経路は使えない (§5 のとおり理由を返す)
- 封筒を前提にしていた読み取り (`packages/protocol/src/ccmsg-direct-transcript.ts`、`packages/daemon/src/session-user-input.ts`、`packages/daemon/src/session-dump.ts`、webui の `transcript-model.ts` の u1 バブル化) は、1on1 の封筒が来なくなる前提で見直す。人の入力は transcript 上で手入力と同じ形になるので、u1 バブル化の特別扱いは不要になる
- 既存の 1on1 room のログは、ほかの room と同じく読み取り専用の閲覧で読む ([DR-0036](./DR-0036-retire-rooms-for-p2p.md) §2)
- fill と Enter の間に人が端末で打鍵すると文が混ざる (findings の実用的な示唆)。module が fill の成功を見てすぐ Enter を送ることで、この間を数十 ms に縮める (§1)

## 関連

- [DR-0034](./DR-0034-peer-socket-injection.md) — peer 注入 (セッション発の msg は引き続きこの経路)
- [findings 2026-10-06 composer fill と asUser submit](../findings/2026-10-06-composer-fill-and-asuser-submit-2.1.290.md) — 実機検証
- [findings 2026-11-22 頭が / の文](../findings/2026-11-22-fab-leading-slash.md) — composer が slash コマンドとして読む条件と、頭をバッククォートにした文の届き方
- kawaz/ccmsg の `docs/decisions/DR-0016` — v2 の同方式 (§2.2 人の入力、§5 サイドカー)
