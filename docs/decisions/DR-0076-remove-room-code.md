# DR-0076: room 関連の機能を UI とコードからすべて削除する (room ログのファイルは残す)

- Status: Accepted (2026-12-08、kawaz 裁定 RM-Q1〜RM-Q3 と追加の裁定) — ✅ 実装済み (webui の閲覧の UI と Timeline の全文の取得、daemon の op `rooms` / `room_history` / `read` と room ログのリーダ、dump の room の分岐、transcript の room のメッセージの解釈、protocol の room の型・定数の削除)
- Date: 2026-12-08

「Decision」は kawaz の裁定をそのまま記載したもの。「統括の決定」は、裁定を実装に置き換えるために統括が決めた点。「実装の細部」は、実装時に採用した扱い。

## Context

調査は [findings 2026-12-08-room-removal-dependency-audit](../findings/2026-12-08-room-removal-dependency-audit.md)。

- [DR-0036](./DR-0036-retire-rooms-for-p2p.md) でセッション間メッセージは `sid` 宛ての直送になり、room の書き込み・配送・storage は削除済みだった。残っていたのは読み取り専用の閲覧 (op `rooms` / `room_history` / `read`、user role のみ)、それを読む daemon の room ログのリーダ、webui の閲覧の UI (ROOMS 区画・room の画面・`/r/…` の URL)、Timeline の room ログからの全文の取得、dump の room のメッセージの復元と context の `rooms` 欄、transcript 内の room のメッセージの解釈 (サイドバーの並び順・セッション内の検索・Timeline の区切り・直送の判定)
- `<dataDir>/rooms/` の room ログは 30 日以上更新されていない
- 過去の 1on1 の room のユーザの発言は、対応する transcript の行を通常のプロンプトの行に置換する移行を実データに適用済み ([findings 2026-12-08-room-1on1-transcript-migration](../findings/2026-12-08-room-1on1-transcript-migration.md))

## Decision

kawaz 2026-12-08。

### 1. 削除 (最初の裁定)

> そろそろroom関連の機能をUIもコードも全削除しても良いと思ってる

ディスク上の room ログのファイルは削除せず残す ([findings 2026-12-08-room-removal-dependency-audit](../findings/2026-12-08-room-removal-dependency-audit.md) の動機に記録した裁定)。

### 2. 削除の範囲 (RM-Q1〜RM-Q3)

削除の範囲は「全部」。RM-Q1 = a (Timeline での room ログからの全文の取得を削除する)、RM-Q2 = a (dump での room のメッセージの復元と context の `rooms` 欄を削除する)、RM-Q3 = b (transcript 内の room のメッセージの解釈を削除する)。

### 3. 過去の 1on1 の room のメッセージ (追加の裁定)

> 過去のroomメッセージは基本1on1があればほぼほぼじゅうぶんなので1on1のログを対象に過去のjsonlを無理やりユーザプロンプトとエージェント応答のmessageのjsonlを挿入して終わりにするでどうでしょう。その際mtime変わると面倒なのでmtimeは維持しといてください。

- 挿入か置換か: 「現物を見て適切にやってくれたらよい」
- 不可逆である点: 「もんだいない」。`--resume` への影響: 「どうでもよい。」
- 変換を 1 回のみ実行するスクリプトとし、製品のコードに含めないこと: 「OK」
- 対象の設定ディレクトリ: 「全部」

## 統括の決定

1. トップページ `/` は、room の画面の位置に、セッションの選択を案内する文のみを表示する (新しい画面・自動の移動を追加しない)。store の初期の view もこれに合わせる (`view: "home"`)
2. 本文中の `rNmM` 形式の参照はリンクにせず、テキストのまま表示する。`/r/…` の URL は未知のパスとして扱う
3. `ErrorCode.room_not_found`、`Paths.roomsDir`、`ADMIN_ID`、room ログの event のスキーマ (`storage-event.ts`) を削除する
4. transcript 内の room のメッセージの解釈を削除し、ccmsg の解釈は直送 (封筒と、セッション自身の `send` の tool・`ccmsg post|reply|notify` の Bash の呼び出し) のみにする。直送の封筒として読むのは、`ccmsg-mid` が daemon の発行する直送の mid の形 (`<32 桁の 16 進>/<1 からの連番>`) のもののみとし、それ以外の形の mid を持つ封筒は直送ではない一般の行とする。直送の解釈・表示・検索・並び順は変えない
5. `SayBubble`・`SayCallBubble`・`TurnRespondingRow` は room の描画のファイルから、内容を表す名前のファイルに移す
6. CatalogView の room の見本とサイドバーの ROOMS 区画を削除し、区画の高さの既定値を ROOMS の無い構成に合わせる
7. 削除した op (`rooms`・`room_history`・`read`) は「削除済みの op を拒否する」テストの一覧に加える
8. 直送の送信の Bash の呼び出しの結果の判定 (`classifyCcmsgSendResult`) は、終了コード 0 でトップレベルに `ok` のキーを持つ JSON のオブジェクトを返した結果を、直送 (`post` / `reply`) の答えの形でない応答として直送の送信とみなさない (`not-a-send`。`delivered` を併せ持つ場合も同じ)。その呼び出しは Timeline では一般の Bash の呼び出しとして表示し、dump には ccmsg の送信として出力しない。room の CLI の答えと、現役の `ccmsg notify` の成功の答え (`{"ok":true,"result":{…}}`、通知は配送している) がこれに当たる。`ok` を持たない JSON と、終了コードが 0 でない結果の扱いは変えない (failed)。room の語には依存しない
9. 過去の 1on1 の room のユーザの発言は、transcript の配送の行を通常のユーザのプロンプトの行に置換する (挿入ではなく置換。エージェントの応答は既に通常の応答として記録されているため挿入しない、[findings 2026-12-08-room-1on1-transcript-migration](../findings/2026-12-08-room-1on1-transcript-migration.md))。置換されなかった行 (再配送の封筒、他の room の発言と混在する行、group の room の発言、エージェントの `ccmsg post` の呼び出しと結果) は、room 専用の解釈なしで一般の行として表示する。daemon は `<dataDir>/rooms/` を読み書きしない (削除・移動・掃除の処理も持たない)

## 実装の細部

- webui
  - URL `/` の locator は `{ view: "home" }`。`/r/…` は `parseUrl` が `unknown` を返す
  - サイドバーの一覧の既定の高さ (`SIDEBAR_LIST_DEFAULT_PX`) は 255px。390x844 で今回実測した値は、SESSIONS の下の GLOBALS の区画 35px と下の余白 8px (計 43px)。上端から 1 行目までの 71px と行の間隔 59px は DR-0043 の実測値を用いた (今回は再計測していない)。255 = 71 + 43 + 59 × 2 + 23 (3 行目の覗く分、変更前の 292px と同じ割合) として導出した
  - ccmsg の吹き出し (`CcmsgBubble`) は直送のみを描く。人から届いたメッセージ (`ccmsg-from="user"`) は右寄せのユーザの吹き出しで、送り手の表示は `User`。宛先のない `reply` (人への返信) は宛先を表示しない
  - 封筒の本文から取り除く返信の行は、封筒自身の `mid` と送り手に対する直送の返信の行のみ。それ以外の最後の行は本文に残す
- daemon
  - dump の `SessionDumpSettings` から `dataDir` を削除した (dump が `<dataDir>` を読む理由が無くなったため)
  - セッション内の検索は、task-notification の `<event>` と `queue-operation` の enqueue を読まない。literal の検索語の前段の絞り込み (prefilter) は、二重に JSON エスケープされた綴りを持たない (room のメッセージの event の JSON が行の文字列に入る形のためだけにあった)
  - サイドバーの並び順 (最後のユーザの入力) は、通常のプロンプト (`origin.kind:"human"`)、引数付きの slash command、人から届いた直送の封筒を数える
- protocol
  - `PROTOCOL_VERSION` は変えない (hooks の bundle は変わらず、削除した op は webui のみが使っていたため)

## Consequences

- 旧版の webui (リロード前のタブ) が送る `rooms` / `room_history` / `read` は未知の op として拒否される。version-guard がリロードを促す
- room の時期のセッションの dump から、room のメッセージ (受信・送信) は出力されない。task-notification の中と、room のメッセージの mid を持つ封筒のメッセージはエントリにならず、teammate-message の中の room のメッセージは一般の peer-message として出力される。置換済みの 1on1 のユーザの発言は通常のユーザのエントリとして出力される
- `<dataDir>/rooms/` のファイルを読む手段は、ファイルを直接開くことのみになる

## 関連

- [DR-0036](./DR-0036-retire-rooms-for-p2p.md) — room 廃止と sid 宛 P2P 直送 (本 DR の前段)
- [DR-0027](./DR-0027-tl-ccmsg-canonical-lookup.md) §6 — 直送の封筒の Timeline 表示と dump
