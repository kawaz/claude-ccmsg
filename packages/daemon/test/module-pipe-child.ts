// The pipe of a module run a test stands in (module-run.ts): connects to the
// daemon's socket (the first argument) and passes standard input to it and
// what it writes to standard output, as `ccmsg sidecar pipe` does. Unlike
// that pipe, the end of standard input half-closes the connection and the
// process exits once the daemon has closed its side, which the daemon does
// after it let go of the run: a test that closed the pipe reads the daemon
// with the run gone.
//
// It says its pid on standard error as it starts. SIGUSR1 closes the
// connection the same way while standard input stays open (the run goes, its
// process lives on): it says `closed` on standard error once the daemon has
// closed its side, and exits with LEFT_STATUS.
import * as net from "node:net";

/** The exit status of a pipe closed by SIGUSR1. */
const LEFT_STATUS = 3;

const socketPath = process.argv[2];
if (socketPath === undefined) {
  process.stderr.write("usage: module-pipe-child.ts <daemon socket>\n");
  process.exit(2);
}
process.stderr.write(`${String(process.pid)}\n`);
let left = false;
const socket = net.createConnection({ path: socketPath });
socket.on("connect", () => {
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
socket.on("error", (error) => {
  process.stderr.write(`module-pipe-child: ${error.message}\n`);
  process.exit(1);
});
socket.on("close", () => {
  if (!left) process.exit(0);
  process.stderr.write("closed\n", () => process.exit(LEFT_STATUS));
});
process.on("SIGUSR1", () => {
  left = true;
  process.stdin.unpipe(socket);
  socket.end();
});
