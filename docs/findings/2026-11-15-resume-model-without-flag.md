# `--model` なしの `claude --resume` / `--fork-session` が使う model

- Date: 2026-11-15
- 対象: Claude Code 2.1.325
- 動機: webui の再起動・fork（[DR-0028](../decisions/DR-0028-session-kill.md) の webui）では、対象セッションが現在使用している model を維持する必要がある（kawaz 2026-11-15: model が変わると thinking がすべて落ち、cache も作り直しになる）。起動コマンドが `--model` を渡さない場合に claude 自身が元セッションの model を引き継ぐなら省略できるが、引き継がないなら明示指定して渡す必要があるため検証した
- 方法: 空の一時ディレクトリを cwd とし、認証済み config dir（`settings.json` に `"model": "fable"`）で `claude -p --output-format json` を 5 回実行した。元セッションは `--model haiku --effort low` で 1 ターン作成。各ターンの model は transcript（`projects/<cwd の slug>/<id>.jsonl`）の assistant 行の `message.model` と出力 `usage`（cache 作成 / 読み取り）で判定し、確認後に transcript を削除した

## 判明した事実

| 起動 | 後続ターンの model | cache（作成 / 読み取り） |
|---|---|---|
| 新規 `--model haiku --effort low` | `claude-haiku-5-5` | 60137 / 0 |
| `--resume <id>` | `claude-fable-5-2` | 60220 / 0 |
| `--resume <id> --fork-session` | `claude-fable-5-2` | 83 / 60151 |
| `--resume <id> --model haiku` | `claude-haiku-5-5` | 455 / 60137 |
| `--resume <id> --fork-session --model haiku` | `claude-haiku-5-5` | 56 / 60592 |

- **`--model` なしの `--resume` は元セッションの model を引き継がず、settings の model で継続する**。haiku セッションが fable で継続し、cache は全量再作成された（読み取り 0）
- **`--fork-session` 付与時も同様**。fork で cache がヒットしたのは、直前の `--resume` が同一履歴を fable で書いていたためである
- **`--model` を明示指定すれば該当 model で継続し、元の cache にもヒットする**
- `--model` なしの 2 回では stderr に `[claude-code:unrecognized_model] {"model":"fable[1m]","query_source":"sdk"}` が出力された（settings の `fable` に claude が `[1m]` を付与した名前）。ターン自体は `claude-fable-5-2` で実行された

## 実用的な示唆

- 再起動・fork で model を維持するには、起動コマンドが入力の `model` / `effort` を `--resume` 時も claude へ渡す必要がある（[launch-command](../design/launch-command.md) の「claude の引数への写し方」）。組み込み起動コマンドは渡す
- daemon は `resume` 付き起動（`session_restart`、`session_launch`、tool `launch` の resume / fork）において、依頼に未指定の `model` / `effort` をセッションの現在値で補完して起動入力へ渡す（[DR-0018](../decisions/DR-0018-session-launcher.md) §3.2 の「resume の model / effort」）。webui はユーザ未選択のフィールドを省略してよい。`continue` では対象セッションを daemon が特定できないため補完せず、`--model` 未指定なら settings の model で継続する
- 未確認: 起動入力は model の `[1m]` を落とす（`opus[1m]` → `opus`）。`[1m]` で開始したセッションを `--model opus` で resume した際に cache がそのまま引き継がれるかは未検証

## 実運用の再起動記録との照合（2026-11-15）

上記実測は `-p` のため、対話セッションでも同じか本番 `daemon.log` の `session_restart` 記録と該当 transcript の assistant 行（`message.model` / `version`）を照合した。いずれも起動コマンドが `--model` なしで `claude --resume` した再起動である。

| 面の settings 既定 | Claude Code 版（後） | 再起動前 | 再起動後 | 備考 |
|---|---|---|---|---|
| fable | 2.1.322 | opus | fable | 初行から opus のセッション |
| fable | 2.1.325 | opus | fable | 初行から opus のセッション |
| fable | 2.1.325 | opus | fable | 途中で opus に切り替えたセッション |
| fable | 2.1.325 | opus | fable | fable セッションを通し上書き（DR-0041）で opus にしていたもの。元 model へ戻ったとも解釈できるため判定材料外 |
| opus | 2.1.319 | fable | fable | 既定 opus の面で fable を維持（元 model を引き継いだ） |
| opus | 2.1.319 | opus | opus | 既定と同一のため判定材料外 |

- 2.1.322・2.1.325 の対話セッションでも、`--model` なしの resume は元 model を引き継がず settings 既定で継続した（上記 3 行と `-p` 実測が一致）
- 2.1.319 では引き継いだ記録が 1 件あるが、面と起動経路（ラッパー経由の claude）が異なるため版差のみが要因かは不明。変更時期・理由は未特定
- 起動コマンドが入力の `model` / `effort` をそのまま claude へ渡せば、いずれの挙動の版でも同一 model で継続できる
