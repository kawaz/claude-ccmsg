# DR-0071: hooks module と daemon のやりとりを、module が開いたまま持つ子 (中継プロセス) を通した、daemon との繋ぎっぱなしの接続 1 本にまとめる

- Status: Accepted (2026-12-07、kawaz 裁定) — 🚧 進行中 (段 1〜5 済み)
- Date: 2026-12-07

## Context

hooks module と daemon のやりとりは、向きと用途ごとに別の口を通っている。

| やりとり | 口 | 定めた DR |
|---|---|---|
| module → daemon の依頼 (tool の `send` / `peers` / `launch` / `comment_reply` / agy、セッションの事実、会話の行の push、案内の URL、event の見本の知らせ、daemon の依頼への返事) | state dir の `http.sock` の `POST /op`。1 要求 1 接続で、要求ごとに hello を作り、相手の pid を `sessions/<pid>.json` と照らす | [DR-0046](./DR-0046-module-op-over-http.md) |
| daemon → module の依頼 (`prompt.send`、`session.facts`、`agent.send`、`turn.abort` 等) | module が `$.process.spawn` で起こすサイドカー (`ccmsg sidecar`) が `<state dir>/sidecars/<sid>.<run id>.sock` を bind し、daemon がそこへ connect して依頼の行を書き、サイドカーが stdout に写す。返事は上の `POST /op` の `sidecar_reply` | [DR-0035](./DR-0035-user-input-via-composer-fill.md) §3 |
| run の生存 | サイドカーが `daemon.sock` に張ったままの接続で `sidecar_hello` を名乗り、daemon はその接続が開いている間を run の生存とする | DR-0035 §3 |
| CLI の起動 | セッションの開始と `/clear`・`/resume` の `ccmsg sidecar begin`、tool `permit` の `ccmsg sidecar permit`、`describe` の `ccmsg version` (どれも `$.process.run`) | [DR-0039](./DR-0039-all-mods-and-typed-tools.md) §2・§4、[DR-0040](./DR-0040-permit-request-tool.md)、DR-0035 §3 |

口が分かれているので、同じ「module と daemon が話す」ための仕掛けを、それぞれの口が別に持っている。

- サイドカー (`packages/cli/src/sidecar.ts`): 自分の socket の bind と後始末 (0600、bind 前の unlink、inode で自分の socket かを確かめてから消す)、daemon への名乗りの繋ぎ直し (250 ms から 5 秒)、harness の死を stdout の socket の終わりで知る工夫 (`$.process.spawn` の子は stdin が最初から閉じている)、名乗りのたびに state file から所在を読むこと
- daemon: `POST /op` の HTTP の自前の読み (`http1.ts`)、要求ごとの hello と pid の照合、同じ process が以前に走らせた session id の記憶 (`op-http.ts` の `PeerSessions`)、サイドカーの socket への connect と書き込み (`sidecar-call.ts`)、run と harness の process の対応付け (`sessions/<pid>.json` の startedAt が run の開始に最も近い行、`sidecar-runs.ts`)
- module: サイドカーの起こし直し (`hooks/sidecar.ts`、500 ms から倍にして 30 秒まで)、`daemonOp` の結果の 4 分類 (`hooks/daemon-op.ts`)、行の push と事実の送りの直列化

Claude Code 2.1.336 の `$.process.open` は、stdin と stdout を開いたままの子を hooks module に持たせる。子を介せば、module は長く張る双方向の stream を 1 本持てる。

kawaz 2026-12-05〜07 の裁定:

- module と daemon の間のやりとりを、`$.process.open` の子を通した daemon との繋ぎっぱなしの接続 1 本にまとめる (「絶対そのほうがシンプル」)
- 子は判断を持たない中継プロセスにし、名乗り・依頼と返事の対応付け・起こし直しは module に寄せる
- 新しい経路は今の経路に足し、古い口を消す基準を決めておく
- `-p` で起動したセッションは ccmsg で管理しない (2026-12-07「-p 起動分は ccmsg で管理しねーだろ」)

### 実測 (Claude Code 2.1.337、[findings 2026-12-05-process-open-stdio](../findings/2026-12-05-process-open-stdio.md)。2.1.336 の実測は rules リポの reference `claude-mods/dollar-api`)

- `$.process.open({ argv })` は `{ token, pid }` を返し、`send` / `read` / `end` / `close` が token で動く。`cat` との 200 往復は 73 ms / 93 ms (1 往復 0.4〜0.5 ms)
- `nc -U` を子にして Unix socket の server と双方向に話せた。絶対 path (約 150 byte) を渡すと `nc` が exit 1 になった (`sun_path` の長さ)
- 子を持ったまま claude の process を `kill -9` すると、約 1 秒以内に子の stdin が EOF になった (1 回)。子は claude と別の process group に居た
- 子は開いた hook が返った後も生き、同じ load の別の hook から同じ token で使える (reference、2.1.336 の対話)。寿命は token を持つ load で、plugin の hot reload・unload・`-p` の完了・対話の `/exit` で子は終わる (同)
- `read` の 1 piece は子の書き込みの単位で、行の単位でも `send` の単位でもない。UTF-8 でない byte を text で読むと U+FFFD に置き換わる (同)
- `send` は 1 回 4 MiB までで、呼んだ順に書き、待ちが 256 件か 16 MiB を超えると reject する (同)
- `open` と各 `send` は `process.spawn` の event としても上がり、それを hook する plugin は `input` を書き換えたり、その `send` を断ったりできる (同)
- 2.1.335 と 2.1.334 には `$.process.open` が無く、呼ぶと TypeError になる (同)

## Decision

### 1. 接続: module が中継プロセスを 1 つ持ち、daemon とのやりとりをそこに流す

- module は `$.process.open` で子を 1 つ起こし、token を module の state に持つ。この子を **中継プロセス** と呼ぶ。中継プロセスは daemon の Unix socket に繋ぎ、module は `send` で書き、`read` で読む
- module → daemon の依頼、daemon → module の依頼とその返事、run の生存を、この 1 本の接続に流す。daemon は接続が開いている間をその run の生存とする (サイドカーの名乗りの接続と同じ扱い)
- 中継プロセスは `daemon.sock` に繋ぎ、wire に module の run の名乗りを足す (Q1 の A)。接続の上の行の形は Q2 の推しのとおり

### 2. 中継プロセスは判断を持たない

- 中継プロセスは ccmsg の CLI の subcommand にする (名前は段 1 で決める)。module は `<plugin root>/bin/ccmsg` を argv に起こす
- 中継プロセスがするのは次だけ:
  - daemon の socket に繋ぐ
  - stdin に来たものを socket に流す
  - daemon から来たものを stdout に流す
  - stdin が閉じたら終わる
  - 接続が切れたら終わる
- 中継プロセスは名乗らず、流すものの中身を読まず、繋ぎ直さず、daemon を起こさない。依頼の種類や名乗りの中身が増えても中継プロセスは変わらない (サイドカーを「書かれた行を写すだけ」にした DR-0035 §3 と同じ考え)
- `nc -U` は使わない。実装が環境ごとに違い、長い path を渡せない (実測)。CLI (Bun) は `sun_path` を超える path のままで connect できる (macOS の実測、DR-0035 §3、[findings 2026-10-18-unix-socket-long-path-bun](../findings/2026-10-18-unix-socket-long-path-bun.md))
- harness の死は stdin の EOF で知る (実測)
- サイドカーの次の役は無くなる:
  - 自分で bind する socket (`<sid>.<run id>.sock`) と `sidecars/` の置き場
  - daemon からサイドカーへの connect
  - stdout の socket の終わりで harness の死を知る工夫
  - 子の中の繋ぎ直し
- 中継プロセスの subcommand の help は「hooks module が起こす子」に留め、接続の上の行の形はエージェントが普段読む面 (skill、案内、CLI の help) に書かない (DR-0035 §4 と同じ扱い)

### 3. 名乗り・対応付け・起こし直しは module が持つ

- **名乗り**: module が名乗りの行を書く。運ぶのは、`POST /op` の hello が運ぶもの (session id、`ccmsg_version`、`protocol`) と、サイドカーの `sidecar_hello` が運ぶもの (run id、run の開始、`CLAUDE_CONFIG_DIR`、自分の端末と確かめた `HYOUI_SESSION_ID`)。所在 (cwd / repo root / branch) を誰が名乗るかは Q4
- **依頼と返事の対応付け**: module が依頼ごとに id を振り、返事をその id で、待っている呼び出しに返す (request_id による多重化)。daemon の wire は同じ接続の要求を並行に処理し、返事に `request_id` を付けて返す (`server.ts` の `handleRequest`)
- **起こし直し**: 中継プロセスが終わったら module が起こし直し、名乗り直す。連続して終わる間は間隔を空ける (サイドカーの起こし直しの backoff と同じ考え)。module の unload では起こし直さない
- **daemon を起こさない**: 中継プロセスも module も daemon を起こさない。daemon が居なければ中継プロセスは繋げずに終わり、module は起こし直しを続けて、次に立った daemon に名乗る。人が止めた daemon を、セッションの寿命の中で動き続ける口が蘇らせないという [DR-0002](./DR-0002-daemon-supervision.md) §2 の約束は変えない。daemon が立つ契機は `ccmsg sidecar begin` (セッションの開始と `/clear`・`/resume`) と人の CLI。tool `permit` も中継プロセスの接続で頼み、daemon を起こさない (段 5)

### 4. 頼み手: 中継プロセスの process の親

- daemon は接続を受けた時に、相手の process (中継プロセス) の pid を kernel から読む (`peer-pid.ts`)。その親の pid を Claude Code の process とし、その pid の `<config dir>/sessions/<pid>.json` を daemon が届く config dir の中で探して、名乗りの session id と照らす
- 確かめるのは接続の時に 1 回
- 見つからない相手、名乗りと違う相手は `unknown_peer` で断る (DR-0046 §3)
- pid の再利用で取り違える性質 (issue `2026-11-27-http-op-peer-pid-reuse`) は変わらない。その issue の裁定はこの DR では行わない
- 守れる範囲と守れない範囲は DR-0046 §5 のまま (同じ uid の悪意あるプロセスを止める線ではない)
- 親の pid の読み方と、中継プロセスの親が Claude Code の process であることの確認は Q7

### 5. 今の経路に足す。古い口は基準を満たしてから消す

- 新しい経路は今の経路を置き換えずに足す。この DR より前の版で起動したセッションの module は、`http.sock` とサイドカーの socket を使い続ける。daemon は古い口を開けたままにして、両方の版の module を同居させる
- daemon は版ごとの分岐を持たない。扱いは、どの口にどの名乗りで来たかで決まり、module の版の値では決めない
  - daemon からの依頼の届け先 (段 4): 中継プロセスの名乗り (`module_hello`) が `takes_requests` を持つ run には、その接続に書く。持たない名乗り (段 1〜3 の module。サイドカーでも名乗る) の run と、サイドカーだけが名乗る run には、サイドカーの socket に書く。段 1〜3 の module は中継プロセスを daemon の再起動の後にサイドカーより先に名乗り直すことがあり、名乗った口の数や順で分けると、その間の依頼が読まれない口に書かれるため、名乗りが言う
- [DR-0002](./DR-0002-daemon-supervision.md) §4 は「後方互換は原則実装しない。必要に見えた時は kawaz に相談する」と定める。古い口を残すのは kawaz の裁定で、互換のための分岐を足すのではなく、既にある受け口を消す時期を次の基準まで遅らせる
- 古い口は daemon が持つ 2 つ: `http.sock` の `POST /op` と、サイドカーの受け口 (`sidecar_hello` の名乗りと、`sidecars/` の socket への connect)
- CLI の `ccmsg sidecar` と `ccmsg sidecar permit` は daemon の口ではない。古い版の module は自分の版の CLI を呼ぶ (DR-0046 §8) ので、新しい版の module が使わなくなった段 (4 と 5) で新しい版の CLI から削った (常駐の `ccmsg sidecar` は段 4、`ccmsg sidecar permit` は段 5)
- 古い口を消す基準:
  - 段 5 まで終わり、新しい版の module が古い口を使っていない
  - 古い口を使う版の module のセッションが生きていないことを、daemon が確かめられる。daemon は hello で各セッションの `ccmsg_version` を知る。確かめ方と見せ方は Q10
  - 消す版を決め、その版より前の module のセッションは起動し直しが要ることを、この DR と CHANGELOG に書く (DR-0002 §4「互換を切る場合は意図的な判断として DR に理由を書く」)

### 6. 移す順

各段で、実機の対話セッションで確かめてから次へ進む。

| 段 | 移すもの |
|---|---|
| 1 | 中継プロセス (CLI の subcommand)、module の中継プロセスの起こし方と起こし直し、新しい名乗り、daemon の受け口と頼み手の確かめ |
| 2 | 回数の多い `transcript_push` と `sidecar_reply` |
| 3 | セッションの事実 (`session_facts`)、tool `send` (`send_message`)、tool `peers` (`peer_list`)、agy (`agy_models` / `agy_run` / `agy_status` / `agy_abort`) |
| 4 | daemon からの依頼 (サイドカーの socket を通っているもの: `prompt.send`、`describe`、`session.facts`、`agent.append`、`agent.send`、`agent.wake`、`notice.append`、`request.override`、`turn.abort`、`session.rename`、`fork.ask`、`fork.stop`) |
| 5 | tool `permit` (`ccmsg sidecar permit` の `$.process.run`) |
| 6 | daemon の古い口を消す (§5 の基準) |

- 段 1〜3 の間、新しい版の module は中継プロセスとサイドカーの両方を持つ。この間の run の数え方と、上の表に名前の無い依頼をどの段で移すかは Q9
- 段 1 で確かめること: findings の未確認 (対話のセッションで hook が返った後も同じ token を使い続けること、数時間張った時の挙動、`send` の待ちの上限)、Q7
- 段 3 の前に確かめること: hook の中で返事を待つ時の予算 (Q12)

### 7. `-p` で起動したセッションでは module は何もしない

- `-p` (headless / SDK) のセッションは ccmsg で管理しない。module は中継プロセスを起こさず、`ccmsg sidecar begin`・セッションの事実の送信・`transcript_push`・event の見本 ([DR-0070](./DR-0070-mods-event-samples.md)) もしない
- 判定は module が今持つもの (`hooks/session-lifecycle.ts`、`hooks/sidecar.ts`):
  - `session.start` の入力が `isInteractive === false` か `surface === null` なら composer を持たない
  - hot reload の後に `command.run` が先に来た時は、`$.session.surfaces()` が空なら composer を持たない
- desktop アプリの Claude のセッションはこの判定に当たらない見込みで、確かめを待たずに進める (kawaz 2026-12-07、Q8)。当たると分かったら判定を直す

### 8. 要る Claude Code の版

- 中継プロセスは `$.process.open` を使うので、Claude Code 2.1.336 以降が要る。README の最低版を 2.1.336 に上げる
- plugin の manifest に `engines` は書かない。DR-0039 Consequences と [DR-0060](./DR-0060-btw-mode.md) のとおり、`engines` は ccmsg の install の経路では効かない
- 2.1.335 以前で `$.process.open` が無い時、module は中継プロセスを起こさず debug の log に 1 行残す。daemon との経路が無いので、module の無いセッションと同じに見える (別の経路へ落とさない)

## Open Questions

Q1〜Q6・Q9 は推しのとおりに決めた (統括、2026-12-07。kawaz の方針の中の実装の判断)。Q7・Q11 は実測と §8 で決着した。Q8 は kawaz の判断で閉じた。Q12 は段 3 の実機の実測と統括の判断 (案 B) で決めた。残るのは Q10 (段 6 の前に決める)。

### Q1. 中継プロセスが繋ぐ先

推し: A。

| 軸 | A: `daemon.sock` に繋ぎ、wire に module の run の名乗りを足す | B: state dir に別の socket を足す |
|---|---|---|
| 行の形 | wire の 1 行 1 JSON のまま。DR-0046 §1 が `http.sock` を分けた理由は「同じ socket で HTTP も話すと先頭の数バイトで判別することになる」で、中継プロセスは wire の行を話すので当たらない | wire の行を話すなら、socket を分ける理由は行の形には無い |
| 頼み手の決め方 | `daemon.sock` の hello は自己申告 (DR-0046 §8)。同じ口に、自己申告の接続 (人の CLI 等) と、pid で確かめる接続 (中継プロセス) が並ぶ。確かめるかどうかは名乗りの種類で決まる | その socket に来る接続は全部中継プロセスなので、「接続を受けたら pid を読む」を socket の決まりにできる (`http.sock` と同じ形) |
| 新しい口を持たない古い daemon に当たった時 | 名乗りが知らない request として断られる。それを `outdated` と読む | socket の file が無い。DR-0046 §6 と同じ見分けになる |
| 古い口を消した後に daemon が持つ socket | `daemon.sock` の 1 つ | `daemon.sock` と新しい socket の 2 つ |
| daemon に足すもの | 名乗りの op 1 つと、名乗りの時の pid の読み (`daemon.sock` の listener は `Bun.listen` で、接続の `fd` に届く) | listener 1 つ (bind、0600、起動時の unlink、shutdown の順) と同じ名乗り |

A を推す理由: socket を分ける DR-0046 §1 の理由が当たらず、古い口を消した後に daemon の socket が 1 つになり、接続単位の仕掛け (要求の並行処理と `request_id`、接続が閉じた時の後始末 `removeConn`、接続への push) がそのまま使える。kawaz の判断が要る点: 自己申告の hello と pid で確かめる名乗りが同じ socket に並ぶことを良しとするか。

### Q2. 接続の上の行の形 (多重化)

推し:

- module → daemon: wire の request (`{ op, ..., request_id }`)。`request_id` は module が接続の中で一意に振り、wire の返事を `request_id` で、待っている呼び出しに返す
- daemon → module の依頼: サイドカーの依頼の行 (`{ v, op, id, args }`、DR-0035 §3) の中身を変えず、wire の event の行 (`ev` を持つ行) に包んで同じ接続に書く。返事は op `sidecar_reply` のまま。依頼の `id` は daemon が振り、`request_id` とは別の欄なので混ざらない
- 段 4 で決めた形: daemon → module の依頼は `{ "ev": "module_request", "sid": <宛てのセッション>, "request": <依頼の行の中身> }`。`sid` は daemon が依頼を書いた時にその接続で run が名乗っていた id で、module はこれで前の id 宛ての依頼を見分ける (`/clear` の直後に届いた `prompt.send` は `session_changed`)。module は返事を依頼が来た接続に書き、daemon は接続に書いた依頼の返事をその接続からだけ受ける (Q3、Q6)
- 行の push (`transcript_push`): 前の返事を待ってから次を送り、待つ間の行を 1 回にまとめる今の直列 ([DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §2) を保つ。daemon は同じ接続の要求を並行に処理するので、返事を待たずに続けて書くと行の順が保たれない

決めること:

- 行の境界と文字: `read` の piece は行に揃わないので module が行に組み立てる。多バイト文字の途中で piece が切れると、text の読みでは置換文字になる。中継プロセスが行の終わりごとに書く形と、module が `as: 'bytes'` で読んで自分で復号する形のどちらで防ぐかを、段 1 で実機で確かめて決める (hooks module の中で使える復号の手段も未確認)
- 大きさ: `send` は 1 回 4 MiB まで。`http.sock` は 8 MiB の body まで受けている。4 MiB を超える行 (まとめた push、大きな tool の結果) を分けるか断るか
- `send` が `process.spawn` の event として上がること: ccmsg 自身の `*` の hook (event の見本) と、`process.spawn` を hook する他の plugin を、行ごとに通る。往復の費用 (実測の 0.4〜0.5 ms は、隔離した config dir で probe の mod だけを読んだ時の値) と、見本が中継プロセスへの `send` を取らないようにする扱い

### Q3. session id が変わった時 (`/clear`・`/resume`) の名乗り直し

推し: 中継プロセスを起こし直さず、同じ接続に新しい id の名乗りを書く。

- サイドカーを id ごとに起こし直しているのは socket の名前が session id を含むからで、中継プロセスには当たらない
- daemon は名乗りのたびに、接続の時に読んだ pid の `sessions/<pid>.json` を読み直して新しい id と照らす (`/clear` の後は同じ file の `sessionId` が変わる、DR-0046 の実測 1 回)。§4 の「接続の時に 1 回」は pid を読む回数とする
- 古い id に届いた依頼への返事: daemon は依頼を書いた接続から返った返事を受ける。そうすれば、同じ process が以前に走らせた id の記憶 (`PeerSessions`、DR-0046 §3 の例外) は新しい口には要らない
- 古い id に届いた `prompt.send` を新しいセッションに入れない世代の仕組み (`hooks/session-lifecycle.ts`) は変えない
- 別の案: id が変わるたびに中継プロセスを起こし直す。接続と session id が 1 対 1 になるが、起こし直す間は daemon の依頼が届かず、古い id への返事が別の接続から来るので DR-0046 §3 の例外が残る

### Q4. 所在 (cwd / repo root / branch) を誰が名乗るか

- 所在は `ccmsg sidecar begin` が state file (`<state dir>/sessions/<sid>.json`) に書き、CLI が session として hello する時 (begin 自身、サイドカーの名乗りのたび) に読んで載せている (DR-0039 Consequences)。サイドカーは daemon が再起動した後の名乗り直しでも state file を読むので、所在が戻る
- 中継プロセスは中身を読まず、module は `repo_root` と `branch` を持たない (DR-0046 Alternatives「module が所在を名乗る」)。サイドカーが無くなると、daemon の再起動の後に所在を名乗る hello が無くなり、登録簿 ([DR-0034](./DR-0034-peer-socket-injection.md) §5) から導ける cwd だけが残る
- 推し: module が名乗りの前に state file を `$.fs.read` で読んで載せる

| 軸 | module が state file を読んで名乗りに載せる | 名乗りが所在を持たない時、daemon が state file を読む |
|---|---|---|
| 名乗りの持ち主 | 名乗りは module が持つ (§3) という裁定のまま。daemon の hello の読み方 (所在は 1 組で、名乗るか名乗らないか) は変わらない | 所在だけ daemon が補う。hello の処理に file の読みが足される |
| state dir の引き方 | module は state dir を既に組み立てている (`stateDirOf`) | daemon は自分の state dir を読む |
| begin が書き終わる前の名乗り | file がまだ無く、所在を載せられない。begin 自身の hello が所在を届ける今の順序に頼る | 同じ時点では file が無い。begin 自身の hello に頼るのは同じ |

どちらも「中継プロセスは中身を読まない」を保てる。

### Q5. daemon が居ない間と、再起動の時

決まっていること (§3): 中継プロセスも module も daemon を起こさない。

決めること:

- 起こし直しの間隔: サイドカーは 1 つの process の中で 250 ms から 5 秒の間隔で connect を繰り返す。中継プロセスは繋げなければ終わるので、daemon が居ない間は起こし直しのたびに CLI の process が 1 つ起きる (bun の起動を含めて 1 回 0.1〜0.3 秒、DR-0046 Context)。間隔の上限が、daemon が立ってからセッションが名乗るまでの最長の待ちになる (その間は no_module に見える)
- 起こす前に、module が socket の file の有無を `$.fs.exists` で見て、無ければ中継プロセスを起こさない形にするか
- 再起動した daemon への名乗り直しで、daemon が `session.facts` を問い、transcript の追いつき (DR-0045 §3) を始める起点を、サイドカーの `sidecar_hello` から中継プロセスの名乗りに置くこと
- daemon が止まる時に接続へ送る `{ ev: "restarting" }` を module が読み捨てること
- 新しい口を持たない古い daemon に当たった時: 移した依頼を古い口へ落とさず、`outdated` として返す (推し。DR-0046 §8 と同じで、セッションの開始の `sidecar begin` が古い daemon を置き換える。別の経路へ落とす形は DR-0039 §7・DR-0045 §5 が持たないと決めている)

### Q6. 中継プロセスが終わった時に、送りかけの要求をどう返すか

推し:

- `send` が済んだ後、返事の前に中継プロセスが終わった要求は、届いたか分からないもの (`daemonOp` の `unanswered`) として、待っている呼び出しに返す
- 中継プロセスが居ない間 (起こし直しの待ち) に来た依頼は、何も送っていないもの (`no_daemon`) として返す
- module は送り直さない。行の push は捨て、次の名乗りの追いつきで daemon が jsonl から拾う (DR-0045 §2・§3)。事実は名乗りの時に daemon が問う。tool は「確かめられなかった」を model に返す (DR-0046 §6 の文)
- daemon の依頼への返事を書く前に中継プロセスが終わった時は、返事を捨てる。daemon は接続が閉じた時点で、その接続に書いた依頼を未確認とする

### Q7. 親の pid の読み方と、中継プロセスの親が Claude Code の process であること

- 実測 (2.1.337、`-p`、2 回): `$.process.open` で起こした `sh` の `$PPID` は、`$.process.run` で起こした `sh` の `$PPID` (claude の pid) と同じで、`open` が返す `pid` は子自身の `$$` だった
- launcher (`bin/ccmsg`) は `exec bun run` で bun に置き換わるので、socket に繋ぐ process は `open` が返す `pid` と同じになる見込み。段 1 で中継プロセスそのもので確かめる
- daemon が別の process の親の pid を読む手段 (外部コマンドを起こさない読み方。macOS は `proc_pidinfo`、Linux は `/proc/<pid>/stat`) は段 1 で決める

### Q8. `-p` の判定と desktop アプリのセッション

- §7 の判定で、desktop アプリの Claude のセッションが composer を持つ側に入るか未確認
- ccmsg は desktop のセッションの終了と再起動を扱っている ([DR-0028](./DR-0028-session-kill.md))
- reference `claude-mods/dollar-api` は `$.process` を「CLI の session のみ」と書く。desktop のセッションで `$.process.open` が使えるか、今のサイドカー (`$.process.spawn`) が動いているかも未確認
- kawaz 2026-12-07: desktop のセッションが巻き込まれることは無いと見て、確かめを待たずに進める。食い違いが見えたら §7 の判定を直す

### Q9. 移す順の細部

- §6 の表に名前の無い依頼: tool `launch` (`launch_tool`)、tool `comment_reply`、案内の URL (`ping`)、event の見本の知らせ (`event_samples`)、`describe` が版を読む `ccmsg version` の起動。推し: `launch_tool`・`comment_reply`・`ping`・`event_samples` は段 3、`describe` の版は段 4 (module は plugin の `package.json` から版を読めるので、CLI を起こさずに答えられる。`hooks/daemon-op.ts` の hello と同じ読み)
- `ccmsg sidecar begin` は移さない (推し)。state file を書いて daemon を起こす役で、接続は daemon が居ないと張れない (DR-0046 §7 と同じ理由)
- 段 1〜3 の間、新しい版の module は中継プロセスとサイドカーの両方で同じ run を名乗る。daemon が run を 1 つと数え、依頼の届け先を段 4 で中継プロセスに切り替える扱い。段 4 から新しい版の module はサイドカーを起こさない

### Q10. 古い版の module のセッションが生きていないことの確かめ方

- 材料の注意: daemon がセッションごとに持つ `ccmsg_version` (`PeerInfo.ccmsg_version`) は最後に受けた hello の版で、そのセッションの id を名乗る CLI の hello でも変わる。module の版そのものではない
- 案:
  - 古い口で名乗っている run (サイドカーの `sidecar_hello`) が 1 つも生きていないことを見る
  - 名乗りが運ぶ版を run ごとに持ち、消す版より前の版の run が居ないことを見る
- 見せる場所 (`ccmsg status`、`ping` の返事、webui) も決めていない

### Q11. `engines`

§8 で決着した。`engines` は書かず、DR-0039 Consequences と DR-0060 の記述のまま。reference `claude-mods/develop` の実測 (2.1.323) では、`engines` が効くのは cache に複製して install する経路だけで、local folder の marketplace と `--plugin-dir` は範囲外でも読む。

### Q12. hook の中で返事を待つ時の予算と上限

決めたこと (統括、2026-12-07、案 B): tool の hook が返事を待つ op は、daemon が `TOOL_REPLY_WAIT_MS` (8 秒) までに答える。それまでに終わらない仕事は続け、`running` か `unconfirmed` で答える。module の待ちの上限は op ごとに、daemon の側の期限より長くする。

#### 予算 (段 3 の実測)

- tool の handler (`tool.call`、agy の `tool.run`) と案内 (`prompt.submit` の前の `ping`) は、hook の中で daemon の返事を待つ。`POST /op` ではこの待ちは `$.http.fetch` の待ちで、hook の 10 秒の予算に数えられなかった。中継プロセスでは、返事を待つのは module の中の Promise で、中継プロセスの読みのループが返事の行を受けて解く
- 段 3 の実機 (対話のセッション、2.1.337) では、`tool.call` の hook が中継プロセスの返事を 12 秒待つと、10 秒で `hook failed closed … (tool.call; its .catch answered)` になった (2 回)
- 切り分け (同じ版、対話、`command.run` の hook で 12 秒待つ、各 1 回、[findings 2026-12-07-pipe-stage3](../findings/2026-12-07-pipe-stage3.md)):
  - 別の hook (session.start) が始めた読みのループが解く Promise を待つ: 10 秒で `ran past its 10s budget`
  - 同じ hook の中で始めた読みのループが解く Promise を待つ: 12 秒で最後まで走った
  - 前者に加えて、同じ hook の中で `$.process.run` を未決にしておく (待つ・待たないのどちらも): 12 秒で最後まで走った
- 読み: 予算は、その hook 自身の `$` の呼び出しが未決の間は数えない。中継プロセスの読みのループは session.start の hook の `$` で走るので、他の hook がその返事を待つ時間は数えられる。段 1 の後の実測 ([findings 2026-12-05-process-open-stdio](../findings/2026-12-05-process-open-stdio.md) の追加の実測) は読みのループを同じ hook の中で始めた形で、この条件には当たらない
- 採らなかった案:
  - A (返事を待つ間、その hook の `$` の呼び出しを 1 つ未決にしておく): host の予算の数え方という文書に無い挙動に頼る
  - C (今のまま受け入れる): 10〜15 秒かかった launch の結果が model に届かなくなる (段 3 の前は 15 秒まで同期で返った)

#### daemon の待ち (`TOOL_REPLY_WAIT_MS`、protocol の `module-op.ts`)

- 8 秒。hook の 10 秒から、hook が頼む前の自分の処理、中継プロセスの往復 (数 ms)、host の worker の行き来に 2 秒を残した
- `launch_tool`: 起動コマンドの終わりを 8 秒まで待ち、超えたら `running` (DR-0018 §3.7。15 秒から下げた)
- `agy_run`: 受け付けたか断ったかを 8 秒まで待ち、超えたら `running`。決まった時に、受け付けた結果か断りの文を `launch` と同じ経路で呼んだ会話に入れる (DR-0066 §6)。agy の `init` の待ち (15 秒) はそのまま
- `send_message`: 配送の終わりを 8 秒まで待ち、超えたら宛先を `unconfirmed` で答える (tool は今の「届いたか確かめられなかった」の文を返す)。配送は続け、終わった結果は daemon.log に書く。会話には知らせない (送った側は「まず相手の返事を待つ」と言われていて、届いた知らせで起こすと turn が増えるだけ)
- 他の tool の op (`peer_list`・`permit_request`・`comment_reply`・`agy_status`・`agy_abort`) は、daemon が自分の待ちを持たないか、8 秒より短い (`agy_abort` は 5 秒)

#### module の待ちの上限 (`hooks/module-pipe.ts` の `PIPE_REPLY_WAIT_MS`)

| op | 上限 | 理由 |
|---|---|---|
| `send_message`・`peer_list`・`launch_tool`・`permit_request`・`comment_reply`・`agy_run`・`agy_status`・`agy_abort` | 9 秒 | daemon が 8 秒までに答える。その 1 秒上で、hook の 10 秒の内に module の「返事が無い」の文を返せる |
| `agy_models` | 20 秒 | 一覧が `agy models` の読み (15 秒) を待つことがある。その 5 秒上。hook は待たない (名乗りの後に登録し、turn の始まりでは待たずに登録し直す) |
| `ping` | 3 秒 | prompt を止めて待つので、daemon の都合によらず 3 秒 (DR-0046 §6) |
| `transcript_push`・`sidecar_reply`・`session_facts`・`event_samples` | 10 秒 | hook は待たない。daemon は読んだその場で答え、自分の待ちを持たない |

- 上限を超えた依頼は `unanswered` で、遅れて来た返事は捨てる。事実と行の push は前の送りの返事を待ってから次を送るので、上限が無いと返事の無い 1 つが後ろを止め続ける
- 案内の `ping` は、run の名乗りが通るのを先に待つ (`namedWithin`、最長 3 秒。daemon の socket が無ければ待たない)。prompt を付けて起動したセッション (`launch` の `prompt` 等) は名乗りより先に最初の prompt を出し、待たないと `ccmsg_url` の行が落ちる。この待ちは `prompt.submit` の hook の中で最長 6 秒になり、予算の内
- agy の tool の登録は、session.start で待たず、名乗りが通った時に一覧を問う (`whenNamed`)。名乗りの前は daemon に問えないため

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| 今の経路のまま (`POST /op` とサイドカー) | 1 つのやりとりのための仕掛け (名乗り、頼み手の照合、繋ぎ直し、harness の死の検知) を、それぞれの口が別々に持ち続ける |
| `POST /op` に keep-alive を足す (DR-0046 Alternatives の案) | daemon → module の向きを運べない。サイドカーと run の名乗りの接続が残る |
| 中継プロセスを `nc -U` にする | 実装が環境ごとに違い、長い path を渡せない (実測) |
| `$.http.stream` で長い接続を持つ | `$.http` は 4 MiB と timeout の枠の下にあり、長く張る接続を置けない (reference `claude-mods/dollar-api`) |
| 子に名乗りと繋ぎ直しを持たせる (サイドカーの形のまま stdin を足す) | 接続が切れたことが module に見えず、名乗り直しと送りかけの要求の扱いを子と module の両方が持つ。名乗りの中身が変わるたびに子も変わる |
| 新しい経路で今の経路を一度に置き換える | 動いているセッションには起動した時の版の module が残り (DR-0002 §4)、そのセッションの口が一斉に通らなくなる |
| daemon が module の版を見て扱いを分ける | 版ごとの分岐が daemon に残り、消す時に分岐の数だけ確かめることになる。口ごとに受け口を分ければ、消すのは口 1 つ |
| `-p` のセッションでも中継プロセスを起こす | `-p` で起動したセッションは ccmsg で管理しない (kawaz 2026-12-07) |

## Consequences

- 古い口を消した後に無くなるもの: `http.sock` と HTTP の自前の読み、要求ごとの hello と pid の照合、`sidecars/` の置き場とサイドカーの socket、daemon からサイドカーへの connect、run と process の対応付けの推定 (run の process は §4 で確かめた pid になる)。CLI の `ccmsg sidecar` (常駐) は段 4 で、`ccmsg sidecar permit` は段 5 で削った。`PeerSessions` が無くなるかは Q3 による
- セッションごとの子の process は 1 つのまま (サイドカーが中継プロセスに替わる)。tool `permit` の呼び出しごとの CLI の process は段 5 で無くなった
- 段 5 の後、tool `permit` は daemon を起こさない。daemon が居なければ、許可依頼を出していないと返す (`send` / `peers` と同じ、DR-0046 §6)。daemon が立つ契機は `ccmsg sidecar begin` と人の CLI になる
- hello と頼み手の照合は、要求ごとから接続ごとになる (名乗り直しの時に照らし直すかは Q3)
- process の終わり際の `POST /op` は、照合が通らずに断られる (issue `2026-12-01-event-samples-exit-not-taken`。`sessions/<pid>.json` が先に消えていると読める)。接続の時に確かめる形では要求ごとに照合し直さないが、終わり際の知らせが届くようになるかは、中継プロセスが先に閉じられないかを含めて未確認
- daemon が居ない間、module は起こし直しのたびに CLI の process を 1 つ起こす (Q5)
- daemon の再起動の後、セッションが名乗り直すまでの待ちは module の起こし直しの間隔で決まる (Q5)
- `-p` のセッションは、daemon に事実も会話の行も送らなくなる。daemon と webui には登録簿 (DR-0034 §5) の行として出るが、module の事実 (名乗る model、context window、応答中か)、Timeline の live の更新、event の見本を持たない。transcript の全体の読みから出る値 ([DR-0053](./DR-0053-session-row-values-from-transcript.md)) と履歴の読みは残る
- 中継プロセスへの `send` は行ごとに `process.spawn` の event として他の plugin の hook を通る (Q2)
- 会話の行の push の中身と、daemon が行から起こす副作用 (DR-0045 §6) は変わらない。変わるのは行を運ぶ経路だけ
- hook の中で返事を待つ依頼は、待ちが `$.http.fetch` の待ちでなくなり、hook の 10 秒の予算に数えられる。daemon は tool の hook が待つ op に `TOOL_REPLY_WAIT_MS` (8 秒) までに答え、それを超える仕事は後で会話に知らせるか unconfirmed で答える (Q12。DR-0018 §3.7・DR-0066 §6 の本文は直した)
- 2.1.335 以前の Claude Code では中継プロセスを起こせない (§8、Q11)
- 置き換わる判断 (本文は実装が進んだ段で直す):
  - DR-0035 §3: サイドカーの全体 (socket の bind、名乗りの接続と繋ぎ直し、harness の死の検知、module の起こし直し、run と process の対応付け)、返事と事実の送り方、「composer を持たないセッション (`-p` / SDK) も送る」
  - DR-0046: 口 (§1・§2)、頼み手を要求ごとに決めること (§3)、module 側の client (§6)、移さないとしたもの (§7 の `sidecar permit` と daemon → module の向き)
  - DR-0039: §3 の「待ち方」(`POST /op` の返事の待ちと host の 30 秒)、§4 の module の transport、§7 の no_module の判定の材料 (「サイドカーが生きている run」)
  - DR-0045: §2 の push の経路、§3 の live の起点 (`sidecar_hello`)
  - DR-0002: §2 の「module が CLI を起こすのは 2 つ」とサイドカーの繋ぎ直し、§4・§5 のサイドカーの名乗り直しと daemon が立つ契機の記述
  - DR-0040: `permit` の CLI の経路
  - DR-0070: `-p` のセッションでも見本を集めること
- 触る範囲: hooks (中継プロセスの持ち方、名乗り、対応付け、各依頼の送り先、`-p` の判定)、CLI (中継プロセスの subcommand、段 4 と 5 でサイドカーと `sidecar permit` の削除)、protocol (名乗り、daemon の依頼を運ぶ行)、daemon (受け口、頼み手の確かめ、run の帳簿、依頼の届け先、段 6 で `http.sock` とサイドカーへの connect の削除)、README の最低版 (§8)

## 関連

- [findings 2026-12-05-process-open-stdio](../findings/2026-12-05-process-open-stdio.md) — `$.process.open` の実測
- [DR-0035](./DR-0035-user-input-via-composer-fill.md) §3 — サイドカー、依頼の行、セッションの事実
- [DR-0046](./DR-0046-module-op-over-http.md) — `http.sock` の `POST /op`、頼み手の決め方
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) §2〜§4・§7 — module の event、tool、transport、no_module
- [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §2・§3・§6 — 行の push、live の起点、副作用
- [DR-0002](./DR-0002-daemon-supervision.md) §2・§4 — daemon を起こす契機、版と互換の方針
- [DR-0034](./DR-0034-peer-socket-injection.md) §5 — `sessions/<pid>.json` の登録簿
- [DR-0028](./DR-0028-session-kill.md) — desktop アプリのセッションの終了と再起動
- [DR-0070](./DR-0070-mods-event-samples.md) — event の見本
- issue `2026-11-27-http-op-peer-pid-reuse` — pid の再利用で頼み手を取り違える性質
- issue `2026-12-01-event-samples-exit-not-taken` — process の終わり際の照合
