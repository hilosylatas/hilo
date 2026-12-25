import { spawn } from "node:child_process";
import { join } from "node:path";
import { loadConfigOrExit, orExit, realDataFolder } from "./config.ts";
import { sandboxed } from "./sandbox.ts";

// Starts main.ts in its sandbox, and stops when it does.

const config = loadConfigOrExit();
const dir = orExit(() => realDataFolder(config.dir));
const [command, args] = sandboxed({ dir, relayPort: config.relay.port }, [
  join(import.meta.dirname, "main.ts"),
]);

// Only what hilo reads. Others, such as NODE_OPTIONS, could change how it runs.
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => name === "HOME" || name.startsWith("HILO_"),
  ),
);
// The child starts in another folder, and must use the path it is allowed.
env.HILO_DIR = dir;
// Piped, because Node stops at once if its sandbox can't look at its output,
// such as a log file. It also keeps the sandbox away from the terminal.
const child = spawn(command, args, {
  cwd: "/",
  env,
  stdio: ["pipe", "pipe", "pipe"],
});
// Never written to. It closes if this program dies, which stops the child.
child.stdin.on("error", () => {});
for (const [from, to] of [
  [child.stdout, process.stdout],
  [child.stderr, process.stderr],
] as const) {
  // Control characters could change what the terminal shows.
  from.setEncoding("utf8").on("data", (text: string) => {
    to.write(text.replace(/[^\P{Cc}\n]/gu, ""));
  });
}

// Ctrl-C reaches the child by itself, but other signals need passing on.
process.on("SIGINT", () => {});
process.on("SIGTERM", () => child.kill("SIGTERM"));
child.once("error", (error) => {
  console.error(`hilo: could not start the sandbox: ${error.message}`);
  process.exitCode = 1;
});
child.once("exit", (code) => {
  process.exitCode = code ?? 1;
});
