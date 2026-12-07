# 過去 transcript における `peers` / `send` tool の呼び出し実態

- Date: 2026-11-11
- 対象: ローカルの 2 つの config dir 配下 `projects/` にある transcript（subagent の transcript を含む）。plugin は `ccmsg-v1`（tool 名 `mcp__ccmsg-v1__peers` / `mcp__ccmsg-v1__send`）
- 動機: セッション起動元（`entrypoint`）を `peers` の出力に追加すべきか判断するため、`peers` 出力のサイズと絞り込み引数の利用実績を集計した
- 方法: assistant 行の `tool_use` を tool 名で抽出し、`input` キーの組み合わせ別に集計した。`peers` 結果は同一 transcript の `tool_result` を `tool_use_id` で対応付け、文字数と出力セッション数を集計した。`send` の `session_id` は、同一 transcript 内で先行する `peers` 結果に出現していたかで分類した

## `peers` の呼び出し（64 回、32 本の transcript）

| 引数の形 | 回数 | 結果の文字数（中央値 / 最大） | 載ったセッション数（中央値 / 最大） |
|---|---|---|---|
| `cwd_prefix` | 40 | 224 / 4193 | 1 / 22 |
| 引数なし | 18 | 2415 / 4369 | 12.5 / 23 |
| `name` | 3 | 236 / 248 | 1 / 1 |
| `cwd`（`peers` の引数ではない） | 3 | 1721 / 2451 | 10 / 13 |

- 呼び出し元は main が 63 回、subagent が 1 回
- 絞り込み指定ありは 43 回（67%）。大半が `cwd_prefix` で、`name` は 3 回のみ
- `cwd_prefix` 40 回のうち、末尾 `/` 付きが 29 回、なしが 11 回
- `cwd` を渡した 3 回は絞り込まれず全セッションが返っていた。現行版はこの入力を `peers takes cwd_prefix, name; cwd is not its field` で拒否する（`PeersToolInputSchema` の `refusesFieldsOf`）
- 出力形式は 1 セッション 1 行（`- session_id: <uuid>, name: "<name>", cwd: "<path>"`）で、引数なしの中央値から 1 行あたり約 190 文字

## `send` の宛先（387 回、45 本の transcript）

| 宛先の形 | 回数 |
|---|---|
| `session_id` | 374 |
| `session_id` + `agent_id` | 7 |
| `cwd` | 5 |
| `name` | 1 |
| `pid` | 0 |

- `peers` を呼んだ transcript 内の `send`（`session_id` 指定 348 回）のうち、先行する `peers` 結果にその `session_id` が出ていたのは 189 回、出ていなかったもの（受信封筒の `from` への返信、引き継ぎ本文記載の id 等）は 159 回

## 読み取れること

- `peers` の絞り込みは 3 回に 2 回使われている。実質的に使われているのは `cwd_prefix` であり、`name` はほとんど使われない
- 引数なし呼び出しが 28% あり、12〜23 セッション分（2.4〜4.4 KB）が会話に載る。1 行にフィールドを 1 つ追加するとセッション数分だけ出力が増える
- `send` はほぼ `session_id` 指定である。`peers` はその id を引く用途で使われており、`name` / `cwd` / `pid` で直接宛てる例は 387 回中 6 回にとどまる

## 未検証

- `peers` 結果のうち、エージェントが相手選定に実際に参照したフィールド（`name` と `cwd` のどちらか）
- 引数なしで呼び出した理由（絞り込み条件が不明だったのか、一覧全体を見たかったのか）
