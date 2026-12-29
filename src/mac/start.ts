import { spawn } from "node:child_process";
import { join } from "node:path";
import type { Duplex, Readable } from "node:stream";
import {
  lataProgram,
  loadConfigOrExit,
  orExit,
  realDataFolder,
} from "./config.ts";
import { userLanguages } from "./language.ts";
import { sandboxed } from "./sandbox.ts";

// Starts lata, and main.ts in its sandbox, and joins them with a pipe. Nothing
// listens, so no other program can connect to lata. When one stops, so does
// everything else.

/**
 * Otherwise any program run by this user could send Node a signal that opens a
 * debugger, and read messages through it.
 */
const NO_DEBUGGER = "--disable-sigusr1";

const config = loadConfigOrExit();
const dir = orExit(() => realDataFolder(config.dir));
const program = orExit(() => lataProgram(config.lata));
const [command, args] = sandboxed({ dir, relayPort: config.relay.port }, [
  NO_DEBUGGER,
  join(import.meta.dirname, "main.ts"),
]);

/** Only what each one reads. Others, such as NODE_OPTIONS, could change how it runs. */
const settings = (prefix: string) =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => name === "HOME" || name.startsWith(prefix),
    ),
  );

const lata = spawn(process.execPath, [NO_DEBUGGER, program], {
  cwd: "/",
  env: settings("LATA_"),
  stdio: ["pipe", "pipe", "pipe"],
});
const front = spawn(command, args, {
  cwd: "/",
  // It starts in another folder, and must use the path it is allowed.
  env: {
    ...settings("HILO_"),
    HILO_DIR: dir,
    // The sandbox keeps it from reading the Mac's settings.
    HILO_LANGUAGES: userLanguages().join(),
  },
  // Piped, because Node stops at once if its sandbox can't look at its output,
  // such as a log file. It also keeps the sandbox away from the terminal. The
  // fourth leads to lata.
  stdio: ["pipe", "pipe", "pipe", "pipe"],
});

const link = front.stdio[3] as Duplex;
// Each of these closes if this program dies, which stops the child.
for (const stream of [lata.stdin, lata.stdout, front.stdin, link]) {
  stream?.on("error", () => {});
}
lata.stdout.pipe(link).pipe(lata.stdin);

for (const [from, to] of [
  [front.stdout, process.stdout],
  [front.stderr, process.stderr],
  [lata.stderr, process.stderr],
] as [Readable, NodeJS.WriteStream][]) {
  // Control characters could change what the terminal shows.
  from.setEncoding("utf8").on("data", (text: string) => {
    to.write(text.replace(/[^\P{Cc}\n]/gu, ""));
  });
}

let stopping = false;
function stop(code: number): void {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  lata.kill();
  front.kill();
}

// Ctrl-C reaches the children by itself, but other signals need passing on.
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
for (const [name, child] of [
  ["lata", lata],
  ["the sandbox", front],
] as const) {
  child.once("error", (error) => {
    console.error(`hilo: could not start ${name}: ${error.message}`);
    stop(1);
  });
  child.once("exit", (code) => stop(code || 1));
}
