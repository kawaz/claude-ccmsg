// The macOS login a process belongs to (DR-0074 §6): the boot it runs in
// (`kern.bootsessionuuid`) and its audit session (`asid`). Two values are the
// same login when both fields are equal. Carried by a session's peer row
// (`PeerInfo.login`), by the daemon's own hello and ping replies (`login`),
// and as the login the user is logged in at now (`current_login`, §9).
import * as v from "valibot";
import type { Output } from "./parse.ts";

export const LoginIdentitySchema = v.object({
  /** `sysctl kern.bootsessionuuid`: made once per boot. */
  bootsessionuuid: v.string(),
  /** The audit session id (`getaudit_addr`'s `ai_asid`, `/usr/bin/id -A`'s
   * `asid`), unsigned. A process keeps the one it was started with. */
  asid: v.pipe(v.number(), v.integer(), v.minValue(0)),
});
export type LoginIdentity = Output<typeof LoginIdentitySchema>;

/** The login the user is logged in at now, as the daemon last read it
 * (DR-0074 §9): the GUI login of the daemon's user (launchd's `gui/<uid>`).
 * `null` when the read found no GUI login; the field is left out when the
 * daemon could not tell (no read yet, `launchctl` failed or printed what does
 * not read, an OS other than macOS). */
export const CurrentLoginSchema = v.nullable(LoginIdentitySchema);
export type CurrentLogin = Output<typeof CurrentLoginSchema>;

/** Whether two logins are the same (DR-0074 §6). */
export function sameLogin(a: LoginIdentity, b: LoginIdentity): boolean {
  return a.bootsessionuuid === b.bootsessionuuid && a.asid === b.asid;
}
