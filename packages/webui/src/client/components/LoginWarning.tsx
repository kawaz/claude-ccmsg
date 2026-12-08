// The login warnings (DR-0074 §14・§15): a session whose process runs in
// another macOS login than the current one is told under the Status tab's
// facts table and at the end of the session's own Timeline, each derived from
// the store as it draws (login-warning.ts).
import { useApp } from "../context.ts";
import {
  DAEMON_LOGIN_WARNING,
  TIMELINE_LOGIN_WARNING_TEXT,
  loginWarningOf,
  statusLoginWarningText,
  type LoginWarning,
} from "../login-warning.ts";
import { sameJson, useStoreState } from "../useStore.ts";

/** The login warning of the session `sid` as the store has it now. */
export function useLoginWarning(sid: string): LoginWarning | null {
  const { store } = useApp();
  return useStoreState(
    store,
    (s) =>
      loginWarningOf(s.peers.find((candidate) => candidate.sid === sid)?.login, s.daemonLogins),
    sameJson,
  );
}

/** The sentence said while the daemon is in another login too. */
function DaemonLoginNote() {
  return (
    <>
      {DAEMON_LOGIN_WARNING.before}
      <code>{DAEMON_LOGIN_WARNING.command}</code>
      {DAEMON_LOGIN_WARNING.after}
    </>
  );
}

/** Under the Status tab's facts table (DR-0074 §14): the warning, the way to
 * the 再起動 of セッション操作 below when this view offers it, and the
 * daemon's own login when that is elsewhere too. */
export function StatusLoginWarning({
  warning,
  restartable,
}: {
  warning: LoginWarning;
  /** セッション操作 shows 再起動 for the session. */
  restartable: boolean;
}) {
  return (
    <div class="status-login-warning" role="alert">
      <p>{statusLoginWarningText(warning)}</p>
      {restartable ? <p>下の「セッション操作」の「再起動」から再起動できます。</p> : null}
      {warning.daemonElsewhere ? (
        <p>
          <DaemonLoginNote />
        </p>
      ) : null}
    </div>
  );
}

/** The end of the session's own Timeline while its process is in another
 * login than the current one (DR-0074 §15), under Waiting...: the same kind
 * of row as `WaitingNotice`, not a line of the conversation. Draws nothing
 * otherwise. */
export function TimelineLoginNotice({ sid }: { sid: string }) {
  const warning = useLoginWarning(sid);
  if (warning === null) return null;
  return (
    <div class="tl-line tl-login-notice" role="status">
      <span class="tl-login-notice-label">{TIMELINE_LOGIN_WARNING_TEXT}</span>
      {warning.daemonElsewhere ? (
        <span class="tl-login-notice-daemon">
          <DaemonLoginNote />
        </span>
      ) : null}
    </div>
  );
}
