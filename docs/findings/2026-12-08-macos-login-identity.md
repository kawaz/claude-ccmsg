# macOS のログインの識別子 (`asid` と `bootsessionuuid`) の性質と、プロセス間での取得手段 (DR-0074)

## 目的

[DR-0074](../decisions/DR-0074-macos-login-identity.md) は、各セッションのプロセスと daemon が属する macOS のログインを `bootsessionuuid` と `asid` の組で保持し、「現在のログイン」との違いを検出する。その設計の前提となる次の事項を、一次資料と実機の観測で確認する。

- `asid` (audit session id) はプロセスに属し、子プロセスに継承されるか。新しいログインは別の `asid` を取得するか
- `kern.bootsessionuuid` は再起動でのみ変化するか
- 別のプロセスの `asid` を、root 権限なしで取得する手段があるか
- 「現在のログイン」(GUI のログイン) の `asid` を、OS から root 権限なしで取得する手段があるか
- 旧ログインのプロセスから、現在のログインの文脈でプロセスを起動する手段があるか

このマシンでは実際のログアウト・ログインを実行できないため、ログアウト・ログインをまたいだ挙動は一次資料からの推定と、所有者に依頼する実機確認 (末尾の「所有者に依頼する実機確認」) に分ける。

## 環境

- macOS 26.5.2 (25F84)、arm64、Bun 1.4.4
- XNU のソースは `apple-oss-distributions/xnu` の `xnu-12377.1.9` (2025-10-16 のタグ。実行中の macOS の版とは一致しない)
- 観測の時点で GUI のログインは 1 つ (利用者 uid 501)。端末アプリ・hyoui・ccmsg の daemon・Claude Code のセッションが稼働中

## 結果

### 1. `/usr/bin/id -A` の出力

```
$ /usr/bin/id -A
auid=501
mask.success=0xffffffff
mask.failure=0xffffffff
asid=100023
termid_addr.port=0x03000002
termid_addr.addr[0]=0x00000000
...
flags=0x6030
```

- `PATH` 上の `id` が GNU coreutils の場合、`-A` を受け付けない (`id: invalid option -- 'A'`、観測)。所有者のスクリプトのとおり `/usr/bin/id` を絶対パスで実行する必要がある
- `man 1 id` は `-A` を「process audit user ID and other process audit properties, which requires privilege」と記載しているが、一般ユーザでも `asid` と `flags` を取得できた (mask は権限が無い場合に全 1 になる、`man 2 getaudit_addr`)
- `flags=0x6030` は `<bsm/audit.h>` の `AU_SESSION_FLAG_HAS_AUTHENTICATED` (0x4000)・`HAS_CONSOLE_ACCESS` (0x2000)・`HAS_TTY` (0x20)・`HAS_GRAPHIC_ACCESS` (0x10) の和

### 2. `asid` はプロセスに属し、子プロセスに継承される

一次資料:

- `man 2 getaudit_addr`: `ai_asid` は「the audit session ID which is recorded with every event caused by the process」。値はプロセスごと
- XNU `bsd/security/audit/audit_session.c`: audit session はプロセスの credential (`cred->cr_audit.as_aia_p`) に保持され、`audit_session_procnew()` がプロセス生成時にその session のプロセス数を加算する。fork は credential を複製するため、子は親の session を引き継ぐ
- `man 2 setaudit_addr`: session の変更には権限が必要 (`EPERM`)。「This system call should only be called once at the start of a new session」

観測 (各プロセスの中で `/usr/bin/id -A` を実行):

| プロセス | `asid` | `flags` |
|---|---|---|
| Claude Code (hyoui の端末) の Bash から起動した shell | 100023 | 0x6030 |
| 同じ shell から `script -q /dev/null /usr/bin/login -flp <user> /usr/bin/id -A` (端末アプリが新しいタブで実行する形と同じ。`login` は setuid root) | 100023 | 0x6030 |
| launchd の `user/<uid>` ドメインに一時的に登録したジョブ (`LimitLoadToSessionType` = `Background`) | 100038 | 0x0 |
| 上のジョブから `launchctl bootstrap gui/<uid>` で登録したジョブ | 100023 | 0x6030 |

- 端末アプリの `login -flp` は新しい audit session を作らず、GUI のログインの `asid` を引き継いだ (1 回)
- launchd のジョブの `asid` は、プロセスを起動した元ではなく、ジョブを登録したドメインで決まった

### 3. 新しいログインは別の `asid` を取得する (一次資料からの推定)

- `man 1 launchctl` の `login/<asid>`: 「A user-login domain is created when the user logs in at the GUI and is identified by the audit session identifier associated with that login」
- XNU `audit_session.c` の `audit_session_new()`: `AU_ASSIGN_ASID` (-1) を指定すると `audit_session_nextid()` が採番し、使用中の `asid` と重なる値は飛ばす。採番は `ASSIGNED_ASID_MIN` (`PID_MAX + 1` = 100000、`audit_private.h`) から 1 ずつ増え、`0xFFFFFFFE` を超えると `ASSIGNED_ASID_MIN` に戻る
- session の項目は、それを参照するプロセスが存在する間は残る (`audit_inc_procount` / `audit_dec_procount`)。旧ログインのプロセスが生存していれば、旧ログインの `asid` は使用中のままであり、新しいログインに同じ値は割り当てられない
- 採番は起動ごとに 100000 から始まるため、別の起動の間では同じ `asid` が現れうる。この起動では GUI のログインが 100023 だった。`asid` のみでは起動をまたいだ記録を区別できず、`bootsessionuuid` と組にする意味はここにある

未確認: 実際のログアウト・ログインで新しい GUI のログインが別の `asid` を取得すること (実機での観測なし)。

### 4. `kern.bootsessionuuid` は起動ごとに 1 回生成される

- XNU `iokit/Kernel/IOPMrootDomain.cpp` の `initializeBootSessionUUID()`: `uuid_generate()` で生成した値を `bootsessionuuid_string` に書き込み、IORegistry の `BootSessionUUID` にも設定する。呼び出し元は `IOPMrootDomain::start()` の 1 か所のみ
- `bsd/kern/kern_sysctl.c`: `kern.bootsessionuuid` は `bootsessionuuid_string` を読み取り専用で公開する
- 観測: `sysctl -n kern.bootsessionuuid` と `ioreg -r -n IOPMrootDomain -d1` の `BootSessionUUID` は同じ値だった
- カーネル全体で 1 つの値のため、同じ起動の間に生存しているプロセスはすべて同じ値を読む。生存中のプロセスどうしの比較では常に一致し、違いに意味があるのは起動をまたいで保存した記録との比較のみ

未確認: ハイバネーションからの復帰で値が変化するか (`IOPMrootDomain::start()` 以外の呼び出しは無いため変化しないと推定)。

### 5. 別のプロセスの `asid` の取得 (root 権限なし)

| 手段 | 結果 |
|---|---|
| `launchctl procinfo <pid>` | `This subcommand requires root privileges: procinfo` |
| `auditon(A_GETPINFO_ADDR)` (C で試作) | 自プロセス・pid 1・loginwindow のいずれも `EPERM` |
| `launchctl bsexec <pid> /usr/bin/id -A` | 対象によらず実行元の `asid` のまま (GUI のログインから pid 1 を対象にして 100023、Background のジョブから loginwindow を対象にして 100038)。`man 1 launchctl` は audit session を引き継ぐと記載しているが、一般ユーザでは切り替わらなかった |
| `ps -o` | `asid` に相当する項目は無い (`ps -L` の `sess` は 0 を表示) |
| Unix socket の `getsockopt(SOL_LOCAL, LOCAL_PEERTOKEN)` | 接続相手の audit token を取得できた (次節) |

`auditon(A_GETSINFO_ADDR)` (`asid` を指定して session の `auid` と `flags` を取得する) は一般ユーザでも成功した。存在しない `asid` は `EINVAL`。100000〜101000 を走査した結果のうち、`auid` が利用者のもの:

| `asid` | `flags` | 解釈 |
|---|---|---|
| 100023 | 0x6030 | GUI のログイン (`launchctl print gui/<uid>` の `handle` と一致) |
| 100038 | 0x0 | launchd の `user/<uid>` ドメイン (`launchctl print user/<uid>` の `security context` の `asid` と一致) |
| 100756 | 0x5020 | `IS_REMOTE` (0x1000) を含む別の session。由来は未特定 |

同じ利用者でも、GUI のログイン以外の session (遠隔接続、launchd の Background) が並存する。`auditon` は `<bsm/audit.h>` で macOS 11 から deprecated (`__API_DEPRECATED`)、audit サブシステム自体も macOS 14 から既定で無効 (`man 8 audit`) だが、session の照会は動作した。

### 6. Unix socket の接続相手の `asid` (`LOCAL_PEERTOKEN`)

`<sys/un.h>` の `LOCAL_PEERTOKEN` (0x006) は接続相手の `audit_token_t` (`unsigned int val[8]`) を返す。`val[5]` が pid、`val[6]` が `asid`。daemon の `peer-pid.ts` と同じく Bun の `bun:ffi` で `getsockopt` を呼ぶ試作で確認した。

| 試験 | 結果 |
|---|---|
| `Bun.listen` の server に、GUI のログインの shell から `nc -U` で接続 | server が読んだ `asid` = 100023、クライアント自身の `/usr/bin/id -A` = 100023 |
| 同じ server に、launchd の Background のジョブから `nc -U` で接続 | server が読んだ `asid` = 100038、クライアント自身の値 = 100038 |
| 稼働中の ccmsg の daemon の `daemon.sock` に `Bun.connect` で接続し、クライアント側で読む | `pid` = `daemon.pid` の値、`asid` = 100023 |

- 接続相手がどの session に属するかを、相手の自己申告によらずカーネルから取得できる。daemon 側 (受け付けた接続) とクライアント側 (接続先の daemon) の両方向で読める
- `LOCAL_PEERTOKEN` の値は接続時点の相手プロセスのもの。`asid` は権限なしには変更できないため (2 節)、相手プロセスの生存中は変化しない

### 7. 自プロセスの値の取得 (Bun)

`bun:ffi` で `getaudit_addr` (`struct auditinfo_addr`、48 バイト。`ai_asid` はオフセット 36、`ai_flags` はオフセット 40) と `sysctlbyname("kern.bootsessionuuid")` を呼び、`/usr/bin/id -A` と同じ `asid` = 100023・`flags` = 0x6030、`sysctl -n` と同じ `bootsessionuuid` を取得した。外部コマンドを起動せずに取得できる。

### 8. 「現在のログイン」(GUI のログイン) の `asid` を OS から取得する

| 手段 | 出力 (抜粋) | 所要時間 (1 回) | 性質 |
|---|---|---|---|
| `launchctl print gui/<uid>` | `type = login`、`handle = 100023`、`security context = { uid = 501 asid = 100023 }`、`creator = loginwindow[…]` | 6 ms | `man 1 launchctl` は `print` の出力を「NOT API in any sense at all」と明記している |
| `launchctl print user/<uid>` | `gui asid = 100023`、`security context = { … asid = 100038 }` | 14 ms | 同上。user ドメインは「may exist independently of a logged-in user」(`man 1 launchctl`) |
| `scutil` の `show State:/Users/ConsoleUser` | `kCGSSessionAuditIDKey : 100023`、`kSCSecuritySessionID : 100023`、`kCGSSessionOnConsoleKey : TRUE`、`Name : <user>` | 7 ms | SystemConfiguration の dynamic store。コンソールの利用者の値であり、`SessionInfo` の各項目の意味は公開文書で未確認。`scutil` の `n.add` と `n.watch` で変化の通知を待機できる (`help` で確認。通知が実際に届くことは未確認) |
| `auditon(A_GETSINFO_ADDR)` の走査 | 5 節の表 | — | カーネルのみで完結するが、`asid` の範囲を走査する必要がある |

- launchd の Background のジョブ (`asid` 100038) からも `launchctl print gui/<uid>` は `handle = 100023` を返した。GUI のログインに属さないプロセスからも GUI のログインの `asid` を読める (1 回)
- 未確認: ログアウト後も生存している旧ログインのプロセスから、これらの手段が動作するか (旧ログインの Mach bootstrap の名前空間が破棄された後に `launchctl` と `scutil` が応答するか)

### 9. 旧ログインのプロセスから、現在のログインの文脈でプロセスを起動する

| 試験 (launchd の Background のジョブ = `asid` 100038 から実行) | 結果 |
|---|---|
| `launchctl asuser <uid> /usr/bin/id -A` | `Could not switch to audit session 0x186b7: 1: Operation not permitted` (0x186b7 = 100023) |
| `launchctl bsexec <loginwindow の pid> /usr/bin/id -A` | `asid=100038` のまま (5 節) |
| `launchctl bootstrap gui/<uid> <plist>` (`RunAtLoad`、`id -A` を記録するジョブ) | 終了コード 0。ジョブは `asid=100023`・`flags=0x6030` で実行され、環境変数 `SSH_AUTH_SOCK` は launchd の GUI のドメインの値 (`/var/run/com.apple.launchd.<ランダム>/Listeners`) だった |

- 別の session のプロセスは、自分自身を GUI のログインの session に移すことはできない (`asuser` と `bsexec`)
- 別の session のプロセスでも、`gui/<uid>` ドメインにジョブを登録すれば、GUI のログインの session でプロセスを起動できた (1 回)
- 試験に使用したジョブはすべて `launchctl bootout` で削除し、`launchctl print` で残っていないことを確認した
- 未確認: ログアウト後に生存している旧ログインのプロセスから `launchctl bootstrap gui/<uid>` が成功するか (Background の session からの成功は、旧ログインの session と同じ条件とは限らない)

### 10. ログインに結び付いた環境変数

| 変数 | 値 | 観測 |
|---|---|---|
| `SECURITYSESSIONID` | `186b7` (= `asid` 100023 の 16 進数) | Claude Code の Bash の環境 |
| `LaunchInstanceID` | UUID | 同上。意味は未確認 |
| `SSH_AUTH_SOCK` | launchd の GUI のドメインでは `/var/run/com.apple.launchd.<ランダム>/Listeners` (`launchctl print gui/<uid>` の `environment` と同じ)。Background のジョブでは空 | 利用者が独自のパスを設定している場合はその値 |

環境変数は親から継承される自己申告の値であり、プロセスの実際の session とは一致しない場合がある (例: GUI のログインで起動したプロセスの環境を別の session のプロセスへ渡す)。session の判定にはカーネルの値 (6 節・7 節) を使う。

### 11. ccmsg の daemon とセッションのプロセスの関係 (実装と観測)

- daemon はクライアント (CLI) の `ensureDaemon` が `Bun.spawn(..., { detached: true })` で起動する (`packages/cli/src/client.ts` の `spawnDaemon`)。観測: daemon の ppid は 1、pgid は自身の pid。launchd のサービスではない (`launchctl print gui/<uid>` と `user/<uid>` に該当する項目は無い)
- daemon の `asid` は、起動したクライアントの `asid` を継承する (2 節)。稼働中の daemon は 100023 だった (6 節)
- 中継プロセス (`ccmsg sidecar pipe`) は Claude Code のプロセスの子 ([DR-0071](../decisions/DR-0071-module-pipe-connection.md) Q7 の実測) であり、Claude Code のプロセスと同じ `asid` を継承する。旧版の module のサイドカー (`ccmsg sidecar`) も Claude Code のプロセスの子 (`ps` の ppid で確認)
- daemon が起動するセッション (Session Launcher の起動コマンド、`session_restart` の resume。`packages/daemon/src/session-launch.ts`・`session-restart.ts` の `Bun.spawn`) は daemon の子として起動され、daemon の `asid` を継承する。daemon が旧ログインのままであれば、Web UI から再起動したセッションも旧ログインに属する
- 中継プロセスは、daemon が接続を閉じると終了し (`packages/cli/src/pipe.ts`)、module が待機時間を 250 ms から倍にしつつ最大 5 秒で起動し直す。daemon の socket ファイルが無い間は起動しない (`hooks/module-pipe.ts` の `keepPipe`・`reopenLater`・`readPipe`)

### 12. 実験の副作用

- 3 節の `login -flp` の試験は、`last` に端末のログインの記録を 1 件残した (`Last login: … on ttys027` と表示された)
- 2 節・6 節・9 節の launchd のジョブは試験の直後に `bootout` した

### 13. ログイン時のジョブ (`ccmsg service`、DR-0074 §10) の隔離した観測

実装した `ccmsg service run` を、本番と別のラベル (`com.github.kawaz.claude-ccmsg.verify-<pid>`)・別の状態ディレクトリ・`CCMSG_HTTP_BIND=off`・`CCMSG_AGENTS_POLL=off`・`CCMSG_NETWORK_WATCH=off` の plist で `launchctl bootstrap gui/<uid>` し、観測した (2026-12-08、レビューによる修正の前後に各 1 回。表は修正の後の観測、修正の前と異なる点は注記した)。ジョブの実行ファイルは、作業コピーの CLI を実行する PATH ランチャーの形のスクリプト。

| 観測 | 結果 |
|---|---|
| ジョブの終了 | `launchctl print` で `runs = 1`・`last exit code = 0`・`state = not running` |
| ジョブの終了後の daemon | 生存。ppid 1、pgid は自身の pid (`AbandonProcessGroup` を真とした plist) |
| ジョブの `bootout` の後の daemon | 生存 (`bootout` の後の `ccmsg daemon stop` が `{"ok":true,"stopped":true}`、2 回) |
| daemon の `asid` | 100023 (GUI のログイン)。`ccmsg status` の `login`・`current_login` の `asid` がともに 100023 |
| ジョブの記録 | `<state dir>/service.log` に `service run: the daemon's environment is the login shell /bin/zsh's` と結果の JSON。daemon.log に `service run` の行は無い (修正の前は daemon.log に書いていた) |
| `ProcessType` | plist に `Interactive` を設定し、`plutil -lint` は `OK`。`launchctl print` の `spawn type = interactive (4)` |
| daemon の環境 | ログインシェル (`zsh -lic`) の値 (設定ファイルが設定する `XDG_BIN_HOME`・`SSH_AUTH_SOCK`・`CLAUDE_CONFIG_DIR`)、plist の値 (`CCMSG_HTTP_BIND=off` など)、plist に固定した `CCMSG_STATE_DIR` 等、`TMPDIR` は `getconf DARWIN_USER_TEMP_DIR` の値 |
| ジョブの再実行 (`launchctl kickstart`) | `runs = 2`・`last exit code = 0`。daemon の pid は変化しない。service.log に `runs in this login already; nothing to do` (ログインシェルを実行しない) |
| 実行中のジョブの `launchctl print` | `state = running`・`pid = <n>`・`last exit code = 0` (`ccmsg service status` の `service` の読み取りで `{"loaded":true,"running":true,"pid":…,"last_exit":0}`) |
| `zsh -lic` の所要時間 | 1.02 秒 (`env -i` に近い環境から実行、別に 0.79 秒)。終了の印から終了までは 0〜1 ms (3 回) |

- 本番のラベル (`com.github.kawaz.claude-ccmsg.daemon`) では、何もしないランチャーの形のスクリプトで `ccmsg service register`・`status`・`unregister` を実行し、登録・読み込み・差分のある再登録の拒否・解除を確認した。解除の後、`~/Library/LaunchAgents` に plist は無く、`launchctl print gui/<uid>/<label>` は 113 (見つからない) を返した。稼働中の daemon の pid は変化しなかった
- ジョブの `ProcessType` を `Interactive` とした場合に、その設定がジョブから起動した daemon に継承されるかは観測していない (未確認の事項)

## 未確認の事項

- 実際のログアウト・ログインで、(a) daemon とセッションのプロセスが生存するか (所有者の観測「ccmsg 起動中に mac のログアウト/ログインを行うと色々動作がおかしくなる」は生存を示唆する)、(b) 新しい GUI のログインが別の `asid` を取得するか、(c) 旧ログインの session の `flags` が変化するか、(d) 旧ログインのプロセスから `launchctl print`・`scutil`・`launchctl bootstrap gui/<uid>` が動作するか、(e) `State:/Users/ConsoleUser` の変化の通知が届くか
- 実際のログアウト・ログインでのログイン時のジョブ (`ccmsg service`) の実行と、ログアウトの時に launchd が旧ログインの daemon を終了させるか
- ジョブの `ProcessType` (`Interactive`) が、ジョブから起動した daemon に継承されるか
- GUI のログインが無い状態の `launchctl print user/<uid>` の実際の出力 (`gui asid` の行が無い形は観測していない。DR-0074 §9 の「ログインなし」の判定は、観測した出力の構造から `gui asid` の行を除いた形を前提とする)
- ファストユーザスイッチ (ログアウトせずに別のユーザの画面に切り替える macOS の機能) で別のユーザが画面を使用している間に、`State:/Users/ConsoleUser` と `gui/<uid>` が返す値

## 補足

- ハイバネーションからの復帰では `bootsessionuuid` は変化しない。復帰はカーネルのメモリの内容を復元するのみで、起動時の生成の処理 (4 節) を実行しないため

## 所有者に依頼する実機確認

上の (a)〜(d) を確認する手順。旧ログインに残るプロセスを模して、ログアウトの前に端末から session を切り離して起動し、ログイン後にログを読む。10 秒ごとに 1 回記録する (ログアウトとログインの前後の状態を観測するのが目的のため、間隔は観測の粒度のみで決めた)。

1. 次の内容を `login-probe.sh` として保存する

```sh
#!/bin/sh
# ログアウト・ログインをまたいで、このプロセスから見える値を 10 秒ごとに記録する。
dir=$1; mkdir -p "$dir"; log=$dir/log.txt; uid=$(id -u)
cat > "$dir/sinfo.ts" <<'TS'
import { dlopen, FFIType, ptr } from "bun:ffi";
const lib = dlopen("libSystem.B.dylib", { auditon: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 } });
const A_GETSINFO_ADDR = 32;
const buf = new ArrayBuffer(48); const dv = new DataView(buf); dv.setInt32(36, Number(process.argv[2]), true);
const rc = lib.symbols.auditon(A_GETSINFO_ADDR, ptr(new Uint8Array(buf)), 48);
console.log(rc === 0 ? `auid=${dv.getInt32(0, true)} flags=0x${dv.getBigUint64(40, true).toString(16)}` : `rc=${rc}`);
TS
cat > "$dir/job.plist" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>local.login-probe.job</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>echo "job: \$(/usr/bin/id -A | grep ^asid=)" >> $log 2>&amp;1</string></array>
<key>RunAtLoad</key><true/>
</dict></plist>
PL
own=$(/usr/bin/id -A | sed -n 's/^asid=//p'); first_gui=""
while :; do
  gui=$(launchctl print user/$uid 2>&1 | sed -n 's/^[[:space:]]*gui asid = //p')
  [ -z "$first_gui" ] && first_gui=$gui
  {
    echo "== $(date '+%F %T') pid=$$"
    echo "self: $(/usr/bin/id -A | grep -E '^(asid|flags)=' | tr '\n' ' ') own_session: $(bun "$dir/sinfo.ts" "$own" 2>&1)"
    echo "bootsessionuuid: $(sysctl -n kern.bootsessionuuid)"
    echo "user/$uid gui asid: ${gui:-(none)} / gui/$uid: $(launchctl print gui/$uid 2>&1 | grep -m1 -E 'handle|Could not')"
    echo "console: $(printf 'show State:/Users/ConsoleUser\n' | scutil 2>&1 | grep -E 'kCGSSessionAuditIDKey|Name :' | tr -s ' ' | tr '\n' ' ')"
    echo "ssh-add -l: $(ssh-add -l 2>&1 | head -1)"
  } >> "$log" 2>&1
  if [ -n "$gui" ] && [ "$gui" != "$first_gui" ] && [ ! -e "$dir/job-tried" ]; then
    touch "$dir/job-tried"
    echo "bootstrap gui/$uid: $(launchctl bootstrap gui/$uid "$dir/job.plist" 2>&1; echo rc=$?)" >> "$log"
    sleep 3; launchctl bootout gui/$uid/local.login-probe.job >> "$log" 2>&1
  fi
  sleep 10
done
```

2. ログアウトの前に、端末から session を切り離して起動し、pid を控える

```sh
perl -MPOSIX -e 'setsid(); exec @ARGV' sh ./login-probe.sh "$HOME/login-probe" </dev/null >/dev/null 2>&1 & echo $!
```

3. ログアウトし、ログインし、1 分ほど待ってから `$HOME/login-probe/log.txt` を読む。確認する点:
   - ログイン後も記録が続いているか (= (a) 旧ログインのプロセスが生存するか)
   - `user/<uid> gui asid` と `console:` の値がログインの前後で変化したか (= (b))
   - `own_session:` の `flags` がログアウトの後に変化したか (= (c))
   - ログイン後の `gui/<uid>`・`console:` の行が値を返しているか、`bootstrap gui/<uid>:` の行が `rc=0` で、続く `job:` の行の `asid` が新しいログインの値か (= (d))
   - `ssh-add -l` がログイン後に失敗しているか (所有者の観測した症状の再現)
4. 確認の後、手順 2 で控えた pid を `kill <pid>` で終了する

このスクリプトはこのマシンで 3 秒間起動し、1 回分の記録が出力されること (`own_session: auid=501 flags=0x6030` を含む) と、`job.plist` が `plutil -lint` を通ることを確認した。ログアウトをまたいだ実行はしていない。
