// Whether a session's process runs in a macOS login other than the one the
// user is logged in at now (DR-0074 §14・§15), and the words the Status tab and
// the end of the session's Timeline say it with. The values come from the
// daemon: each session's login on its peer row (`PeerInfo.login`), the
// daemon's own login and the current login on the hello and ping replies and
// the `ev:"current_login"` push. Both views derive the warning from the store
// as they draw, so it comes and goes with the values.
import { sameLogin, type CurrentLogin, type LoginIdentity } from "@ccmsg/protocol";

/** What the daemon said of logins (DR-0074 §8・§9), as the store holds it. */
export interface DaemonLogins {
  /** The daemon's own login; absent when the daemon holds none (an OS other
   * than macOS, a daemon that does not say it). */
  login?: LoginIdentity;
  /** The login the user is logged in at now: `null` when the daemon found
   * no GUI login, absent when it could not tell. */
  current_login?: CurrentLogin;
}

/** The two logins of a hello or ping reply, without the rest of the reply.
 * A field the reply leaves out stays out: the daemon of this connection does
 * not know it, whatever an earlier connection said. */
export function daemonLoginsOf(reply: DaemonLogins): DaemonLogins {
  return {
    ...(reply.login !== undefined ? { login: reply.login } : {}),
    ...(reply.current_login !== undefined ? { current_login: reply.current_login } : {}),
  };
}

/** `held` with the current login of an `ev:"current_login"` push, which
 * leaves the field out when the daemon could not tell. */
export function withCurrentLogin(
  held: DaemonLogins,
  current: CurrentLogin | undefined,
): DaemonLogins {
  return {
    ...(held.login !== undefined ? { login: held.login } : {}),
    ...(current !== undefined ? { current_login: current } : {}),
  };
}

/** The session's process is in another login than the current one. */
export interface LoginWarning {
  /** The login the user is logged in at now. */
  current: LoginIdentity;
  /** The daemon runs in another login than the current one too: a session
   * restarted from here would start in the daemon's login. */
  daemonElsewhere: boolean;
}

/** The warning for a session whose login is `session`, or null. Said only
 * when both the session's login and the current login are known and they
 * differ: no warning while the current login is unknown or there is no GUI
 * login, nor for a session whose login is not known. */
export function loginWarningOf(
  session: LoginIdentity | undefined,
  daemon: DaemonLogins,
): LoginWarning | null {
  const current = daemon.current_login;
  if (session === undefined || current === undefined || current === null) return null;
  if (sameLogin(session, current)) return null;
  return {
    current,
    daemonElsewhere: daemon.login !== undefined && !sameLogin(daemon.login, current),
  };
}

/** The Status tab's message under the facts table (DR-0074 §14). */
export function statusLoginWarningText(warning: LoginWarning): string {
  return `このセッションのプロセスは、現在のログインとは別のログインで起動しています (現在のログインの asid は ${String(warning.current.asid)})。ssh や認証の操作が失敗することがあります。プロセスを再起動すると回復します。`;
}

/** The Timeline's line at its end (DR-0074 §15). */
export const TIMELINE_LOGIN_WARNING_TEXT =
  "このセッションのプロセスは、現在のログインとは別のログインで起動しています。再起動してください。";

/** Said with either message while the daemon is in another login too
 * (DR-0074 §14), split around the command it names. */
export const DAEMON_LOGIN_WARNING = {
  before:
    "daemon も現在のログインとは別のログインで動作しているため、このまま再起動しても同じログインで起動します。現在のログインの端末で ",
  command: "ccmsg daemon restart",
  after: " を実行してから再起動してください。",
} as const;

/** The title of the BOOTSESSIONUUID and ASID values while the warning
 * stands: the current login's values, to compare with the session's. */
export function currentLoginTitle(current: LoginIdentity): string {
  return `現在のログイン: bootsessionuuid ${current.bootsessionuuid}, asid ${String(current.asid)}`;
}
