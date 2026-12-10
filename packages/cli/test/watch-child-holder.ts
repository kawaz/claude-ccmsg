// Stands in for Claude Code in watch-child.test.ts: holds a watch child
// (`ccmsg sidecar watch`) open as `$.process.open` does, writes it one
// request, and passes on what it writes. The test SIGKILLs this process, so
// the watch child's standard input ends with nobody closing it.
//
// Usage: bun watch-child-holder.ts <cli> <request line>
import * as process from "node:process";

const [cli, request] = process.argv.slice(2);
if (cli === undefined || request === undefined) {
  process.stderr.write("usage: watch-child-holder.ts <cli> <request line>\n");
  process.exit(2);
}
const child = Bun.spawn([process.execPath, cli, "sidecar", "watch"], {
  stdin: "pipe",
  stdout: "pipe",
  stderr: "inherit",
});
void child.stdin.write(`${request}\n`);
await child.stdin.flush();
for await (const chunk of child.stdout) process.stdout.write(chunk);
