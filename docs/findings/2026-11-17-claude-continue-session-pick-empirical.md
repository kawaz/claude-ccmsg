# `claude --continue` はどのセッションを選ぶか（実測）

- Date: 2026-11-17
- 対象: Claude Code 2.1.326
- 動機: 起動スクリプトではセッションごとの一時ディレクトリを起動前に決定したい。新規（`--session-id`）や id 指定の `--resume` は事前決定できるが、`--continue` は継続されるセッション id が起動前に分からない。daemon も `continue` 起動では対象セッションを特定できない（[DR-0018](../decisions/DR-0018-session-launcher.md) §3.2、[launch-command](../design/launch-command.md)）。起動前に外部から `--continue` の選択 id を予測する手順が必要である
- 方法: 一時ディレクトリに試験用 config dir と cwd を用意し、`env -i` で `PATH` / `TERM` / `HOME` / `TMPDIR` / `CLAUDE_CONFIG_DIR`、127.0.0.1 の Messages API モック（固定応答を返す簡易 HTTP サーバ）向け `ANTHROPIC_BASE_URL`、ダミー `ANTHROPIC_API_KEY` のみを渡して `claude` を起動した。まずモック相手で実セッションを生成し（`-p` 4 本、subagent 1 件起動、`-n` 命名、`--fork-session`、対話 1 本、git repo・worktree 各 1 本）、その行をコピーして sid・mtime・行内容を改変した配置をケースごとに新規 config dir へ用意した。`-p` は `-p --continue --output-format json` の `session_id` と追記先ファイルで判定した。対話は専用 tmux 内で `claude --continue <prompt>` を起動し、prompt の書き込み先（または `No conversation found to continue` 終了）で判定した。対話ターン終了は config dir の `settings.json` の Stop hook から `tmux wait-for` で通知し `/exit` で終了した
- 表記: `<config dir>` は試験用 config dir、`<cwd>` は `claude` 起動ディレクトリ、「slug」は `projects/` 配下のディレクトリ名

## 判明した事実

### 候補の集め方

- **候補は `<config dir>/projects/<slug>/` 直下にある UUID 名の `.jsonl` のみ**。`notauuid.jsonl` のようなファイルは対象外。`<sid>/subagents/agent-*.jsonl` も候補にならず、その mtime が親セッションの順位を上げることもない
- **slug は realpath 後の cwd から生成する**。英数字（`[A-Za-z0-9]`）以外を 1 文字ずつ `-` に置換する。単位は UTF-16 code unit のため `ユニ` は `--`、`😀` は `--` になる。200 文字を超えると先頭 200 文字 + `-` + cwd 文字列の Java 式 hash（`h = h*31 + code unit` の 32 bit 絶対値）の 36 進表現が付く
- **symlink 経由で起動しても `$PWD`（論理パス）は使わない**。新規セッションは realpath の slug に作られ、`--continue` も realpath の slug を参照する。`$PWD` 末尾の `/` も無効
- **サブディレクトリ・親ディレクトリ・git worktree のセッションは拾わない**。`<cwd>/sub` から `<cwd>`、`<cwd>` から `<cwd>/sub`、worktree と本体相互のいずれも選択されなかった
- **行内の `cwd` は自 slug ディレクトリ内では順位・可否にほぼ影響しない**。`/tmp/elsewhere` のように slug が異なる cwd でも選ばれる。唯一の例外は、記録 cwd が「実在する別ディレクトリかつ同一 slug」（例: `<cwd>` が `x/proj/a` で行 cwd が `x/proj-a`）の場合であり、そのファイルはスキップされる
- **自 slug ディレクトリに UUID 候補が 0 件（ディレクトリ不在、空、非 UUID 名のみ）か、全件が上記「同一 slug の別ディレクトリ」の場合、`projects/` 配下の他ディレクトリを全探索する**。各ディレクトリの最新 UUID ファイルの先頭 64 KiB で最初に出現する `"cwd":"..."` が realpath の cwd と文字列一致すれば、そのディレクトリ内の全 UUID ファイルが候補となる（cwd が異なるファイルも含む）。不一致（末尾 `/`、`/private` なし、親・子パス、最初の cwd が 64 KiB 超の位置）のディレクトリは候補を出さない。継続行は見つかった元ディレクトリ側ファイルへ追記される。なお本探索が発火した cwd はすべて `.` を含んでいた（試験配置パスに `.` が含まれるため）。cwd が英数字と `/` `\` `:` `-` のみの場合に探索しないかは未確認

### 「最新」の判定基準

- **ファイル mtime の降順**。mtime 順と行内 `timestamp` 順を逆転させた 2 本では両方向とも mtime が新しい方が選ばれた。未来（2030 年）の mtime も選ばれる。ctime・ファイル名・行内時刻は使われない
- **mtime が同点なら birthtime の降順**。ファイル名大小を入れ替えた 2 通りとも後から作成した方が選ばれた
- `sessions/<pid>.json` は順位に影響しない（候補配置のみの config dir では空）

### 除外条件

新しい順に走査し、以下に該当するものをスキップして最初に残ったものを選択する。判定は JSON パースではなくファイル生文字列に対して行われる（壊れた行もスキップされず文字列一致が効く）。

| スキップ条件 | 走査範囲 | `-p` | 対話 |
|---|---|---|---|
| `"isSidechain":true` を含む（行不問） | 先頭 64 KiB | スキップ | スキップ |
| `"teamName":"<非空値>"` | 先頭 64 KiB | スキップ | スキップ |
| `"parentUuid":` を含む最初の行の `sessionKind` が `daemon` | 先頭 64 KiB | スキップ | スキップ |
| `"parentUuid":` が 1 つもない（メタデータ行のみ・`{}`・改行のみ・ゴミのみ） | 先頭 16 MiB（16 MiB 超ファイルはなくてもスキップしない） | スキップ | スキップ |
| 末尾に `"type":"continued-in"` 行があり、その `continuedInSessionId` ファイルが同ディレクトリにあり会話行を持つ | 末尾 64 KiB | スキップ | スキップ |
| 最初に出現する `"entrypoint":"..."` が `sdk-cli` / `sdk-ts` / `sdk-py`（`-p` や SDK 作成セッション） | 先頭 64 KiB | スキップしない | スキップ |
| 最初の user 行の内容が `<command-name>/loop</command-name>` | 先頭 64 KiB | スキップしない | スキップ |

スキップされないもの:

- **0 バイトファイル**（`-p`・対話とも選択され、空履歴のまま同 id で継続）。改行 1 文字だけのファイルはスキップされる
- **稼働中のセッション**（`-p` / 対話の応答待ち中とも）。2 つ目のプロセスが同一 id で同一ファイルへ追記し、`sessions/` に同一 `sessionId` の `<pid>.json` が 2 つ並ぶ
- user 行なし・assistant 行なし・attachment 行のみのファイル、行内 `sessionId` がファイル名と異なるファイル（継続後 id はファイル名側）、先頭や末尾に壊れた行があるファイル
- `-n` 命名セッション、`--fork-session` 作成セッション、subagent 起動済みセッション
- `entrypoint` が `cli` / `claude-vscode` / `mcp`、または `entrypoint` なしのセッション
- 先頭 64 KiB より後ろにのみ `"isSidechain":true` / `"entrypoint":"sdk-cli"` があるファイル（対話でも選択）

### 対話と `-p` の違い

- **対話の `--continue` は `-p` 作成セッションを選ばない**。`-p` セッションの `entrypoint` は `sdk-cli`、対話セッションは `cli`。`entrypoint` を書き換えると扱いも逆転する（`sdk-cli` → `cli` で対話が選択、`cli` → `sdk-cli` でスキップ）
- **候補が尽きた場合**、`-p` は新規 id でセッションを開始し（exit 0）、対話は `No conversation found to continue` で終了する（exit 1）
- `--continue --fork-session` の fork 元選択は `-p`・対話ともそれぞれの `--continue` と同一規則（メタデータのみの最新をスキップ、mtime 順、他ディレクトリ探索、対話は `-p` をスキップ）。fork 先の新規ファイルは realpath の slug に作られる

### 継続後の id

- **fork なしの `--continue` の id は選択されたファイル名の id と同一**。そのファイルへ追記され新規ファイルは作られない
- **`--continue --session-id <uuid>`（fork なし）はエラー終了**: `Error: --session-id with --continue or --resume also needs --fork-session.`（exit 1）。`--continue --fork-session --session-id <uuid>` は成功し新セッション id が `<uuid>` になる
- **`--resume <選択 id>` は `--continue` と同一結果になった**（`-p`・対話各 1 配置）: 同一 id、同一ファイル、追記行種別・`cwd`・`parentUuid` 連鎖とも一致。ただし `--resume <id>` は cwd に関係なく `projects/` 全ディレクトリから id 探索するため、別 cwd ディレクトリ内のファイルでも開いて継続する。メタデータ行のみのファイル id は `No conversation found with session ID: <id>`（exit 1）で拒否される

### `--resume` に拒否されるケース

実測 2026-11-18、Claude Code 2.1.326。古い S1 と最新の罠ファイルを置いた 53 パターンを `-p` で、うち 9 パターンを対話でも実行した（下の「検証の詳細」）。

- **`--continue` が選択したファイルに claude が読み込める会話がない場合、`--continue` はそのファイルを同 id のまま継続する一方、`--resume <id>` は `No conversation found with session ID: <id>`（exit 1）で拒否する**。`-p`・対話とも同じ。継続行は選択ファイルへ追記され新規ファイルは作られない（`-p` 47/47、対話 9/9）
- 継続時の履歴は多くが空（0 バイト、壊れた行のみ、時刻なし行等）。会話行がすべて sidechain のファイル（先頭 64 KiB より後ろのみ）は、`--continue` が sidechain 行を履歴に載せて継続した
- `--continue --fork-session --session-id <uuid>` は該当ファイルから fork できる（`<uuid>` ファイル生成）が、`--resume <id> --fork-session --session-id <uuid>` は同メッセージで拒否される（`-p`、3 種）
- **`--resume` が継続を許可する条件**（行単位 JSON パースによる判定であり、`--continue` の文字列判定とは異なる）:
  1. メッセージ行として受理される行が存在する。JSON object で `type` が `user` / `assistant` / `attachment` / `system` であり、`user` / `assistant` は `message` が object かつその `content` が文字列（`assistant` は空白のみ不可）・空配列・`type` が文字列の object を含む配列のいずれかであるもの
  2. 最後に書かれた main 行（sidechain、`system` の `file_snapshot`、`attachment` の `fork_briefing` を除くメッセージ行）から `parentUuid` を遡った最初の `user` / `assistant` 行が非 sidechain で、`Date.parse` で解釈可能な文字列 `timestamp` を持つ（`type: "progress"` 行に連なる行はその progress 行の親へ連なるとみなして遡る）
  3. 2 の行がない場合（最終行に `uuid` なし、途中で親欠損、循環）は、どの行の親でもない葉行それぞれから遡った最初の `user` / `assistant` 行（`user` / `assistant` が子にないもの）を集め、そのいずれかが 2 の条件を満たす。1 つも集まらなければ、非 sidechain で有効な `timestamp` を持つメッセージ行が 1 つでも存在する
  4. ただし最後の `last-prompt` 行が `leafUuid: null` かつ `explicit: true`（会話を空へ巻き戻した状態）で、以降に main 行がなければ 1 のみで継続する
- 判定対象はファイル全体。16 MiB 超ファイルの末尾や先頭にのみ会話行がある場合でも継続した
- 上記条件により 53 種の罠ファイルすべての `--resume` 結果（継続 19、拒否 34）を的中させた。`--continue` に選ばれた 47 種では拒否 28・継続 19 を全件的中
- 配布物コードとの対応: `--resume <id>` は `S0e` → `V_e` → `R3n` を通り、`R3n` がメッセージ 0 件または葉行不在（巻き戻し後を除く）で `null` を返すと `S0e` が "No conversation found" とする。メッセージ受理は `aen` の `processEntry`（`bM` が 4 種、`Q7t` の `admit` が `message` 条件と progress 付け替え）、葉探索は `aen` の `finish`（2 の遡りと 3 の `p8t`）、2 の時刻判定は `iq`（`Date.parse(timestamp)` 最大値）、3 の最終フォールバックは `gen`。一方 `--continue` は `zNs` が選んだファイルを `tMe` で読み直して継続し `R3n` を通らない
- 上記条件に未反映の箇所: 最終 `last-prompt` の `leafUuid` が最終 main 行と異なる場合の開始行選択、`leafUuid` 付き `last-prompt` がなく最新 `timestamp` 行が最終行と異なる場合の付け替え（`ud`）、5 MiB（`Ple`）超ファイルでの compact 境界前のスキップ、`compactMetadata.preservedMessages` による付け替え（`ysr`）、cloud セッション限定の親付け替え（`wsr`）、および `isSidechain` / `parentUuid` / `timestamp` が非標準型の場合の真偽値判定

## 実用的な示唆

- 起動前に外部から `--continue` の選択 id を予測できる。以下の手順（bash）は検証した全配置で実際の選択と一致した（検証詳細参照）
- 予測した id を `--continue` の代わりに `--resume <id>` へ渡して起動すれば、予測と実選択の食い違いを根絶できる（`-p`・対話とも同一セッションに同形式行が追記されることを確認、各 1 配置）。仮に予測がずれても `--resume` は別セッションを開くか拒否するのみで、別セッションへ誤った一時ディレクトリを割り当てる事故を防げる
- ただし予測ファイルが「`--resume` に拒否される形式」の場合は `--resume` へ置換すると起動失敗する（素の `--continue` なら継続）。その場合は `--continue` のまま起動し、継続されるのは予測 id なので一時ディレクトリはその id で用意すればよい
- 対話と `-p` で選択結果が異なる。起動スクリプトが対話で `--continue` するなら、`-p` 作成セッション（`entrypoint` が `sdk-*`）を候補から除外して予測する
- 候補不在時は `-p` なら新規、対話ならエラーとなる。予測結果が候補なしなら `-p` は `--session-id` で新規 id を決めて起動でき、対話はそもそも起動失敗する
- 稼働中セッションも選ばれるため、同一 id の二重プロセスを避けたい場合は予測 id を `sessions/*.json` の `sessionId` と照合して起動スクリプト側で抑止する

### 事前予測スクリプト

`pick.sh <config dir> <print|interactive> [cwd]`。選択される id を出力する（候補なしなら `-p` は `NEW`、対話は `NONE`）。slug 計算に bun（UTF-16 code unit 計算のため）、ファイル情報取得に macOS `/usr/bin/stat` を使用する。

```bash
#!/bin/bash
set -u
cfg=$1 mode=$2
cwd=$(cd "${3:-.}" && pwd -P)
K=65536
# slug: each UTF-16 code unit outside [A-Za-z0-9] becomes "-"; over 200 -> first 200 + "-" + base36(|java hash|)
slug() { bun -e '
  const s = process.argv[1]; const r = s.replace(/[^a-zA-Z0-9]/g, "-");
  if (r.length <= 200) { console.log(r); process.exit(0); }
  let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  console.log(r.slice(0, 200) + "-" + Math.abs(h).toString(36));' "$1"; }
me=$(slug "$cwd")
uuidre='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.jsonl$'
# list <dir>...: "<mtime> <birthtime> <path>" of top-level <uuid>.jsonl, newest mtime first, then newest birthtime
list() { for d in "$@"; do [ -d "$d" ] || continue; ls -1 "$d" | grep -E "$uuidre" | while read -r n; do
  /usr/bin/stat -f '%Fm %FB %N' "$d/$n"; done; done | sort -k1,1gr -k2,2gr; }
head64() { head -c $K "$1"; }
firstval() { grep -o "\"$1\":\"[^\"]*\"" | head -1 | sed "s/^\"$1\":\"//; s/\"\$//"; }
reccwd() { head64 "$1" | firstval cwd; }
# foreign: the recorded cwd is another existing directory whose slug is the same as this cwd's
foreign() { r=$(reccwd "$1"); [ -n "$r" ] && [ "$r" != "$cwd" ] && [ -d "$r" ] && [ "$(slug "$(cd "$r" && pwd -P)")" = "$me" ]; }
logs=$(list "$cfg/projects/$me")
allforeign=1; while read -r _ _ f; do [ -n "$f" ] && ! foreign "$f" && allforeign=0; done <<< "$logs"
if [ $allforeign = 1 ] && printf '%s' "$cwd" | grep -q '[^A-Za-z0-9/\\:-]'; then
  # every project dir whose newest log records this cwd contributes all of its logs
  logs=$(for d in "$cfg"/projects/*/; do d=${d%/}; [ "$(basename "$d")" = "$me" ] && continue
    n=$(list "$d" | head -1 | cut -d' ' -f3-); [ -n "$n" ] && [ "$(reccwd "$n")" = "$cwd" ] && list "$d"; done | sort -k1,1gr -k2,2gr)
fi
while read -r _ _ f; do
  [ -n "$f" ] || continue
  if [ -s "$f" ]; then
    h=$(head64 "$f")
    foreign "$f" && continue
    grep -q '"isSidechain":true' <<< "$h" && continue
    [ -n "$(firstval teamName <<< "$h")" ] && continue
    k=$(grep -m1 '"parentUuid":' <<< "$h" | firstval sessionKind); case "$k" in daemon|daemon-worker) continue;; esac
    if [ "$mode" = interactive ]; then
      case "$(firstval entrypoint <<< "$h")" in sdk-cli|sdk-ts|sdk-py) continue;; esac
      grep '"type":"user"' <<< "$h" | grep -v tool_result | head -1 | grep -q '<command-name>/loop</command-name>' && continue
    fi
    # no conversation rows ("parentUuid":) in the first 16 MiB -> skipped, unless the file is larger than that
    [ "$(/usr/bin/stat -f %z "$f")" -gt 16777216 ] || head -c 16777216 "$f" | grep -q '"parentUuid":' || continue
    ci=$(tail -c $K "$f" | grep '"type":"continued-in"' | tail -1 | firstval continuedInSessionId)
    [ -n "$ci" ] && [ -f "$(dirname "$f")/$ci.jsonl" ] && grep -q '"parentUuid":' "$(dirname "$f")/$ci.jsonl" && continue
  fi
  basename "$f" .jsonl; exit 0
done <<< "$logs"
[ "$mode" = interactive ] && echo NONE || echo NEW
```

### 外部から決定しきれない要素

- `--bg` 起動のバックグラウンドセッション（`sessions/<pid>.json` の `kind` が `interactive` 以外）が稼働中の場合、および `continued-in` 先が稼働中バックグラウンドセッションの場合の挙動（`-p` 起動プロセスの `kind` も `interactive` だった、未確認）
- 予測から起動までの間に別セッションがファイル追記して mtime が変化する競合（`--resume <id>` 起動なら回避可能）
- 未検証項目（ソース調査で挙げられた要素）: `sessionKind: "daemon-worker"`、`type: "relocated"` 行、`.session-aliases`、`archived.json`、`CLAUDE_CODE_PROJECT_DIR_NAME`、cwd が英数字と `/` `\` `:` `-` のみの場合の他ディレクトリ探索スキップ、大文字 UUID ファイル名
- `--resume` 一覧（picker）の並び順は未調査

## 検証の詳細

### 実セッションの行構造

- `-p` 作成セッション: `queue-operation` ×2、`user`（`parentUuid: null`、`isSidechain: false`、`entrypoint: "sdk-cli"`、`cwd` は realpath）、`attachment` 数行、`atis-latch`、`api-request-shape` / `api-request-blob` / `api-request`、`assistant`、`last-prompt`、`cost-state`（1 ターン 22 行、約 136 KB）
- 対話作成セッション: `mode` / `permission-mode` / `file-history-snapshot` 行で始まり、`entrypoint: "cli"`
- `-n` は `custom-title` と `agent-name` 行を追加。`--fork-session` は元の `user` / `assistant` 行をコピー（`forkedFrom` のような印なし）
- subagent 行は `<sid>/subagents/agent-<id>.jsonl` に `isSidechain: true`、`sessionId` は親 id で書かれ、隣に `agent-<id>.meta.json` が置かれる
- 対話起動して無入力のまま `/exit` すると transcript ファイルは作られない（`sessions/<pid>.json` は起動中のみ存在）

### 順位（`-p`）

基準は S1（mtime 00:01）。各行は新規 config dir。

| 配置 | 選択結果 |
|---|---|
| S1, S2, S3 を順に mtime 00:01 / 00:02 / 00:03 | S3（行追記、id は S3 のまま） |
| S1 の mtime 00:03（中身は最古）、S3 の mtime 00:01（中身は最新） | S1 |
| 上記の逆 | S3 |
| S1 の mtime を 2030 年に設定 | S1 |
| 同一 mtime（2030 年）、後作成 = 名前 `0000…` | `0000…` |
| 同一 mtime（2030 年）、後作成 = 名前 `ffff…` | `ffff…` |

macOS では mtime を作成時刻より前に戻すと birthtime も同値に引き下げられて両方同点になり、その場合は `ffff…` が選ばれた（2/2）。この同点挙動は仕様とはみなさない。

### 除外（`-p`、最新に罠ファイル、S1 は mtime 00:01）

| 罠ファイル（mtime 00:05） | 選択結果 |
|---|---|
| 0 バイト | 罠（空履歴のまま同 id で継続） |
| 改行 1 つ / 空白 1 つ / `{}` / ゴミ行のみ | S1 |
| `uuid` なし行のみ（`queue-operation`、`last-prompt`、`cost-state`、`custom-title`、`api-request` 系） | S1 |
| user 行除去 / assistant 行除去 / attachment 行のみ / attachment 行 1 件 | 罠 |
| user 行 1 件 / assistant 行 1 件 / `uuid` 除去 user 行 1 件 | 罠 |
| `parentUuid` 除去 user 行 1 件 | S1 |
| `{"parentUuid":null}` / `{"type":"user","parentUuid":null}` / 壊れた行 `xx "parentUuid":null yy` | 罠 |
| `{"type":"last-prompt","x":"parentUuid"}` / `"parentUuid" : null`（空白入り） | S1 |
| `{"type":"user"}` / `type`・`sessionId`・`uuid`・`message` を組み合わせた `parentUuid` なし行 | S1 |
| user 行の `isSidechain` を `true` | S1 |
| user 行から `isSidechain` を除去 | 罠 |
| 非 sidechain user 行の後に sidechain 行（小ファイル） | S1 |
| 1 MB ファイルの中ほど（先頭から 480 KB）に sidechain 行 | 罠 |
| `"isSidechain":true` を先頭から 48 KB / 58 KB に配置 | S1 |
| `"isSidechain":true` を先頭から 67 KB / 77 KB / 115 KB に配置 | 罠 |
| `"isSidechain":true` を末尾から 0〜115 KB に配置（先頭からは 382 KB 以降） | 罠 |
| `"parentUuid":` が 1 MB / 2 MB ファイルの中ほどにのみ存在（ゴミ行含む） | 罠 |
| `"parentUuid":` なしメタデータ行のみで 1 MB / 9.5 MB / 16.67 MB | S1 |
| `"parentUuid":` なしメタデータ行のみで 16.81 MB / 17.33 MB | 罠 |
| `"parentUuid":` が 17.0 MB 位置にのみ存在（17.3 MB ファイル） | 罠 |
| 非 UUID 名 `notauuid.jsonl` | S1 |
| subagent 行をトップに `<uuid>.jsonl` として配置 | S1 |
| 行内 `sessionId` がファイル名と異なる | 罠（継続 id はファイル名） |
| user 行の `cwd` を `/tmp/elsewhere` / `cwd` 除去 | 罠 |
| user 行の `cwd` を実在する別ディレクトリかつ同一 slug（`x/proj-a`） | S1 |
| user 行に `teamName` | S1 |
| user 行に `sessionKind: "daemon"` | S1 |
| 末尾に `continued-in` 行（先は同ディレクトリの会話ありセッション） | 罠をスキップし次点 |
| `-n` 命名セッション / `--fork-session` 作成セッション | 罠 |
| `timestamp`・`gitBranch`・`entrypoint`・`version`・`userType`・`message`・`sessionId`・`promptId` を user 行から除去 | 罠 |
| `<sid>/subagents/` のみ最新（親ファイルなし、または親 mtime が S1 より古い） | S1 |
| 親（Agent `tool_use` あり）のファイルが最新 | 親 |

### 候補ディレクトリ（`-p`）

| 配置 | 起動 cwd | 選択結果 |
|---|---|---|
| realpath slug に S1 | symlink（`$PWD` は論理パス） | S1 |
| 論理パス slug のみに S1（行 cwd は realpath） | symlink（`$PWD` は論理パス） | S1（他ディレクトリ探索で発見。論理パス一致ではない） |
| realpath slug に S1（旧）、論理パス slug に S2（新） | symlink（`$PWD` あり / なし） | S1 |
| 無関係ディレクトリのみに S1（行 cwd は realpath） | `<cwd>` | S1（同ファイルへ追記） |
| 同上、行 cwd が `/tmp/elsewhere` / 論理パス / 末尾 `/` / `/private` なし / 子 / 親 | `<cwd>` | 新規 |
| 無関係 2 ディレクトリに S1・S2 | `<cwd>` | mtime が新しい方（2/2） |
| 自 slug が空ディレクトリ、無関係ディレクトリに S1 | `<cwd>` | S1 |
| 自 slug に非 UUID ファイルのみ / subagents のみ | `<cwd>` | 無関係ディレクトリの S1 |
| 自 slug にメタデータのみファイル / sidechain ファイル、無関係ディレクトリに S1 | `<cwd>` | 新規（探索しない） |
| 自 slug に「同一 slug 別ディレクトリ」ファイルのみ、無関係ディレクトリに I1 | `<cwd>` | I1 |
| 無関係ディレクトリの S1 先頭に `"isSidechain":true` / `parentUuid` なし行のみ | `<cwd>` | 新規 |
| 無関係ディレクトリの S1 の最初の cwd が先頭から 48 KB / 58 KB / 68 KB | `<cwd>` | S1 / S1 / 新規 |
| 無関係ディレクトリの 1 つに最新ファイル（cwd 別）と旧ファイル（cwd 一致） | `<cwd>` | 新規 |
| 無関係ディレクトリ U1 に最新（cwd 一致・sidechain でスキップ）と次点（cwd 別）、U2 に cwd 一致旧ファイル | `<cwd>` | U1 の cwd 別ファイル |
| 無関係ディレクトリの深い階層（`U1/deep/`）のみに S1 | `<cwd>` | 新規 |
| 本体ディレクトリのみに G | worktree | 新規 |
| worktree に GW（旧）、本体に G（新） | worktree / 本体 | GW / G |
| `<cwd>` のみに S1 | `<cwd>/sub` | 新規 |
| `<cwd>/sub` のみに SSUB | `<cwd>` | 新規 |

slug 変換の確認: `we.ird_name dir` → `we-ird-name-dir`、`ユニ` → `--`、`e😀x` → `e--x`、230 文字名 → 200 文字 + `-nmc03v`（cwd 文字列の Java 式 hash 36 進と一致）。

### 対話

| 配置 | 選択結果 |
|---|---|
| 対話作成 I1 のみ | I1 |
| I1（旧）、`-p` の S2（新） | I1（`-p` では同配置で S2） |
| `-p` の S2 のみ / `-p` の S1, S2 とメタデータのみファイル | `No conversation found to continue`（exit 1） |
| S2 の `entrypoint` を `cli` に変更 | S2 |
| S2 から `entrypoint` を除去 | S2 |
| I1 の `entrypoint` を `sdk-cli` / `sdk-ts` / `sdk-py` に変更 | No conversation |
| I1 の `entrypoint` を `claude-vscode` / `mcp` に変更 | I1 |
| I1 先頭に `{"type":"last-prompt","entrypoint":"sdk-cli"}` | No conversation |
| I1 の user 行の後ろ（先頭 64 KiB 内）に同行 | I1（最初の `entrypoint` が `cli`） |
| I1 の後ろ（先頭 64 KiB 超）に同行 | I1 |
| 無関係ディレクトリのみに `-p` の S2 / 対話 I1 | No conversation / I1 |
| I1（旧）と最新 0 バイトファイル | 0 バイトファイル |
| I1（旧）と別対話プロセスが応答待ちで保持中のセッション（最新） | 応答待ちセッション |
| `--fork-session`: I1（旧）、`-p` の S2（新） | I1 から fork した新規 id |

### `-p` の `--continue --fork-session` と `--session-id`

| 引数 | 結果 |
|---|---|
| `--continue --fork-session`（S1 とメタデータのみ最新ファイル） | S1 の履歴をコピーした新規 id |
| `--continue --fork-session`（S1 が mtime 新、S3 が中身新） | S1 から fork |
| `--continue --fork-session`（自 slug なし、無関係ディレクトリに S1） | S1 から fork、新規ファイルは realpath slug |
| `--continue --session-id <uuid>` | exit 1、`Error: --session-id with --continue or --resume also needs --fork-session.` |
| `--continue --fork-session --session-id <uuid>` | exit 0、id は `<uuid>` |

### `--resume <id>` との比較

| 配置 | 引数 | 結果 |
|---|---|---|
| S1 | `--continue` / `--resume S1` | 同一 id、同一ファイル、追記 8 行の種別・`cwd`・`parentUuid` 連鎖が一致 |
| 無関係ディレクトリに S1（行 cwd は realpath） | `--resume S1` | S1、同ファイルへ追記 |
| 無関係ディレクトリに S1（行 cwd は `/tmp/else`） | `--resume S1` | S1（`--continue` は新規） |
| メタデータのみファイル | `--resume <id>` | exit 1、`No conversation found with session ID: <id>` |
| 対話作成 I1 | `-p --resume I1` | I1 |
| 対話作成 I1（対話起動） | `--continue` / `--resume I1` | 同一 id、同一ファイル、追記行種別・`cwd`・`parentUuid` 有無が一致 |

### 予測手順の照合

上記規則から以下 33 配置を新規 config dir に組み、起動前に予測スクリプトを実行してから実際の `--continue` を起動した（`-p` 起動はファイル追記するため `-p` と対話で別々に構築）。

配置一覧: L01 3 本を順配置 / L02 mtime と中身時刻が逆 / L03 メタデータのみ最新 / L04 0 バイト最新 / L05 先頭に sidechain / L06 1 MB 中ほどに sidechain / L07 `parentUuid` なし最新 / L08 `-p` 最新・対話旧 / L09 対話最新・`-p` 旧 / L10 自 slug なし・無関係 3 ディレクトリ（cwd 一致 2、不一致最新）/ L11 自 slug にメタデータのみ + 無関係ディレクトリ / L12 自 slug に非 UUID 名のみ + 無関係ディレクトリ / L13 subagents 最新 / L14 空 / L15 先頭 64 KiB 超に `sdk-cli` / L16 ゴミ行 `parentUuid` が中ほど / L17 無関係ディレクトリの最初 cwd が 64 KiB 超 / L18 `claude-vscode` / L19d・L19e 同一 mtime・birthtime 差 / L20 `teamName` / L21 `sessionKind: daemon` / L22 `/loop` / L23 `continued-in` / L24 同一 slug 別ディレクトリ cwd / L25 該当ファイルのみ + 無関係ディレクトリ / L26 無関係ディレクトリの最新が cwd 不一致 / L27b 無関係ディレクトリの最新が cwd 一致だがスキップ / L28b `parentUuid` が 17 MB 位置のみ / L29 メタデータのみ 17.3 MB / L30 同 9.5 MB / L31 同 16.67 MB / L32 同 16.81 MB

| 予測手法 | `-p` | 対話 |
|---|---|---|
| 本手順（bash） | 33 / 33 | 33 / 33 |
| ソース読解調査の予測（python） | 30 / 33 | 30 / 33 |

ソース読解側の予測が外れたのは双方とも L28b・L29・L32 の 3 件（いずれも 16 MiB 超）。ソース予測は「先頭 16 MiB に `"parentUuid":` がなければスキップ」だったが、実機では 16 MiB 超ファイルは `"parentUuid":` がなくても選択された（16.67 MB はスキップ、16.81 MB は選択）。なおこの 3 件の対話では Stop hook 時点で prompt が未書き込みだったため、終了後にファイル内容を確認して本手順の予測先へ書かれていたことを検証した。

本手順は途中で 2 回改訂した。初版（候補ディレクトリ探索をファイル単位 cwd で行い、同点を名前順で決め、`teamName` 等を未検査）は L19e・L20・L21・L23〜L26・L27b で外れた。これら配置はソース調査予測との突き合わせ用に追記したものであり、不一致から規則を修正した。

対話配置の大半は `-p` 作成セッションから構成したため対話では `No conversation` となるものが多い（L20・L21・L24 等は対話では分岐しない）。

### `--resume` に拒否される配置の詳細

各行は新規 config dir に実 `-p` セッションコピー S1（mtime 00:01）と罠ファイル（mtime 00:05）を配置。罠行は S1 と同セッション行から user prompt 本文のみ変更し、`-p --continue` と `-p --resume <罠 id>` は同一配置の別コピーで実行した。「履歴に罠 prompt」はモック Messages API へ届いたリクエストに罠 user 行本文が含まれたか、「判定」は上記条件（`ccmsg launch-context` の `resumable`）の予測結果。`--continue` が罠を選んだ 47 種は全件、id が罠 id のまま罠ファイルへ追記され新規ファイルは生成されなかった。

| 罠ファイル（最新） | `-p --continue` | 履歴に罠 prompt | `-p --resume <罠 id>` | 判定 |
|---|---|---|---|---|
| 0 バイト | 罠 | なし | 拒否 | 拒否 |
| 改行 1 つ | S1 | - | 拒否 | 拒否 |
| `{}` | S1 | - | 拒否 | 拒否 |
| 実 `-p` セッション 1 ターン | 罠 | あり | 継続 | 継続 |
| user 行 1 件 | 罠 | あり | 継続 | 継続 |
| assistant 行 1 件 | 罠 | なし | 継続 | 継続 |
| attachment 行 1 件（親なし） | 罠 | なし | 継続 | 継続 |
| `system` 行 1 件 | 罠 | なし | 継続 | 継続 |
| 会話行すべて sidechain（小） | S1 | - | 拒否 | 拒否 |
| メタデータ 70 KiB 後に全 sidechain 会話行 | 罠 | あり | 拒否 | 拒否 |
| メタデータ 70 KiB 後に user 行とその子 sidechain assistant 行 | 罠 | あり | 継続 | 継続 |
| `summary` 行のみ | S1 | - | 拒否 | 拒否 |
| `{"parentUuid":null}` | 罠 | なし | 拒否 | 拒否 |
| `{"type":"user","parentUuid":null}` | 罠 | なし | 拒否 | 拒否 |
| 壊れた行 `xx "parentUuid":null yy` | 罠 | なし | 拒否 | 拒否 |
| 会話行すべて末尾 `}` 欠損の壊れた行 | 罠 | なし | 拒否 | 拒否 |
| `custom-title` 行内 object に `"parentUuid":null` | 罠 | なし | 拒否 | 拒否 |
| `progress` 行のみ | 罠 | なし | 拒否 | 拒否 |
| `uuid` なし user 行 1 件 | 罠 | あり | 継続 | 継続 |
| `message` なし user 行 1 件 | 罠 | なし | 拒否 | 拒否 |
| 全行から `timestamp` 除去 | 罠 | なし | 拒否 | 拒否 |
| 全行の `timestamp` を `"garbage"` | 罠 | なし | 拒否 | 拒否 |
| `timestamp` なし user 行 1 件 | 罠 | なし | 拒否 | 拒否 |
| 1 ターン後に途中書き（改行なし）assistant 行 | 罠 | あり | 継続 | 継続 |
| 途中書き（改行なし）user 行のみ | 罠 | なし | 拒否 | 拒否 |
| 1 ターン後に `last-prompt`（`leafUuid: null`、`explicit: true`） | 罠 | なし | 継続 | 継続 |
| メタデータ行のみ（49 KB） | S1 | - | 拒否 | 拒否 |
| メタデータ 6 MiB 後にのみ会話行 | 罠 | あり | 継続 | 継続 |
| メタデータ 17 MiB 後にのみ会話行 | 罠 | あり | 継続 | 継続 |
| メタデータ行のみで 17 MiB | 罠 | なし | 拒否 | 拒否 |
| 会話行の後にメタデータ 17 MiB | 罠 | あり | 継続 | 継続 |
| 1 ターンの assistant 行からのみ `timestamp` 除去 | 罠 | なし | 拒否 | 拒否 |
| user 行と assistant 行から `timestamp` 除去 | 罠 | なし | 拒否 | 拒否 |
| `timestamp` なし attachment 行 1 件 | 罠 | なし | 拒否 | 拒否 |
| `content: []` の user 行 | 罠 | なし | 継続 | 継続 |
| `content: 1` の user 行 | 罠 | なし | 拒否 | 拒否 |
| `content: " "` の assistant 行 | 罠 | なし | 拒否 | 拒否 |
| `message: "hi"` の user 行 | 罠 | なし | 拒否 | 拒否 |
| `timestamp` が数値の user 行 | 罠 | なし | 拒否 | 拒否 |
| `timestamp: "2026-11-17"` の user 行 | 罠 | あり | 継続 | 継続 |
| メタデータ 70 KiB 後に sidechain user 行とそれに連なる main attachment 行 | 罠 | あり | 拒否 | 拒否 |
| `timestamp` 除去 1 ターン後に空巻き戻し `last-prompt` | 罠 | なし | 継続 | 継続 |
| メタデータ 70 KiB＋全 sidechain 会話行の後に空巻き戻し `last-prompt` | 罠 | なし | 継続 | 継続 |
| `timestamp` なし user 行 → `progress` 行 → attachment 行 | 罠 | なし | 拒否 | 拒否 |
| `timestamp` なし user 行＋親不在 attachment 行 | 罠 | なし | 拒否 | 拒否 |
| `timestamp` 除去 1 ターン → 空巻き戻し → `timestamp` なし user 行 | 罠 | なし | 拒否 | 拒否 |
| 親なし user 行 2 件（片方のみ `timestamp` あり）＋親不在 attachment 行 | 罠 | あり | 継続 | 継続 |
| 上記 2 件とも `timestamp` なし | 罠 | なし | 拒否 | 拒否 |
| `timestamp` なし user 行＋子 sidechain assistant 行＋親不在 attachment 行 | S1 | - | 拒否 | 拒否 |
| `content: [1]` の user 行 | 罠 | なし | 拒否 | 拒否 |
| user 行 → `progress` 行 → attachment 行 | 罠 | あり | 継続 | 継続 |
| user 行＋メタデータ 2 MiB＋user 行に連なる attachment 行 | 罠 | あり | 継続 | 継続 |
| 上記 user 行に `timestamp` なし | 罠 | なし | 拒否 | 拒否 |

対話（`claude --continue <prompt>` / `claude --resume <罠 id> <prompt>`、S1・罠とも `entrypoint` は `cli`）: 0 バイト、壊れた行 `xx "parentUuid":null yy`、途中書き user 行のみ、`timestamp` 除去、全 sidechain 会話行（70 KiB 後）、`custom-title` 内 `"parentUuid":null`、メタデータのみ 17 MiB の 7 種は、`--continue` が罠 id のまま継続（罠ファイル追記、新規ファイルなし）、`--resume` は `No conversation found with session ID: <id>` で終了。attachment 行 1 件、user 行 1 件の 2 種は両方とも罠を継続。`-p` と完全一致。

fork（`-p`）: 罠が 0 バイト、全 sidechain 会話行、`timestamp` 除去の 3 種で、`--continue --fork-session --session-id <uuid>` は `<uuid>` 新規ファイルへ fork 継続（全 sidechain では罠 prompt を履歴搭載）、`--resume <罠 id> --fork-session --session-id <uuid>` は `No conversation found with session ID: <罠 id>`（exit 1）で拒否。罠が正規セッションの場合は双方とも fork した。
