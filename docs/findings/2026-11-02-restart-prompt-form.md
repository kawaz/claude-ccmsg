# 再起動フォーム (`session_restart` の `prompt`) の実機確認

- Date: 2026-11-02
- 対象: Claude Code 2.1.316、ccmsg v0.210.0 上の未 push 変更（再起動フォームと `session_restart` の `prompt`）
- 動機: [DR-0028](../decisions/DR-0028-session-kill.md) の「restart」について、Status タブの「再起動」でその場にフォームが開き、既定文が入った textarea の内容が resume 後セッションの最初の prompt になることを実機の claude と組み込み起動コマンドで確認する。併せてフォームの見た目をデスクトップ幅と 390px 幅で確認する
- 方法:
  - daemon は作業コピーの `packages/daemon/src/index.ts --foreground` を起動した。`CCMSG_STATE_DIR` / `CCMSG_CONFIG_DIR` / `CCMSG_DATA_DIR` / `HOME` を一時ベースに向けた（verify skill の手順）。`CLAUDE_CONFIG_DIR` は試験セッションと同じ実 config dir のまま。config の `session_launcher` には `root_dirs` のみを記載した（組み込みの起動コマンド）
  - 試験セッションは一時ベースの空ディレクトリで `--name "🤖ccmsg-verify-restart-form" --model haiku --effort low` と daemon と同じ `CCMSG_*` を付けて hyoui 配下で起動した（継承したセッション環境変数は落とした）。1 turn 実行すると daemon に登録され、Status タブに「再起動」が表示された
  - webui は `playwright-cli` で 1280×900 と 390×844 のビューポートで開いた
  - Session Search を実 config dir から隔離するため、daemon の `HOME` を一時ベースに向けた。そのため resume した claude は認証できない（下の「試験環境に由来すること」）

## 判明した事実

| 確認項目 | 結果 |
|---|---|
| 押下時 | 危険ゾーンのボタン行の下にフォームが開いた。textarea の値は既定文のまま（117 文字）、focus は textarea に移り、選択なしで caret は末尾（`selectionStart` = `selectionEnd` = 117）。ボタン行の「再起動」は disabled、`aria-expanded="true"` |
| 見た目 (1280px) | textarea は composer と同じ `.session-input-textarea` のスタイル（枠・角丸・高さ 7rem）、幅は危険ゾーンいっぱい（969px）。下に `[再起動]` `[キャンセル]` が危険ゾーンのボタンと同じスタイルで並ぶ |
| 見た目 (390px) | textarea は 366px で横にはみ出さない（`scrollWidth` 390）。Status タブの末尾までスクロールすると、右下の composer FAB が textarea の右下（resize つまみ）に重なっていた。`.status-view` の下余白を FAB のサイズと位置の分だけ確保するよう修正したところ、末尾スクロール時にフォーム下端（754px）が FAB 上端（774px）より上に収まった |
| Esc | フォームが閉じ、ボタン行の「再起動」が押下可能な状態に戻った |
| 内容を追記して送信 | 既定文の末尾に改行と `検証: フォームから足した行` を追記して `[再起動]` を押した。daemon.log は `session_launch: by=user … resume=<sid> prompt_bytes=230 exit_code=0 …` と `session_restart: session_id=<sid> pid=<旧 pid> terminated=true exit_code=0` |
| resume | 旧 pid は終了し、同一 sid の `sessions/<pid>.json` が新しい pid で現れた。新プロセスの argv は `claude --model haiku --effort low --name 🤖ccmsg-verify-restart-form --resume <sid>`（prompt は argv に含まれず stdin 経由で渡る） |
| prompt | transcript 末尾の user 行の本文は、既定文 + 改行 + 追記行（+ 末尾改行）であり、フォームで送信した内容そのものだった |

## 試験環境に由来すること

- daemon の `HOME` を一時ベースに向けたため、組み込み起動コマンドが起動した claude も同じ `HOME` を継承し、resume した turn は `Your apiKeyHelper script is failing` の synthetic な assistant 行で終了した。resume と prompt 伝達の確認には影響しない
- resume した claude の環境（`ps -E`）には `CCMSG_*` がなく `HOME` も一時ベースのままだったため、隔離 daemon には再接続されなかった（daemon.log に後続の sidecar ログがない）。結果文（「再起動しました」）が復帰後のパネルに表示されることは [findings 2026-10-25-session-restart-verify](./2026-10-25-session-restart-verify.md) と DOM テストで確認済み

## 未検証

- 押下中（フォーム内が disabled、ボタン行が「再起動中…」）の表示は、restart の間に Status パネル自体が一度消えるため実ブラウザでは視認できなかった。DOM テスト（`packages/webui/test/status-restart.dom.test.ts`）で固定した
