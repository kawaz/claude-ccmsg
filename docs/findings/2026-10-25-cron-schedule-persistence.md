# CronCreate / ScheduleWakeup の予定は、プロセスを止めて resume した後に残るか

- Date: 2026-10-25
- 対象: Claude Code 2.1.309
- 動機: [DR-0028](../decisions/DR-0028-session-kill.md) の restart (停止して同じ id で resume する) の前後で、セッションの予定がどうなるかを把握する。restart は予定の有無を調べない (固定文の prompt) と決まったため、観測分のみ記録する

## 判明した事実

実 config dir の試験用セッションで model に CronCreate / CronDelete / ScheduleWakeup を呼ばせ、Stop hook 入力の `session_crons` (harness が保持している予定) を SIGTERM 停止の前後と resume 後に確認した。

- **CronCreate**: 予定はディスクに書かれない (cwd の `.claude/scheduled_tasks.lock` に `{sessionId, pid, procStart, acquiredAt}` があるだけで、プロセス終了で消える。`durable: true` も効かない)。それでも resume すると同じ id・schedule・prompt で復元された (transcript から再構築していると読める。CronDelete 済みのものと発火済みの one-shot は復元されない)
- **ScheduleWakeup**: ScheduleWakeup の予定、および wakeup 発火後に harness が tool 呼び出しなしで入れた次の wakeup は復元されなかった
- **`session_crons` の仕様**: harness の予定一覧は Stop / SubagentStop hook 入力の `session_crons` にのみ現れる。各要素は CronCreate 由来か ScheduleWakeup 由来かの区別を持たない
