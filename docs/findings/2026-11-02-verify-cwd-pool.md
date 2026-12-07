# 試験用の信頼済み cwd プール (`scripts/verify-cwd.ts`)

実 config dir（ログイン済み）で実機の claude を起動する試験では config dir に seed を書けないため、信頼を登録済みの固定 cwd を使用する。プールは `~/.local/state/ccmsg/tmp-test-trusted-dirs/NN`（`01`〜`50`）。ディレクトリ名は「テスト用に予約済みで、削除してよい」ことを示す。

## 観測 (claude v2.1.316、2026-11-02)

実機のプールを `acquire` で作成し（root は未存在）、`register` の出力を隔離 config dir にコピーして、未訪問の `NN` で `claude --model haiku` を tmux（`-x 120 -y 30`）内で起動し `capture-pane` で確認した。実 config dir の `.claude.json` は書き換えていない。

| # | cwd | 隔離 config dir の `.claude.json` | 画面 | `git rev-parse --show-toplevel` (cwd で) |
|---|---|---|---|---|
| 1 | `tmp-test-trusted-dirs/01` | `register` の出力（seed `{theme, hasCompletedOnboarding}` + 50 個の `projects[...].hasTrustDialogAccepted`） | prompt 待ち（`❯`）、ダイアログなし | `.../tmp-test-trusted-dirs/01` |
| 2 | `tmp-test-trusted-dirs/02` | seed のみ（projects なし） | `Quick safety check` の信頼ダイアログ | `.../tmp-test-trusted-dirs/02` |
| 3 | `tmp-test-trusted-dirs/03` | #1 と同じ | prompt 待ち（`❯`）、ダイアログなし | `.../tmp-test-trusted-dirs/03` |

- root（`tmp-test-trusted-dirs`）は commit なしの repo（`git init` のみ）で `.gitignore` が `*`。`rev-parse --show-toplevel` は root 自身を返し、`git status --porcelain --untracked-files=all` は空になる（配下の `NN` や lock が untracked に出ない）
- 起動後の `NN` の中身は `.git` のみ（claude は cwd にファイルを作成しなかった）
- `~/.local/state` は symlink ではなく、realpath は `$HOME/.local/state/...` のまま

## 実 config 向けの `register`

`register` を実 config dir（`$CLAUDE_CONFIG_DIR/.claude.json`）に対して実行し、前後で元ファイルの md5 が変化しないこと、および出力が `projects` に 50 件追加しただけで他キーと既存 project は同一であること（`jq -S` の diff）を確認した。

実 config の `.claude.json` は稼働中のセッションが随時書き換えるため、出力は適用の直前に生成する必要がある（古い出力で上書きすると、その間の書き込みが失われる）。

## 並行 acquire

root が存在しない状態から 2 プロセスが同時に `acquire` しても別番号が返り、root は 1 つの repo になる（`scripts/verify-cwd.test.ts`）。root の repo は scratch dir で作成してから `.git` を `rename(2)` で配置するため、競合で負けた側の `rename` は既存の `.git` により失敗し、中途半端な repo が見えることはない。
