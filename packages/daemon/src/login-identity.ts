// The macOS login a process belongs to and the login the user is logged in at
// now (DR-0074 §6, §8, §9).
//
// A login is the pair of the boot (`kern.bootsessionuuid`) and the audit
// session (`asid`). A process keeps the audit session it was started with, so
// one started before a logout and a login stays in the earlier one. This
// process's own pair is read through bun:ffi with no command run:
// `getaudit_addr(2)` (`struct auditinfo_addr`, 48 bytes, `ai_asid` an int at
// offset 36) and `sysctlbyname("kern.bootsessionuuid")`. Both match
// `/usr/bin/id -A` and `sysctl -n kern.bootsessionuuid` (findings
// 2026-12-08-macos-login-identity §7).
//
// The login the user is logged in at now is the GUI login of this process's
// user, launchd's `gui/<uid>` domain: `launchctl print user/<uid>` prints its
// asid on a `gui asid = <n>` line, and no such line while there is no GUI
// login. launchctl calls that output "NOT API" (`man 1 launchctl`), so an
// output this module does not read is taken as "cannot tell", never as a
// login that changed.
import { dlopen, FFIType, ptr } from "bun:ffi";
import * as v from "valibot";
import {
  errorText,
  parseWith,
  sameLogin,
  type CurrentLogin,
  type LoginIdentity,
} from "@ccmsg/protocol";

/** `sizeof(struct auditinfo_addr)` and where `ai_asid` sits in it. */
const AUDITINFO_ADDR_BYTES = 48;
const AI_ASID_OFFSET = 36;
/** Room for `kern.bootsessionuuid`: a 36-character UUID and its NUL. */
const BOOTSESSIONUUID_BYTES = 64;

const BootSessionUuidSchema = v.pipe(v.string(), v.uuid());

const libSystem =
  process.platform === "darwin"
    ? dlopen("libSystem.B.dylib", {
        getaudit_addr: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
        sysctlbyname: {
          args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
          returns: FFIType.i32,
        },
      })
    : undefined;

/** This process's audit session id, or undefined off macOS or when the call
 * fails. */
export function ownAsid(): number | undefined {
  if (libSystem === undefined) return undefined;
  const info = new Uint8Array(AUDITINFO_ADDR_BYTES);
  if (libSystem.symbols.getaudit_addr(ptr(info), info.byteLength) !== 0) return undefined;
  return new DataView(info.buffer).getInt32(AI_ASID_OFFSET, true);
}

/** `kern.bootsessionuuid`, or undefined off macOS, when the call fails or
 * when what it gives is not a UUID. */
export function bootSessionUuid(): string | undefined {
  if (libSystem === undefined) return undefined;
  const name = new TextEncoder().encode("kern.bootsessionuuid\0");
  const value = new Uint8Array(BOOTSESSIONUUID_BYTES);
  const length = new BigUint64Array([BigInt(value.byteLength)]);
  const rc = libSystem.symbols.sysctlbyname(ptr(name), ptr(value), ptr(length), null, 0);
  if (rc !== 0) return undefined;
  const end = value.indexOf(0);
  const text = new TextDecoder().decode(value.subarray(0, end < 0 ? Number(length[0]) : end));
  const read = parseWith(BootSessionUuidSchema, text);
  return read.ok ? read.value : undefined;
}

/** This process's login (DR-0074 §8), or undefined off macOS or when either
 * value cannot be read. */
export function ownLogin(): LoginIdentity | undefined {
  const bootsessionuuid = bootSessionUuid();
  const asid = ownAsid();
  return bootsessionuuid === undefined || asid === undefined
    ? undefined
    : { bootsessionuuid, asid };
}

/** What one read of the GUI login's asid found (DR-0074 §9): its asid, no GUI
 * login, or nothing to tell by. */
export type GuiAsidRead =
  | { readonly state: "known"; readonly asid: number }
  | { readonly state: "none" }
  | { readonly state: "unknown"; readonly why: string };

const GUI_ASID_LINE = /^\s*gui asid = (.*)$/u;
const ASID_TEXT = /^\d+$/u;

/** Read what `launchctl print user/<uid>` printed for `uid`. Known when it is
 * the user domain of `uid` and has one `gui asid` line with a number on it;
 * none when it is that domain with no `gui asid` line; unknown otherwise (a
 * first line of another shape, a `gui asid` line whose value is not a number,
 * several that differ). */
export function readLaunchctlUser(text: string, uid: number): GuiAsidRead {
  const lines = text.split("\n");
  const head = lines[0]?.trim();
  if (head !== `user/${String(uid)} = {`) {
    return { state: "unknown", why: `the first line is not the user/${String(uid)} domain's` };
  }
  const values = new Set<string>();
  for (const line of lines) {
    const match = GUI_ASID_LINE.exec(line);
    const value = match?.[1]?.trim();
    if (value !== undefined) values.add(value);
  }
  if (values.size === 0) return { state: "none" };
  const [value] = values;
  if (values.size > 1 || value === undefined || !ASID_TEXT.test(value)) {
    return { state: "unknown", why: `the gui asid lines read ${[...values].join(", ")}` };
  }
  const asid = Number(value);
  return Number.isSafeInteger(asid)
    ? { state: "known", asid }
    : { state: "unknown", why: `gui asid ${value} is out of range` };
}

/** `launchctl` is in the base system at this path on macOS. */
const LAUNCHCTL = "/bin/launchctl";

/** How long one `launchctl print` may take. Design rationale: one read was
 * measured at 14 ms (findings 2026-12-08-macos-login-identity §8); the bound
 * only keeps a launchctl that does not answer from holding a hello that waits
 * on the read, and a read past it is taken as "cannot tell". */
const LAUNCHCTL_TIMEOUT_MS = 2000;

/** Run `launchctl print user/<uid>` and read it (readLaunchctlUser). A
 * launchctl that cannot be started, ends other than with 0 or takes longer
 * than its bound is unknown. */
export async function readGuiAsid(uid: number): Promise<GuiAsidRead> {
  try {
    const proc = Bun.spawn([LAUNCHCTL, "print", `user/${String(uid)}`], {
      env: {},
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      signal: AbortSignal.timeout(LAUNCHCTL_TIMEOUT_MS),
    });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (exitCode !== 0) {
      return { state: "unknown", why: `launchctl print exited ${String(exitCode)}` };
    }
    return readLaunchctlUser(stdout, uid);
  } catch (e) {
    return { state: "unknown", why: `launchctl print did not run: ${errorText(e)}` };
  }
}

/** readGuiAsid for the user this process runs as. */
export function readUsersGuiAsid(): Promise<GuiAsidRead> {
  const uid = process.getuid?.();
  return uid === undefined
    ? Promise.resolve({ state: "unknown", why: "this process has no uid" })
    : readGuiAsid(uid);
}

/** The current login as the wire carries it (CurrentLoginSchema): a login,
 * `null` for none, undefined for "cannot tell". */
export type CurrentLoginRead = CurrentLogin | undefined;

/** Whether two reads of the current login say the same. */
function sameRead(a: CurrentLoginRead, b: CurrentLoginRead): boolean {
  if (a === undefined || b === undefined || a === null || b === null) return a === b;
  return sameLogin(a, b);
}

export interface LoginWatchDeps {
  /** The daemon's own login (ownLogin): undefined off macOS, and the watch
   * then reads nothing. */
  own: LoginIdentity | undefined;
  /** One read of the GUI login's asid (readGuiAsid for this user). */
  readGuiAsid(): Promise<GuiAsidRead>;
  /** The read came out other than the one before. */
  changed(current: CurrentLoginRead): void;
  log: { info(msg: string): void };
}

/** How often the daemon reads the current login with nothing else asking it
 * to (DR-0074 §9): the bound on how long a webui tab kept open across a
 * logout and a login shows what it showed before. */
export const LOGIN_READ_INTERVAL_MS = 60_000;

/** The daemon's own login and its latest read of the current login
 * (DR-0074 §8, §9). Reads asked while one is under way share it. */
export class LoginWatch {
  readonly own: LoginIdentity | undefined;
  readonly #deps: LoginWatchDeps;
  #current: CurrentLoginRead = undefined;
  #reading: Promise<CurrentLoginRead> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(deps: LoginWatchDeps) {
    this.own = deps.own;
    this.#deps = deps;
  }

  /** The latest read: undefined before the first and whenever the last could
   * not tell. */
  get current(): CurrentLoginRead {
    return this.#current;
  }

  /** Read the current login now, or join the read under way, and resolve to
   * its result. With no own login (off macOS) nothing is read. */
  refresh(): Promise<CurrentLoginRead> {
    const own = this.own;
    if (own === undefined) return Promise.resolve(undefined);
    this.#reading ??= this.#read(own).finally(() => {
      this.#reading = undefined;
    });
    return this.#reading;
  }

  async #read(own: LoginIdentity): Promise<CurrentLoginRead> {
    const read = await this.#deps.readGuiAsid();
    const next: CurrentLoginRead =
      read.state === "known"
        ? { bootsessionuuid: own.bootsessionuuid, asid: read.asid }
        : read.state === "none"
          ? null
          : undefined;
    if (!sameRead(next, this.#current)) {
      this.#current = next;
      this.#deps.log.info(
        `current login: ${read.state === "known" ? `asid ${String(read.asid)}` : read.state === "none" ? "no GUI login" : `cannot tell (${read.why})`}` +
          ` (the daemon's own asid ${String(own.asid)})`,
      );
      this.#deps.changed(next);
    }
    return this.#current;
  }

  /** Read now and every LOGIN_READ_INTERVAL_MS until stop. */
  start(): void {
    if (this.own === undefined || this.#timer !== undefined) return;
    void this.refresh();
    this.#timer = setInterval(() => void this.refresh(), LOGIN_READ_INTERVAL_MS);
  }

  stop(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
  }
}
