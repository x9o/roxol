import { spawn } from "node:child_process";
import { once } from "node:events";

// The supervisor must survive Windows closing the console. The pipe closes when
// this process exits, so the supervisor can stop even a Store-activated tunnel.
const supervisor = spawn(process.execPath, ["launch-windows.mjs", "--watch-launcher"], {
  cwd: import.meta.dirname,
  detached: true,
  windowsHide: true,
  stdio: ["pipe", "pipe", "pipe"],
});

const stop = () => supervisor.stdin.end();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
process.once("SIGBREAK", stop);
supervisor.stdin.on("error", stop);
supervisor.stdout.pipe(process.stdout, { end: false });
supervisor.stderr.pipe(process.stderr, { end: false });

try {
  const [code] = await once(supervisor, "close");
  process.exitCode = code ?? 1;
} catch (error) {
  console.error(`Could not start the Roxol supervisor: ${error.message}`);
  process.exitCode = 1;
}
