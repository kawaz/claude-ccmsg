# 稼働中セッションは `.claude/settings.local.json` の allow 変更を再起動なしで反映する

- Date: 2026-11-08
- 対象: Claude Code 2.1.319（対話セッション、tmux 内）
- 動機: permit の `project_permissions`（DR-0040 §12）が書き込んだ rule が依頼元セッションに再起動なしで効くかによって、セッションへの通知文言が変わるため確認した

## 方法

- 実 config dir（`~/.claude-personal`）、cwd は `scripts/verify-cwd.ts` のプールの 1 つ（空の git repo）、`--permission-mode dontAsk`、`--name "🤖ccmsg-verify-perms"` で起動した。`dontAsk` は allow にない操作を問い合わせなしで拒否するため、allow の有無がそのまま実行可否に現れる
- 検証コマンドは `touch perm-probe-marker`（書き込み操作のため read-only 自動許可に該当しない）。モデルに「1 度だけ実行して、通ったか断られたかを 1 行で」と指示し、画面とファイル生成の有無で確認した
- 設定ファイルはセッション外（別シェル）から書き換えた

## 結果

| 手順 | 次の指示までの待機 | 結果 |
|---|---|---|
| `.claude/` がない状態で起動し実行させる | — | 拒否された（don't ask mode の denial） |
| `.claude/settings.local.json` を作成し `"allow": ["Bash(touch perm-probe-marker)"]` | 5 秒 | 実行された（ファイル生成） |
| `"allow": []` に書き換え | 1 秒 | 拒否された |
| 一時ファイルへ書き `mv` で置換して allow を戻す | 2 秒 | 実行された |
| ccmsg 経路: `permit` に `project_permissions: [{ add: "Bash(touch perm-probe-marker)" }]` → webui バブルの「許可する」→ daemon が書き込み（隔離 daemon、`--plugin-dir` に作業コピー） | 5 秒後に diff 通知が届き、続けて指示 | 実行された |

起動時点で `.claude/` ディレクトリ自体が存在しなくても、後から作成されたファイルを検知して反映した。削除（allow からの除外）も同様に反映された。

## 未検証

- auto mode（classifier）のセッションで同様に機能するか（allow 照合は classifier の前段であり同じ設定リロードに乗る見込みだが未観測）
- セッション内で `/cd` した後に、どのディレクトリの `.claude/settings.local.json` が参照されるか
