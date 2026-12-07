# DR-0007: PATH への symlink インストールと自己更新

- **Status**: Accepted (2026-07-10、kawaz 提案の擬似コードに基づく。細部の [提案] は実装先行)。§1 の SessionStart での symlink の提案、§2 の自己更新、§4 の注記の launcher の self-exec は [DR-0032](./DR-0032-repo-split-protocol-first.md) §2.2-4 が止めた (launcher は自分の plugin の CLI だけを起動する)。現行なのは §3 の `version` だけ
- **Date**: 2026-07-10
- **Author**: kawaz (整理: AI agent)
- **一次資料**: 本セッション 2026-07-10 の kawaz 発言 (擬似コード付き提案、下記 Context に転記)

## 記述規約 (attribution)

DR-0001 と同じ: **[kawaz]** / **[提案]** / **[保留]**。

## Context

kawaz が人間として `ccmsg` を叩くには PATH に通っていてほしいが、plugin の実体は versioned な plugin cache (`~/.claude*/plugins/cache/ccmsg/ccmsg/<version>/bin/ccmsg`) に置かれ、update のたびにパスが変わる。kawaz 提案 [kawaz、逐語]:

> SessionStart時、
> if PATHにccmsgがないif PATHに ~/.local/bin や ~/bin といった安定パスがあるif 安定パスの候補を提示してそこにccmsgのsymlynkを置いて良いかをユーザに確認して許可されたらln -sfn /path/to/versioned/bin/ccmsg {user_bin}/ccmsg でPATHを通す
>
> 以降、ccmsg 実行時、
> if 自身の $0 内のパスに自身のバージョンを含むか？ # hooks からプラグイン内のbin/ccmsgを実行する際はフルパスを使うはずif PATH に ccmsg が存在if 自身のバージョン > ccmsg --version ln -sfn でsymlinkを作り直す

## Decision

### 1. 初回インストール: SessionStart hook 経由でユーザ確認の上 symlink [kawaz]

- SessionStart hook は「PATH に `ccmsg` が無い」かつ「PATH 上に書き込み可能な安定ディレクトリ (`~/.local/bin` → `~/bin` の優先順) がある」場合、`additionalContext` で AI に**ユーザ確認 (AskUserQuestion) を指示**する。許可を得たら AI が `ln -sfn <versioned>/bin/ccmsg <stable>/ccmsg` を実行する
- hook 自身はユーザ確認を挟めないため symlink を直接作らず、確認フローは AI が担う [提案]
- **拒否の記録**: ユーザが断った場合は state dir に decline マーカーを置き、以後のセッションでは再提案しない (毎セッションの nag を防止)。気が変わったらマーカー削除または手動 `ln` で opt-in できる [提案]

### 2. 自己更新: launcher (`bin/ccmsg`) が実行のたびに best-effort で symlink を進める [kawaz]

発火条件 (すべて成立した場合のみ実行し、bash の文字列操作で完結させて bun を起動しない):

1. **自身の `$0` の実パスに自身の version ディレクトリが含まれる** (plugin cache からの実行のみ対象。dev checkout からの実行は対象外) [kawaz]
2. PATH 上に `ccmsg` が存在し、それが **symlink かつ plugin cache の versioned パスを指している** (実ファイルや dev checkout への手動リンクは**触らない**) [提案]
3. リンク先パスから抽出した version より **自身の version が新しい** (比較は `readlink` + パス文字列パースで行い、毎 hook 呼び出しに乗るため `ccmsg --version` のサブプロセス起動はしない) [提案、kawaz 擬似コードの `--version` 比較の実装置換]

条件を満たせば `ln -sfn` で自身へ張り替える。全経路 best-effort とし、失敗しても本来のコマンド実行を妨げず、既定では stderr にも出力しない。

### 3. `ccmsg --version` サブコマンドの追加 [提案]

- ユーザが PATH 上の `ccmsg` の版を確認する手段として `--version` / `version` を追加する (CLI 衛生)。自己更新の判定には使用しない (§2)

### 4. AI は引き続き `${CLAUDE_PLUGIN_ROOT}/bin/ccmsg` を使う (不変)

- SKILL.md の「PATH の `ccmsg` を使わない」規約は維持する。PATH symlink は**人間 (kawaz) 用**であり、AI の version 固定要件とは別物である *(2026-07-17 supersede: kawaz 裁定により launcher 自身が semver 比較の self-redirect を持つ形へ変更 — AI は引き続き絶対パスで起動してよいが、launcher が PATH 上の新しい版へ自動 exec する。issue `cli-self-exec-latest` 参照)*

## Alternatives considered

| 案 | 判定・理由 |
|---|---|
| `ccmsg --version` サブプロセスでの比較 [kawaz 擬似コード] | 実装置換。毎実行 (hook 含む) に bun 起動が乗るのは重く、versioned パス文字列に同じ情報が含まれる |
| PATH 上の `ccmsg` を無条件に張り替え | 不採用。dev checkout への手動 symlink 等、ユーザの意図的な配置を壊す |
| hook が確認なしで直接 symlink を作成 | 不採用。ユーザの PATH への書き込みには明示同意が必要 [kawaz の確認要求] |
| shell rc への PATH 追記 | 不採用。rc ファイルを汚染するより既存の安定 bin dir への symlink の方が非侵襲 |

## Consequences

- kawaz は素のターミナルから `ccmsg` を直接実行できる。plugin update 後も次の `ccmsg` 実行 (hook の ensure 含む) で symlink が自動追従する
- 複数の `CLAUDE_CONFIG_DIR` 環境 (個人用 / 業務 overlay) で cache パスが異なっても、newer-wins により最新版へ収束する
- decline マーカーは state dir 配下に機械可読な形で置かれる。「提案が来なくなった」場合はそこを確認する

## Next steps

1. `bin/ccmsg` に自己更新ロジック、SessionStart hook に検出 + AI への確認指示、CLI に `--version` を実装
2. launcher の自己更新をテストで固定 (新しい時だけ張り替え / 非対象 symlink 不干渉 / dev 実行不発火)
