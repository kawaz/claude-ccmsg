// The process at the other end of a Unix socket connection (DR-0046 §3), as
// the kernel tells it, which the process at that end does not write. Read
// with getsockopt(2) through bun:ffi, as no Bun or node:net API gives it.
//
// - macOS: `LOCAL_PEERPID` at level `SOL_LOCAL` (<sys/un.h>), the pid as an
//   int: the process that last sent or received on that end, not a record
//   of the one that connected. It stays after that process ends, when the
//   pid may become another process's
// - Linux: `SO_PEERCRED` at level `SOL_SOCKET` (<asm-generic/socket.h>), a
//   `struct ucred { pid_t pid; uid_t uid; gid_t gid; }`: the process that
//   connected, as of connect(2) (unix(7))
//
// Either way the pid tells a process, not a session: the session is the one
// its `sessions/<pid>.json` names, taken only when the process started
// before the record was written (process-session.ts).
//
// Verified with a Bun.listen server and a child connecting to it, Bun 1.4.2,
// on macOS 26 (arm64) and in the oven/bun:1.4.2 image (Linux, glibc).
//
// The macOS audit session of that process (DR-0074 §7), the login it belongs
// to, is read the same way: `LOCAL_PEERTOKEN` at level `SOL_LOCAL`
// (<sys/un.h>) gives its `audit_token_t` (`unsigned int val[8]`), whose
// `val[6]` is the `asid` (`val[5]` the pid). Linux has no audit session.
import { dlopen, FFIType, ptr } from "bun:ffi";
import * as v from "valibot";
import { parseWith } from "@ccmsg/protocol";

const SOL_LOCAL = 0;
const LOCAL_PEERPID = 0x002;
const LOCAL_PEERTOKEN = 0x006;
/** `audit_token_t`'s words, and the one that holds the asid. */
const AUDIT_TOKEN_WORDS = 8;
const AUDIT_TOKEN_ASID = 6;
const SOL_SOCKET = 1;
const SO_PEERCRED = 17;

/** How the peer pid is read on this platform, or undefined on one this
 * module does not know the call for. */
const reading = ((): { lib: string; level: number; name: number; ints: number } | undefined => {
  if (process.platform === "darwin") {
    return { lib: "libSystem.B.dylib", level: SOL_LOCAL, name: LOCAL_PEERPID, ints: 1 };
  }
  if (process.platform === "linux") {
    return { lib: "libc.so.6", level: SOL_SOCKET, name: SO_PEERCRED, ints: 3 };
  }
  return undefined;
})();

const libc =
  reading === undefined
    ? undefined
    : dlopen(reading.lib, {
        getsockopt: {
          args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
          returns: FFIType.i32,
        },
      });

/** The pid of the process at the other end of the connected Unix socket
 * `fd`, or undefined when it cannot be read (not a Unix socket, a platform
 * this module does not know). */
export function peerPid(fd: number): number | undefined {
  if (reading === undefined || libc === undefined) return undefined;
  const value = new Int32Array(reading.ints);
  const length = new Uint32Array([value.byteLength]);
  const rc = libc.symbols.getsockopt(fd, reading.level, reading.name, ptr(value), ptr(length));
  const pid = value[0];
  return rc === 0 && pid !== undefined && pid > 0 ? pid : undefined;
}

/** The audit session id (`asid`) of the process at the other end of the
 * connected Unix socket `fd`, or undefined when it cannot be read (not a Unix
 * socket, an OS other than macOS). */
export function peerAsid(fd: number): number | undefined {
  if (process.platform !== "darwin" || libc === undefined) return undefined;
  const token = new Uint32Array(AUDIT_TOKEN_WORDS);
  const length = new Uint32Array([token.byteLength]);
  const rc = libc.symbols.getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, ptr(token), ptr(length));
  if (rc !== 0 || length[0] !== token.byteLength) return undefined;
  return token[AUDIT_TOKEN_ASID];
}

/** A Bun socket's file descriptor, which Bun has and its types do not. */
const SocketFdSchema = v.object({ fd: v.pipe(v.number(), v.integer(), v.minValue(0)) });

/** The pid of the process at the other end of a Bun Unix socket, or
 * undefined when it cannot be read. */
export function socketPeerPid(socket: object): number | undefined {
  const fd = parseWith(SocketFdSchema, socket);
  return fd.ok ? peerPid(fd.value.fd) : undefined;
}

/** The audit session id of the process at the other end of a Bun Unix
 * socket, or undefined when it cannot be read. */
export function socketPeerAsid(socket: object): number | undefined {
  const fd = parseWith(SocketFdSchema, socket);
  return fd.ok ? peerAsid(fd.value.fd) : undefined;
}
