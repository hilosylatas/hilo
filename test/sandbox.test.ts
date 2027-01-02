import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { writePrivate } from "../src/front/files.ts";
import { SignInFiles } from "../src/front/sign-in-files.ts";
import { sandboxed } from "../src/mac/sandbox.ts";
import { until } from "./helpers.ts";

const root = dirname(import.meta.dirname);
const start = join(root, "src", "mac", "start.ts");
const options = {
  skip: process.platform === "darwin" ? false : "needs macOS",
};

/** A clone of lata, as far as start.ts can tell. */
function lataFolder(t: TestContext, extra = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "hilo-lata-"));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, "src"));
  writeFileSync(
    join(dir, "src", "remote.ts"),
    `import { serveFakeLata } from ${JSON.stringify(join(import.meta.dirname, "fake-lata.ts"))};
    console.error("fake lata", process.pid);
    ${extra}
    serveFakeLata(process.stdin, process.stdout);`,
  );
  return dir;
}

/** Runs a script in the real sandbox and returns its last line as JSON. */
async function run(t: TestContext, script: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hilo-sandbox-")));
  t.after(() => rmSync(dir, { recursive: true }));
  const [command, args] = sandboxed({ dir, relayPort: 8443 }, [
    "--input-type=module",
    "-e",
    `const [home, root, dir] = ${JSON.stringify([homedir(), root, dir])};
    import fs from "node:fs";
    import net from "node:net";
    import { spawnSync } from "node:child_process";
    const attempt = async (action) => {
      try { await action(); return "allowed"; } catch (error) { return error.code ?? error.message; }
    };
    const connect = (port) => attempt(() => new Promise((resolve, reject) => {
      const socket = net.connect({ port, host: "127.0.0.1" });
      socket.once("connect", () => { socket.destroy(); resolve(); });
      socket.once("error", reject);
    }));
    const result = {};
    ${script}
    console.log(JSON.stringify(result));`,
  ]);
  const env = { HOME: homedir() };
  const { stdout } = await promisify(execFile)(command, args, {
    cwd: "/",
    env,
  });
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
}

test("the sandbox allows what hilo needs", options, async (t) => {
  const result = await run(
    t,
    `result.write = await attempt(() => {
      fs.mkdirSync(dir + "/a");
      fs.writeFileSync(dir + "/a/b.tmp", "x");
      fs.renameSync(dir + "/a/b.tmp", dir + "/a/b");
      fs.readFileSync(dir + "/a/b");
      fs.rmSync(dir + "/a/b");
    });
    result.load = await attempt(async () => {
      for (const file of ["front/app", "front/lata", "front/acme", "front/certificate-watch", "front/certificate-log", "front/front", "connector/connector", "mac/config"])
        await import(root + "/src/" + file + ".ts");
    });
    // Nothing listens there, but being refused means the sandbox let it try.
    result.relay = await connect(8443);`,
  );
  assert.deepEqual(
    { write: result.write, load: result.load },
    { write: "allowed", load: "allowed" },
  );
  assert.ok(["allowed", "ECONNREFUSED"].includes(result.relay), result.relay);
});

test("the sandbox refuses everything else", options, async (t) => {
  const result = await run(
    t,
    `result.home = await attempt(() => fs.readdirSync(home));
    result.messages = await attempt(() => fs.readdirSync(home + "/Library/Messages"));
    result.keys = await attempt(() => fs.readdirSync(home + "/.ssh"));
    result.repository = await attempt(() => fs.readdirSync(root));
    result.code = await attempt(() => fs.writeFileSync(root + "/src/new.ts", ""));
    result.temporary = await attempt(() => fs.writeFileSync("/tmp/hilo-sandbox-test", ""));
    result.link = await attempt(() => fs.symlinkSync(home, dir + "/link"));
    result.hardLink = await attempt(() => fs.linkSync(root + "/README.md", dir + "/hard"));
    result.moveFolder = await attempt(() => fs.renameSync(dir, dir + "-moved"));
    result.removeFolder = await attempt(() => fs.rmdirSync(dir));
    result.program = await attempt(() => { const { error } = spawnSync("/bin/echo"); if (error) throw error; });
    result.itself = await attempt(() => { const { error } = spawnSync(process.execPath, ["-v"]); if (error) throw error; });
    result.otherPort = await connect(80);
    result.listen = await attempt(() => new Promise((resolve, reject) => {
      const server = net.createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.close(); resolve(); });
    }));`,
  );
  for (const [name, outcome] of Object.entries(result)) {
    assert.equal(outcome, "EPERM", name);
  }
});

test("npm run mac works with its output in a file", options, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hilo-start-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const env = {
    HOME: homedir(),
    HILO_HOST: "mac.example.test",
    HILO_RELAY: "relay.example.test",
    HILO_DIR: dir,
    HILO_LATA: lataFolder(t),
  };
  const log = openSync(join(dir, "log"), "w");
  const child = spawn(process.execPath, [start], {
    env,
    stdio: ["ignore", log, log],
  });
  const [code] = await once(child, "exit");
  assert.equal(code, 1);
  // It got as far as looking for its key, so the sandbox let it start.
  assert.match(readFileSync(join(dir, "log"), "utf8"), /no relay key/);
});

/** Starts everything with a fake lata, and waits until it is connected. */
async function startAll(t: TestContext, extra = "") {
  const dir = mkdtempSync(join(tmpdir(), "hilo-all-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const env = {
    HOME: homedir(),
    HILO_HOST: "mac.example.test",
    // Nothing listens there, so it keeps trying to connect.
    HILO_RELAY: "localhost:1",
    HILO_DIR: join(dir, "data"),
    HILO_LATA: lataFolder(t, extra),
    LATA_TEST: "for lata only",
    // start.ts must replace this with the hostname that hilo serves.
    LATA_REMOTE_HOST: "other.example.test",
    NODE_OPTIONS: "--no-warnings",
  };
  writePrivate(join(env.HILO_DIR, "relay-key"), "key");
  new SignInFiles(env.HILO_DIR, env.HILO_HOST).createClientSecret();
  const parent = spawn(process.execPath, ["--disable-sigusr1", start], { env });
  t.after(() => parent.kill("SIGKILL"));
  const exited = once(parent, "exit");
  let log = "";
  parent.stderr.on("data", (chunk) => {
    log += chunk;
  });
  await until(() => log.includes("connected to lata"));
  const { stdout } = await promisify(execFile)("pgrep", [
    "-P",
    String(parent.pid),
  ]);
  const children = stdout.trim().split("\n").map(Number);
  const lata = Number(/fake lata (\d+)/.exec(log)?.[1]);
  const front = children.find((pid) => pid !== lata) ?? 0;
  assert.equal(children.length, 2);
  assert.ok(isRunning(lata) && isRunning(front));
  return { parent, exited, lata, front, log: () => log };
}

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

test("each part gets only its own settings", options, async (t) => {
  const { log } = await startAll(
    t,
    `console.error('settings', Object.keys(process.env).sort().join());
     console.error('host', process.env.LATA_REMOTE_HOST);`,
  );
  assert.match(log(), /settings HOME,LATA_REMOTE_HOST,LATA_TEST(,__CF\w+)?\n/);
  assert.match(log(), /host mac\.example\.test\n/);
});

test("when any part stops, so do the others", options, async (t) => {
  for (const part of ["lata", "front", "parent"] as const) {
    const all = await startAll(t);
    const pids = { ...all, parent: all.parent.pid ?? 0 };
    process.kill(pids[part], "SIGKILL");
    await all.exited;
    await until(() => !isRunning(all.lata) && !isRunning(all.front));
    if (part !== "parent") assert.equal(all.parent.exitCode, 1);
  }
  const all = await startAll(t);
  all.parent.kill("SIGTERM");
  assert.deepEqual(await all.exited, [0, null]);
  await until(() => !isRunning(all.lata) && !isRunning(all.front));
});

test("a signal can't open a debugger in any part", options, async (t) => {
  for (const part of ["lata", "front", "parent"] as const) {
    const all = await startAll(t);
    const pids = { ...all, parent: all.parent.pid ?? 0 };
    process.kill(pids[part], "SIGUSR1");
    await sleep(300);
    assert.doesNotMatch(all.log(), /debugger/i);
    all.parent.kill("SIGKILL");
    await until(() => !isRunning(all.lata) && !isRunning(all.front));
  }
});

test("needs a clone of lata that can serve hilo", options, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hilo-no-lata-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const env = {
    HOME: homedir(),
    HILO_HOST: "mac.example.test",
    HILO_RELAY: "relay.example.test",
    HILO_DIR: join(dir, "data"),
  };
  for (const [HILO_LATA, message] of [
    ["", /Set HILO_LATA/],
    [dir, /src\/remote\.ts/],
  ] as const) {
    await assert.rejects(
      promisify(execFile)(process.execPath, [start], {
        env: { ...env, HILO_LATA },
      }),
      message,
    );
  }
});

test("starts with a relative folder or a linked parent", options, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hilo-paths-"));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, "real"));
  symlinkSync(join(dir, "real"), join(dir, "link"));
  writePrivate(join(dir, "real", "data", "relay-key"), "key");
  for (const HILO_DIR of ["./real/data", join(dir, "link", "data")]) {
    const env = {
      HOME: homedir(),
      HILO_HOST: "mac.example.test",
      HILO_RELAY: "relay.example.test",
      HILO_DIR,
      HILO_LATA: lataFolder(t),
    };
    // It found the key, so it read the right folder.
    await assert.rejects(
      promisify(execFile)(process.execPath, [start], { cwd: dir, env }),
      /no client secret/,
    );
  }
});

test("main.ts refuses to run outside the sandbox", options, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hilo-unsandboxed-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const env = {
    HOME: homedir(),
    HILO_HOST: "mac.example.test",
    HILO_RELAY: "relay.example.test",
    HILO_DIR: dir,
  };
  const main = join(root, "src", "mac", "main.ts");
  for (const HOME of [homedir(), "/nonexistent"]) {
    await assert.rejects(
      promisify(execFile)(process.execPath, [main], { env: { ...env, HOME } }),
      /not in its sandbox/,
    );
  }
});
