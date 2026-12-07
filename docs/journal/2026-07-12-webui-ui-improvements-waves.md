# webui UI 改善 7 Wave (v0.18.0 → v0.24.0) + 運用トラブル 2 件

kawaz の UI 改善要望リスト (2026-07-11 夜) を、kawaz 就寝中に ultracode (Workflow 3 本、実装 12 worker + Fable adversarial レビュー 3 本 + fix 3 本) で自律進行して順次出荷した記録。

## 出荷内容

- **v0.18.0 (Wave 1)**: room rename (`set_title` op、✎ → Shift+Enter 確定 + `isComposing` 考慮)、Shiki 置換 (ts / js / jsx を tsx グラマー 1 本に集約、gzip 47.7 → 185 KB で裁定許容)、Timeline tools folding (`▶ N items`)、thinking markdown 表示、identicon アバター、Composer の Shift+Enter 送信統一。
- **v0.19.0 (Wave 2)**: `claude agents --json` 5s polling (`~/.claude*` 自動検出 = 複数 `CLAUDE_CONFIG_DIR`、user subscriber あり時のみ)、SESSIONS 複数行化 (badge / sid / cwd / ▷ 兄弟 ws)、transcript live tail (`transcript_subscribe` op、親 dir `fs.watch` + 2s backup poll ハイブリッド)、thinking 翻訳タブ (`original|ja`、Chrome Translator API)、システム由来 user メッセージ分類 (`isMeta` + リテラルタグ)、SessionView Rooms タブ、`ping` provenance (exe / script) + フッター表示、スプリッタ折り畳みボタン撤去 (kawaz 依頼)。
- **v0.19.1**: CI Linux fail の根治 (詳細は下記)。
- **v0.20.0 (Wave 3)**: `to` 配信フィルタ ([DR-0011](../decisions/archive/DR-0011-to-delivery-filter.md): `to` 列挙 + 送信者 + `u1` のみ配信、live / replay / join-snapshot 3 経路、不正 `to` は `invalid_args`)、`invite` op + SESSIONS 行の DnD 招待 (招待先へ snapshot 配送)、ROOM メンバー表示を `repo名/ws` 形式 (owner 省略)、許可 Origin 永続化 (`allowed-origins.json` + `ccmsg origins add/remove/list`)。
- **v0.21.0 (Wave 4, [DR-0012](../decisions/archive/DR-0012-room-archive-and-kick.md))**: room アーカイブ (`archive_room` op、表示整理のみで post / 配信は不変、リスト最下部の折り畳みへ)、`kick` op (admin 専用 ✕ ボタン、通常 leave と同一意味論、kick / leave 後は `dedupEligible` 解除で dedup fold への msg 消失を防止)、チャットメッセージ行の identicon、メンバーチップの非接続グレー + 打ち消し線、システム由来 user メッセージの folding 包含 (境界 = 本物のユーザ発話 + assistant text)、セッションリストの status セクション化 (Busy / Idle / Done / 未起動、バッジ撤去)、クリック時の既定表示を Timeline に変更、モバイルサイドバー 85vw。
- **v0.22.0 (Wave 5 / 5b)**: Timeline 全 fold アイテムを「▶ 時刻 ラベル」1 行 summary に統一 (`task-notification` 等も `details` 化)、チャット吹き出し化 (ユーザ右 / アシスタント左 / ccmsg 第三者色 + `msg/raw` タブ、`extractCcmsgMessages` で `teammate-message`・`task-notification` 内の `type:"msg"` を抽出)、fold ラベル「N thinkings + M items」、fold 展開時の thinking 自動展開 + ja、`[SYSTEM NOTIFICATION]` バナー付き通知の user-prompt 誤判定修正 (実 transcript E2E で発見)。フォームの `[保存]` `[作成]` ボタン (iPad)、フォーム外タップキャンセル (`useDismissOnOutsidePointer`、pointerdown + up 移動量判定でスクロール誤爆防止)、編集中アーカイブボタン非表示 (`:has()`)、SESSIONS / ROOMS 選択の hash 一元化 (`selectedRoomId` / `selectedSid`)。
- **v0.23.0 (Wave 6)**: Files ツリー最上層の ws 層化 (dot 非表示、自 ws 先頭 + open)、SESSIONS の ▷ 完全撤去、スプリッタのタッチヒット拡大 (`pointer:coarse` 限定 — マウス環境で広げるとツリーのスクロールバーを奪うことがレビューで判明)。
- **v0.24.0 (Wave 7、kawaz 外出中の自律進行)**: `ev:"peers"` push (チップのグレー表示を live 化、issue close)、user role の join backlog 無制限化 (リロード後の ROOM 過去ログ全件表示、kawaz 指示)、**WS 送信の backpressure 修正** (v0.6.0 で UDS 側のみ直していた無音欠落の WS 対称対応 — 無制限化で顕在化する前にレビューが検出)、システムメッセージの `rich|raw` タブ、接続中メンバーチップへの TL リンク、`package.json` `typecheck` への webui 追加 (盲点 issue close)。フルスイート flaky (1/4 で 1 fail、未特定) は追跡 issue を起票。

## ハマり所と解決

- **ext4 の inode 再利用で live tail の rewrite 検知が CI でのみ fail**: unlink 直後の再作成が同一 `ino` を得る (APFS では起きない)。`ino` + `birthtime` + 「消失観測後の次出現で無条件リセット (`sawMissing`)」の 3 重判定で根治 (v0.19.1、CI 実環境で green 確認)。
- **macOS / Bun の `fs.watch` は「close 後の同一パス再 watch」が無発火**: 最小再現で確認し、親ディレクトリ watch + basename フィルタへ切り替え。高負荷時の FSEvents 遅延対策として 2s backup poll も併用。
- **リリース後も旧 daemon が旧 webui を配信し続ける**: newer-wins upgrade は新 client の接触が契機であり、push のみでは発動しない。`just push` 後に最新実体で 1 回接触する `_local-daemon-upgrade` タスクを追加 ([2026-07-12-post-release-daemon-upgrade-lag.md](../issue/archive/2026-07-12-post-release-daemon-upgrade-lag.md))。
- **caddy reverse proxy 経由で `app.js` だけ 403**: HTML は `Origin` ヘッダなしで通るが、module script は CORS モードで `Origin` が付与され、daemon の Origin 検証 (env + tailscale 自動のみ) に拒否された。curl マトリクス (`Origin` 有無 × 経路) で確定し、`allowed-origins.json` による恒久対応を導入 (mtime ゲート、検証失敗時のみ再読込するため追加が即時反映され通常経路は fs に触れない)。caddy 側での `Origin` 書き換えは検証の無効化になるため不採用 (`canddy-app-proxy` セッションと r5 で合意)。
- **`CCMSG_SID` なし post が `u1` 名義に化ける**: 実運用で踏んだ (`wip-proxy` セッションから指摘)。[2026-07-12-prevent-u1-masquerade-on-missing-sid.md](../issue/archive/2026-07-12-prevent-u1-masquerade-on-missing-sid.md) に集約。

## 設計判断 (詳細は DR / issue)

- **[DR-0011](../decisions/archive/DR-0011-to-delivery-filter.md)**: `to` を mention から配信フィルタへ変更。`u1` は常時配信の例外 (webui 観察が壊れず、User にはエージェント的コンテキストコストがない)。storage / read は不変のため、エージェントは `mid` の飛びで存在に気づき、必要なら `read` で取得できる (kawaz 指示の意味論)。
- **Passkey 署名 post** (kawaz 発案): [2026-07-12-passkey-signed-post-antispoofing.md](../issue/2026-07-12-passkey-signed-post-antispoofing.md) に評価付きで記録。リプレイ対策 (challenge への `ts` / `nonce`) と署名粒度 (post 単位 vs セッション単位) のすり合わせ待ち。

## 残タスク (kawaz 判断待ち)

- Passkey 設計のすり合わせ (上記 issue)
- システムメッセージのタイプ別リッチ表示タブ (分類 `kind` 実装済み、表示は素のまま + チップ)
- webui 作業操作系 ([2026-07-09-webui-workspace-roadmap.md](../issue/archive/2026-07-09-webui-workspace-roadmap.md)、「基本的な作業」の定義待ち)
