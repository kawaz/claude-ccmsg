# 「! で実行」に複数行コマンドを送った時の実機確認

- Date: 2026-11-11
- 対象: Claude Code 2.1.322、hyoui 0.16.4、ccmsg 作業コピー（daemon は 0.241.0）、`$SHELL` は `/bin/zsh`
- 動機: permit バブルの「! で実行」は現在 `command` が 1 行の場合のみ表示される（DR-0040 §11）。複数行にも対応するか判断するため、(A) 現行 module 経路へ複数行をそのまま送った挙動、(B) hyoui の web UI から `!` に続く複数行を送ると「スクリプトとして実行できない」と見えた事象、(C) 一時ファイルに書いて 1 行コマンドで実行する案（`t={tmpfile}; cat "$t"; echo; echo; "$SHELL" < "$t"; rm -f "$t"`）を検証した
- 方法:
  - 一時ディレクトリ配下に config home（`CLAUDE_CONFIG_DIR`、`.claude.json` に onboarding 済み・ダミー鍵承認・作業ディレクトリ trust）、空 git 作業ディレクトリ、`HOME`、`XDG_*_HOME`、`TMPDIR`、`HYOUI_STATE_DIR`、ccmsg の state / config / data を配置した。`HOME/.zshrc` には観測用 alias（`vbm_alias`）・関数（`vbm_func`）・`setopt EXTENDED_GLOB`・`export VBM_RC_VAR=…` を記載した
  - 隔離 daemon: 作業コピーの `packages/daemon/src/index.ts --foreground`、`CCMSG_HTTP_BIND=127.0.0.1:18652`、`CCMSG_CLAUDE_CONFIG_DIRS` に試験用 config home のみを指定
  - 試験セッション: `env -i` から `hyoui run --detached --size 100x60` 内で `claude --plugin-dir <作業コピー> --debug --model haiku --name "🤖ccmsg-verify-bang-multiline"` を起動。`ANTHROPIC_BASE_URL` は閉じたポート（`http://127.0.0.1:9`）、起動環境に `VBM_LAUNCH_VAR=from-launch-env` を追加
  - A・C は daemon ソケットに user role で hello し、`user_prompt`（`mode: "bash"`、`text` はケースファイル内容をそのまま）を送信。別接続で user role の `subscribe` を張り、`ev:"bash_command_ended"` を記録した
  - 各ケース後、bash mode 出力行が書かれるとモデルリクエストが始まり（`ECONNREFUSED` 再試行）turn 実行中になる。transcript に `<bash-stdout>` 行が出たのを確認して画面取得し、`Escape` で中断して下部案内から `esc to interrupt` が消えるのを `wait:` で待ってから次ケースを送信した
  - B は `hyoui input <id> …` で、hyoui web 入力欄（`session.js` の `submitFromTextarea`）が生成するのと同じ spec 列を送信した

## A. module 経路で複数行をそのまま送る

全ケースで `user_prompt` の応答は `accepted`（所要 233〜266 ms）、`daemon.log` は `session-input -> <sid> (bash): accepted`。

| ケース | 送信文字列の要点 | 実行結果 | `<bash-input>` の中身 | `bash_command_ended` |
|---|---|---|---|---|
| 1 | `echo A1-line1` / `echo A1-line2` の 2 行 | 2 行とも実行。出力 `A1-line1\nA1-line2` | 送信文字列と一致 | 到着。`command` は送信文字列と一致 |
| 2 | 行末 `\` の継続行 3 行 | 1 コマンドとして実行。出力 `A2-start A2-part2 A2-part3` | 一致 | 一致 |
| 3 | 行末 `&&` で整形した 3 行 | 3 つとも実行。出力 `A3-a\nA3-b\nA3-c` | 一致 | 一致 |
| 4 | `cat <<'EOF'` 〜 `EOF` の後に `echo A4-after` | ヒアドキュメントが非展開で出力（`A4 $HOME literal`）。後続行も実行 | 一致 | 一致 |
| 5 | `if … fi` と `for … done` の複数行ブロック | 両方実行。出力 `A5-if-true\nA5-for-1\nA5-for-2\nA5-for-3` | 一致 | 一致 |
| 6 | コメント行、空行、行末コメント | コメントはスキップされ `A6-a\nA6-b` | 一致（空行・コメントも保持） | 一致 |
| 7 | 2 行目が `false`、4 行目が `ls /nonexistent-A7` | 全行実行（`false` の次行も `ls` 失敗の次行も実行）。`ls` エラーも出力に含まれる | 一致 | 一致 |
| 8 | 1 行目と 6 行目で `$$`、2 行目で代入・3 行目で参照、4 行目 `cd /tmp`、5 行目 `pwd` | 同一シェルで実行: `pid1` と `pid2` が一致、`x=A8-var`、`pwd` は `/tmp`。`<bash-stderr>` に `Shell cwd was reset to <作業ディレクトリ>` | 一致 | 一致 |
| 9 | `read line; echo "A9 got:[$line]"` の次に 2 行 | `got:[]`（何も読まない）。後続行は消費されず実行 | 一致 | 一致 |
| 10 | 31 行、2713 バイト | 31 行すべて実行。画面にも全行表示（貼り付けの折り畳み表示にならない） | 一致 | 一致 |
| 11 | 先頭空行 2 行、タブ・空白 4 つのインデント、末尾空行 3 行 | 2 行とも実行 | 先頭空行とインデントは保持、末尾改行は除去（`\n\n\techo A11-tab\n    echo A11-spaces`） | `command` は `<bash-input>` と一致（送信文字列の `trimEnd()` と一致） |
| 12 | `'` と `"` の入れ子、`$'A12\ttab-ansi-c'`、日本語、`'…!…'`、`"…!x"` | 全行そのまま実行。`$'…'` はタブ展開、`!` は履歴展開されない | 一致 | 一致 |

追加検証ケース:

| ケース | 送信文字列の要点 | 結果 |
|---|---|---|
| 13 | 改行が CRLF（`echo A13-crlf-a\r\necho A13-crlf-b\r\n`） | 2 行とも実行されたが、`<bash-input>` と `command` は `echo A13-crlf-a\necho A13-crlf-b`（`\r` が除去）。送信文字列の `trimEnd()` と不一致 |
| 20 | 改行が単独 CR（`echo lonecr-1\recho lonecr-2`）。別試験セッション（固定文返却の Messages API モック）で 1 回 | 2 行とも実行、`<bash-input>` は `echo lonecr-1\necho lonecr-2`（CR が LF に変換） |
| 14 | turn 実行中に 3 行送信 | 画面では 3 行が待機列に並び `ctrl+x ctrl+s to send now` と表示。transcript は `queue-operation`（`enqueue`、`content` は 3 行そのまま）。`Escape` で turn を止めると `dequeue` 後に `<bash-input>`（3 行）と出力行が入り、`command` も 3 行のまま到着 |
| 18 | 201 行、15613 バイト | 全行実行、`<bash-input>` と `command` は送信文字列と一致 |
| 19 | composer に下書き `draft 下書き` を置いて 2 行送信 | 2 行とも実行後、composer は `❯ draft 下書き`（通常入力）に復元 |
| 8c → 8d | 複数行で `mkdir` / `cd sub-A8c` / `export A8C_EXPORTED=yes` → 次の 1 行で `pwd` と `$A8C_EXPORTED` | `pwd` は `…/ws/sub-A8c`（cwd は次コマンドへ持ち越し）。`A8C_EXPORTED` は空（環境変数は持ち越さない） |
| 8e → 8f | 複数行で `cd ..` / `pwd` / `false` → 次の 1 行で `pwd` | 次の `pwd` は `…/ws/sub-A8c` のまま（最終コマンドが失敗した `cd` は持ち越さない）。1 行の `cd ..; pwd`（成功）後に `…/ws` へ変化 |

### bash mode コマンドの実行構造

bash mode で `ps -o pid=,ppid=,args= -p $$` を実行すると、シェル引数は次の形式だった（パスは伏字、`\012` は `ps` 表記の改行）:

```text
/bin/zsh -c source <config home>/shell-snapshots/snapshot-zsh-….sh 2>/dev/null || true && setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL 2>/dev/null || true && { \builtin unalias -- 'which'; … } … && eval 'echo "0=$0 SHELL=$SHELL"\012ps -o …\012…\012pwd' < /dev/null && pwd -P >| /tmp/claude-….-cwd
```

- コマンド文字列全体が単一の `$SHELL -c` 内の `eval '…'` に渡される。複数行が同一シェルで動く点（ケース 8 の `$$` と変数）や途中行の失敗で止まらない点（ケース 7）はこの構造と一致する
- stdin は `/dev/null`（ケース 9 で `read` が何も読まない点と一致）
- `eval` 後の `&& pwd -P >| …` で cwd を書き出すため、終了コード非 0 では書き出されない（ケース 8e で `cd` が持ち越されない点と一致）
- 親 pid は claude の pid

### 出力タグ（`<bash-stdout>` / `<bash-stderr>`）の振り分け

複数行に限らない観測として記録する。2.1.322 では出力先 fd（stdout / stderr）ではなくコマンドの終了コードでタグが分かれた:

| コマンド | 終了コード | 行の `message.content` |
|---|---|---|
| `echo A15-out; echo A15-err >&2` | 0 | `<bash-stdout>A15-out\nA15-err</bash-stdout><bash-stderr></bash-stderr>` |
| ケース 7（最後が `echo`、途中の `ls` が stderr 出力） | 0 | `ls` のエラー文も `<bash-stdout>` |
| `echo A16-out; false` | 1 | `<bash-stdout></bash-stdout><bash-stderr>A16-out\n</bash-stderr>` |
| `echo A17-ml-out` / `echo A17-ml-err >&2` / `false` の 3 行 | 1 | `<bash-stdout></bash-stdout><bash-stderr>A17-ml-out\nA17-ml-err\n</bash-stderr>` |
| `echo …; pwd; echo …; ls /nonexistent-A8b`（1 行） | 非 0 | すべて `<bash-stderr>` |

出力が空のコマンドで成否を区別できない点（2026-11-06 findings の `false` / `exit 3`）は変わらない。2.1.319 で同じ振り分けだったかは未確認。

## B. hyoui 入力で `!` に続く複数行を一括送信する

hyoui の web 入力欄は内容を `\n` で行分割し、「Enter/行」（既定 on）の場合は各行を `text:<行>` と `key:Enter` の組で送信する。off の場合は行間に `hex:0a` を挟み、末尾の Enter は送らない。

### B1: 既定（各行の後に Enter）

`hyoui input <id> 'text:!echo B1-line1' key:Enter 'text:echo B1-line2' key:Enter 'text:echo B1-line3' key:Enter` を送信した。

transcript の行（時系列順）:

```text
{"type":"queue-operation","operation":"enqueue"}
{"type":"queue-operation","operation":"enqueue"}
{"type":"user","message":{"content":"<bash-input>echo B1-line1</bash-input>"}}
{"type":"user","message":{"content":"<bash-stdout>B1-line1</bash-stdout><bash-stderr></bash-stderr>"}}
{"type":"queue-operation","operation":"dequeue"}
{"type":"user","message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}}
{"type":"user","message":{"content":"echo B1-line2"},"origin":{"kind":"human"},"promptSource":"queued"}
{"type":"queue-operation","operation":"dequeue"}
{"type":"user","message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}}
{"type":"user","message":{"content":"echo B1-line3"},"origin":{"kind":"human"},"promptSource":"queued"}
```

- 1 行目のみ bash mode で実行された。2・3 行目は 1 行目の Enter で bash mode を抜けた後の通常入力として 1 行ずつ Enter され、待機列（`❯ echo B1-line2` / `❯ echo B1-line3`）に入って通常 prompt（`promptSource: "queued"`）としてモデルへ送信された
- 改行文字が行ごとの Enter になったわけではなく、web 入力欄が行ごとに `key:Enter` を送信していることが原因

### B2: 「Enter/行」off（行間に `hex:0a`、末尾に Enter 1 回）

`'text:!echo B2r1-line1' hex:0a 'text:echo B2r1-line2' hex:0a 'text:echo B2r1-line3'` を 1 回の `hyoui input` で送り、composer を確認してから `key:Enter` を送信した。

- 連続 3 回送信したところ、3 回とも composer が `! !echo B2r1-line1` / `echo B2r1-line2` / `echo B2r1-line3`（shell mode に入った上で `!` が文字としても残留）となり、`<bash-input>!echo B2r1-line1\necho B2r1-line2\necho B2r1-line3</bash-input>`、出力 `(eval):1: command not found: !echo\nB2r1-line2\nB2r1-line3` になった。先行した同形式（2 行・3 行）3 回でも 2 回が同じ現象、1 回は `!` 残留なし（composer の片付け不完全な 1 回を除外し計 6 回中 5 回）
- 同じ spec を `hyoui input` 呼び出しごとに分けて送信し間に画面取得を挟むと `!` は残らず、`<bash-input>echo Bt-1\necho Bt-1-b</bash-input>` として 2 行とも正常実行された
- 1 行を `text:!echo …` と `key:Enter` で送った 6 回はすべて `<bash-input>echo Bs-N</bash-input>`（`!` 残留なし）
- `!` が文字として残る厳密な条件は未特定（spec 連続送信時のタイミング依存に見えるが裏付けは上記観測のみ）

### B3〜B5: 単一コマンドとして投入できた送信方法

| 送信 spec | composer | `<bash-input>` |
|---|---|---|
| 単一の `text:` に改行ごと（`!echo B3-a` LF `echo B3-b`）→ `key:Enter` | `! echo B3-a` / `echo B3-b` | `echo B3-a\necho B3-b`（2 行とも実行） |
| `text:!` → `wait:─\n!\x{a0}` → `paste:`（bracketed paste）に `echo B4-a` LF `echo B4-b` → `key:Enter` | `! echo B4-a` / `echo B4-b` | `echo B4-a\necho B4-b` |
| `paste:` に `!echo B5-a` LF `echo B5-b`（`!` も貼り付け内）→ `key:Enter` | `! echo B5-a` / `echo B5-b`（先頭 `!` で shell mode 切替） | `echo B5-a\necho B5-b` |

## C. 一時ファイルに書いて 1 行で実行する案

スクリプトファイルを一時ディレクトリに配置し、A と同じ経路で `t=<file>; cat "$t"; echo; echo; "$SHELL" < "$t"; rm -f "$t"` を送信した。

### C1: 基本動作

スクリプト（7 行: `echo`、変数代入・参照、ヒアドキュメント、`echo C1-end`）は全行実行され、ファイルは削除された。

- `<bash-input>` には 1 行コマンドそのもの（`t=<file>; cat "$t"; echo; echo; "$SHELL" < "$t"; rm -f "$t"`）のみが記録され、スクリプト本文は入らない
- `<bash-stdout>` は `cat` 出力（スクリプト本文、`<` は `&lt;` へ escape）→ 空行 2 行 → 実行出力の順になる: `echo C1-line1\nX=C1-var\n…\necho C1-end\n\n\nC1-line1\nC1 x=C1-var\nC1 heredoc body\nC1-end`
- 画面表示も同じ並び（コマンド行は画面幅で 2 行折り返し、その下にスクリプト・空行 2 行・出力）
- `bash_command_ended` の `command` は 1 行コマンドと一致
- 末尾が `rm -f` のためスクリプトが失敗しても終了コードは常に 0 となり、出力タグによる成否分離は常に `<bash-stdout>` になる。また同コマンドを再送するとファイル不在で `cat: <file>: No such file or directory` と `(eval):1: no such file or directory: <file>` が出る（webui で「実行済み」を解除して再実行した場合に該当）

### C2: stdin を読むコマンド

スクリプト `read line; echo "C2 got:[$line]"` / `echo C2-next-line` / `echo C2-end`:

| 起動方式 | 出力（実行部分） |
|---|---|
| `"$SHELL" < "$t"` | `C2 got:[echo C2-next-line]` / `C2-end`。`read` がスクリプトの次行を消費し、その行は未実行 |
| `"$SHELL" "$t"` | `C2 got:[]` / `C2-next-line` / `C2-end`。stdin は bash mode の `/dev/null` を継承 |
| bash mode で直接（A ケース 9） | `got:[]`、次行も実行 |

### C3: シェル環境の違い

確認用スクリプト（`$0`、`ps` 引数、`type vbm_alias vbm_func`、`[[ -o extendedglob / interactive / login ]]`、`$VBM_RC_VAR` / `$VBM_LAUNCH_VAR`、`pwd`）を 3 方式で実行した。

| 項目 | bash mode で直接 | `"$SHELL" < "$t"` | `"$SHELL" "$t"` |
|---|---|---|---|
| `$0` / `$SHELL` | `/bin/zsh` / `/bin/zsh` | `/bin/zsh` / `/bin/zsh` | `<file>` / `/bin/zsh` |
| 引数 (`ps`) | `/bin/zsh -c source <snapshot> … && eval '…' < /dev/null && pwd -P >| …` | `/bin/zsh` | `/bin/zsh <file>` |
| `.zshrc` の alias・関数 | あり（`vbm_func is a shell function from <snapshot>`、snapshot 由来） | なし（`vbm_alias not found`、`command not found`） | なし |
| `extendedglob` | off（`.zshrc` は on。snapshot は `setopt extendedglob` を持つが直後に `setopt NO_EXTENDED_GLOB`） | off | off |
| interactive / login | non-interactive / login（snapshot に `setopt login`） | non-interactive / non-login | non-interactive / non-login |
| `.zshrc` の `export`（`VBM_RC_VAR`） | 空（snapshot が `export` するのは `PATH` のみ） | 空 | 空 |
| 起動環境変数（`VBM_LAUNCH_VAR`） | あり | あり | あり |
| cwd | セッションの cwd（前コマンドからの持ち越し含む） | 同じ | 同じ |

snapshot（`<config home>/shell-snapshots/snapshot-zsh-….sh`）の内容は、関数、`setopt` 群、alias、`rg` / `find` / `grep` / `pkill` の差し替え、`export PATH=…`。

### C4: ファイル作成から実行までの書き換え（TOCTOU）

1. 1 行コマンドを bash mode で実行し、後続 turn の実行中状態にした
2. スクリプトファイルに `echo C4-content-as-approved` を書き込んだ
3. `t=<file>; cat "$t"; echo; echo; "$SHELL" < "$t"; rm -f "$t"` を送信した（`accepted`、transcript に `queue-operation` の `enqueue`）
4. ファイルを `echo C4-content-REPLACED` へ書き換えた
5. `Escape` で turn を中断した

実行されたのは書き換え後の内容だった（`<bash-stdout>echo C4-content-REPLACED\n\n\nC4-content-REPLACED</bash-stdout>`）。`<bash-input>` と `enqueue` の `content` には 1 行コマンドのみが残っており、送信時点の承認済みスクリプト内容はどこにも残らない。

- 待機列に入らない idle 時でも、ファイル作成から Enter 後のシェル読み込みまでの間に同様に書き換え可能（窓の長さは未計測）
- `cat "$t"` と `"$SHELL" < "$t"` はファイルを別々に開くため、表示内容と実行内容が乖離する可能性もある（未実演）

## 結論の材料

- 1 行制限を外すだけで、module 経路（`$.prompt.fill` の `append`）は複数行を単一コマンドとして問題なく実行できた。基本 12 ケースおよび追加ケース 14・18・19・8c〜8f（継続行、`&&`、ヒアドキュメント、ブロック、コメント・空行、失敗行、変数と cwd、stdin、201 行・15 KB、前後空行とインデント、引用符・`$'…'`・日本語・`!`、待機列、下書き復元）すべてで、`<bash-input>` は送信文字列（末尾空白・改行除く）と一致し、`bash_command_ended` も到着して webui の一致条件（`asked.trimEnd() === ended`）を満たした
- 例外・仕様上の挙動:
  - CRLF 改行は `\r` が除去されて `<bash-input>` に入るため webui の一致条件を満たさない（ボタンが「実行中…」のまま残る）。コマンド自体は実行される
  - 末尾の空白・改行は除去される（1 行時と同様で、一致条件は満たす）
  - stdin を読むコマンドは何も読まない（stdin は `/dev/null`）。1 行時と同じ bash mode 仕様
- B の「スクリプトとして実行できない」現象は hyoui web 入力欄が行ごとに Enter を送信しているため（B1）であり、module 経路には該当しない。「Enter/行」off でも `!` が文字残留して 1 行目が `command not found` になるケースが多かった（B2）
- kawaz の案（一時ファイル + 1 行実行）が必要となる場面は今回の観測範囲では見つからなかった。仮に採用する場合に解消すべき課題は以下のとおり:
  - `"$SHELL" < "$t"` はスクリプト内の stdin 読み取りコマンドに後続行を食わせる（C2）。`"$SHELL" "$t"` なら回避可能
  - 別シェル実行となるため、bash mode 直接実行と異なり `.zshrc` 由来の alias・関数・`setopt login` が引き継がれない（C3）
  - スクリプト本文が `<bash-input>` に残らず、作成から実行までの書き換え（TOCTOU）を防げない（C4）。会話記録に残るのは `cat` 出力のみ
  - 末尾 `rm -f` により終了コードが常に 0 となり出力タグによる成否分離が失われる。また再送時にファイル不在エラーとなる（C1）
  - 中断や待機列からの削除で未実行となった場合に一時ファイルが残留する（`rm -f` がコマンド末尾にある構造からの推測、未実演）

## 未検証

- `$SHELL` が bash の場合の挙動（今回は zsh のみ）
- composer にダイアログ表示中または transcript 閲覧中の複数行送信
- B2 で `!` が文字残留する厳密な条件
- 2.1.319 以前で出力タグが終了コード基準で分かれていたか

## 上流への還元

上流に起票済み: hyoui `docs/issue/2026-11-11-request-web-input-multiline-bang.md`（B の観測）
