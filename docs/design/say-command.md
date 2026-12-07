# say-command: 発声コマンドの契約

## コンテキスト

daemon は、セッションによる tool `say` の呼び出しと許可依頼 (tool `permit`) を音声で通知する ([DR-0045](../decisions/DR-0045-say-speaks-in-tool-shown-from-transcript.md) §6)。実際の発声は config の `say_command` で指定された 1 つのコマンド (以下、発声コマンド) が担い、未指定の場合は同梱の組み込み発声コマンドが macOS の `/usr/bin/say` で読み上げる。この文書は daemon と発声コマンド間の契約の正本であり、発声コマンドの作成者と daemon の実装者の両方が参照する。

契約の核心は「daemon は型が定まった入力を 1 発声につき 1 回渡して終了を待つだけであり、どのように発声するか (音声・出力先・鳴らすかどうか) は発声コマンドがすべて担う」点にある。読み上げ辞書の適用は daemon が行い、適用前 (`text`) と適用後 (`spoken`) の両方を渡す。

```mermaid
flowchart LR
  Src["セッション (tool say / permit)"] --> Daemon["daemon (辞書置換 + timelineHref URL 生成)"]
  Dict["say-dictionary.tsv + 同梱辞書"] -.-> Daemon
  Daemon --> Queue["直列キュー (1件ずつ実行 / timeout 120s)"]
  Queue -->|"stdin: SayCommandInput JSON"| Cmd["say_command (setsid)"]
  Cmd -->|"既定 (組み込み)"| Builtin["default-say-command.ts -> /usr/bin/say -- spoken"]
  Cmd -->|"設定あり"| Custom["自前コマンド (別音声 / スマホ通知など)"]
```

## config

| キー | 既定 | 内容 |
|---|---|---|
| `say_command` | 組み込み | 発声コマンドの argv (空でない文字列の配列)。先頭は絶対パス、`~/` で始まるパス、または daemon の `PATH` で解決できる名前。daemon 起動時に実行可能ファイルの絶対パスに固定され、見つからなければ daemon は起動しない (`launch_command` と同じ解決規則、[launch-command](./launch-command.md)) |

```json
{
  "say_command": ["~/bin/ccmsg-say"]
}
```

## 呼ばれ方

| 項目 | 内容 |
|---|---|
| argv | `say_command` の配列そのまま (先頭は daemon が config 読込時に固定した絶対パス)。daemon は引数を追加せず、shell を介さない |
| cwd | daemon の cwd |
| 環境 | daemon の環境をそのまま引き継ぐ |
| stdin | 入力の JSON (UTF-8) を 1 つ書き込んで閉じる。末尾に改行は付かない (最終バイトは `}`)。`read` のように改行までしか読まないコマンドでは取りこぼすため、`cat` や `jq` で全量を読む |
| stdout | 破棄する |
| process group | 発声コマンドは独立した process group で起動される (setsid)。タイムアウト時の SIGKILL は group へ送られ、発声コマンドが起動した音声プログラムも一緒に停止する |
| 実行回数と順序 | 発声 1 回につき 1 回。daemon 内で直列に実行され、前の発声コマンドが終了してから次を起動する (音声が重ならない) |
| 待機時間 | 1 回 120 秒。超過すると process group に SIGKILL を送り、次の発声へ進む |

## 入力

データ構造は `packages/protocol` の `SayCommandInputSchema`。

| field | 型 | 意味 |
|---|---|---|
| `kind` | `say` / `permit` | 発声の種別。`say` は tool `say` の呼び出し (subagent / teammate 含む)、`permit` は許可依頼 |
| `session_id` | 文字列 (空でない) | 発声を起こしたセッションの id。subagent / teammate の say は親セッションの id |
| `text` | 文字列 | 元の文面。`say` は tool の `text`、`permit` は依頼の `voice` |
| `spoken` | 文字列 | `text` に読み上げ辞書を適用した文面 (`<config dir>/say-dictionary.tsv` を同梱辞書に重ねたもの)。読み上げに使用するのはこちら |
| `session` | object (任意) | 発声依頼時点での `session_id` のセッション情報。op `peers` (`ccmsg peers`) の各行と同じ形 (`PeerInfoSchema`) で、`name` / `cwd` / `vcs` / `repository` 等のフィールドはその版の `ccmsg peers` に従う。daemon が該当セッションを保持していない場合は省略される |
| `url` | 文字列 (任意) | 該当の say / 許可依頼バブルを webui で開く URL。`<webui_url>/s/<session_id>/timeline/<位置>` の形式で、`<webui_url>` は発声時点の op `ping` レスポンスの `webui_url` (外部公開 origin の先頭)。daemon に webui URL が無い場合 (loopback のみ、HTTP 無効) は省略される |

例 (`session` は一部フィールドのみ抜粋):

```json
{"kind":"say","session_id":"5a900000-0000-4000-8000-000000000001","text":"daemon を再起動した","spoken":"デーモン を再起動した","session":{"sid":"5a900000-0000-4000-8000-000000000001","name":"ccmsg","repo":"claude-ccmsg","ws":"main","cwd":"/work/claude-ccmsg"}}
```

### `url` のパス規則

`url` の位置は、webui 内でそのバブルへ遷移する URL と同一である ([webui-url-grammar](./webui-url-grammar.md)。組み立ては `packages/protocol` の `timelineHref` を webui と共有する)。

| 発声の種別 | `url` の path | 開いたときの挙動 |
|---|---|---|
| main の say | `/s/<sid>/timeline/<呼び出し行の uuid>?seek=true` | Timeline が該当行の say バブルを選択し表示領域の先頭へ置く。通知を開く時点で初期読込範囲より古くなっていても、`seek=true` で見つかるまで過去分を読み込む |
| 許可依頼 | `/s/<sid>/timeline/<permit 呼び出し行の uuid>?seek=true` | 同上 (🔐 フィルタで依頼をクリックした際の遷移先と同じ) |
| subagent / teammate の say | `/s/<sid>/timeline/head?filter=say` | 🔔 フィルタで開く。worker の transcript 行は親の Timeline に時刻順で合流表示されるだけで選択位置を持たない ([DR-0050](../decisions/DR-0050-timeline-notification-badges.md) §10)。フィルタは新しい項目を下端に並べて末尾から表示する |

```json
{"kind":"permit","session_id":"5a900000-0000-4000-8000-000000000001","text":"bucket policy の変更の許可をお願いします。","spoken":"bucket policy の変更の許可をお願いします。","url":"https://ccmsg.example.ts.net/s/5a900000-0000-4000-8000-000000000001/timeline/0b7c3e2a-1f40-4c39-9a51-6f2d8e4a7b10?seek=true"}
```

### 入力の扱いに関する規則

- **未知フィールドは無視する**: 発声コマンドは必要なフィールドだけを読み、知らないフィールドでエラーにしない。`session` は `ccmsg peers` 由来のためバージョンによってフィールドが増減し、daemon も入力にフィールドを追加しうる。未知フィールドで拒否すると ccmsg 更新時に発声が止まる
- **必須フィールドの欠損・型不一致はエラー**: 使うフィールドが無い・型が違う場合は推測で鳴らさず、非 0 で終了して理由を stderr に書く

## 戻り方

- **終了コード**: 0 は正常終了 (発声した、または鳴らさないと判断した)。非 0 の場合は `daemon.log` に `say: <コマンド> exited <コード>: <stderr の最初の行>` を 1 行記録する。daemon は終了コードをそれ以上解釈せず次の発声へ進む
- **stderr**: 非 0 終了時の理由。`daemon.log` には 1 行目だけが記録されるため、要点を先頭に書く
- **速やかに終了する**: 発声が終わり次第終了する。120 秒を超えると強制終了される

## 組み込みの発声コマンド

config に `say_command` が無い場合、daemon は同梱の TypeScript `packages/daemon/src/default-say-command.ts` を daemon と同じ bun で起動する (`[<daemon の bun>, <スクリプト>]`)。追加の依存は不要である。

- stdin の JSON から `spoken` のみを読む (`SayCommandInputSchema` の `spoken` 相当、他フィールドは参照しない)。JSON として不正、または `spoken` が文字列でない場合は理由を stderr に書いて exit 2 で終了する
- `/usr/bin/say` が実行可能ファイルでなければ (macOS 以外)、その旨を stderr に書いて exit 1 で終了する
- `[/usr/bin/say, "--", <spoken>]` を実行し、その終了コードをそのまま返す。`--` は `-` で始まる文面が `say` のオプションとして誤解釈されるのを防ぐためである (実測: `say -o <file> "-v テスト"` は本文を読まず exit 0 になるが、`--` を付けると発声する)

音声や出力先を変えたい、別端末へ通知したい (スマートフォン通知をタップして `url` を開く等)、`kind` や `session_id` で鳴らし分けたい場合は、自前の発声コマンドを作成して `say_command` に指定する。

## テストの daemon

テスト実行の lifeline (`CCMSG_TEST_LIFELINE`、テストの preload が設定する) 配下で起動した daemon は、config に `say_command` が無ければコマンドを実行せず、発声ごとに `daemon.log` へ `say: not spoken (a test's daemon with no say_command): kind=<kind> session=<sid>` を 1 行出力する。`say_command` が設定されている場合は lifeline 配下でもそのコマンドを実行する。発声を検証するテストでは、stdin を記録するだけのコマンドを config の `say_command` に指定する。

- **テスト時に音声を鳴らさない**: 組み込みコマンドはテスト実行マシンのスピーカーから音を出してしまうため抑止する
- **1 か所での抑止**: lifeline はテスト用 preload が全テストに設定するため、`say_command` を指定し忘れたテスト daemon でも確実に黙らせられる
- **設定経路の単一化**: 本番 daemon が発声コマンドを受け取る経路は config の `say_command` のみとし、同等の環境変数は設けない
