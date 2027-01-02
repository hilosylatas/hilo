import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  accept,
  recordReset,
  type Watch,
} from "../src/front/certificate-records.ts";
import { Grants } from "../src/front/grants.ts";
import { SignInFiles } from "../src/front/sign-in-files.ts";
import { loadConfig } from "../src/mac/config.ts";
import { resume } from "../src/mac/resume.ts";
import { HOST } from "./helpers.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const [OURS, THEIRS] = ["a".repeat(64), "b".repeat(64)] as const;

/** In place of lata's command. The same file says that access is paused. */
const PAUSE = `
  import { writeFileSync } from "node:fs";
  if (process.argv.slice(2).join(" ") !== "pause") process.exit(2);
  writeFileSync(process.env.LATA_CHAT_DB, "paused");
  console.log("Paused. To turn it on, do something.\\nFile: /a file\\nTexts cancelled: 1\\nOutbox: /an outbox");
`;
/** Writes down how it was run, in place of lata's own file. */
const PROGRAM = `
  import { existsSync, writeFileSync } from "node:fs";
  const { LATA_CHAT_DB, HILO_DIR } = process.env;
  const args = process.argv.slice(2).join(" ");
  if (HILO_DIR || args !== "--certificates-checked ${HOST}") process.exit(2);
  const wasPaused = existsSync(LATA_CHAT_DB);
  writeFileSync(LATA_CHAT_DB, wasPaused ? "on after a pause" : "on");
  console.log(LATA_CHAT_DB);
`;

function setUp(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "hilo-test-"));
  const dir = join(root, "hilo");
  const lata = join(root, "lata");
  const lataFile = join(root, "access");
  mkdirSync(join(lata, "src"), { recursive: true });
  writeFileSync(join(lata, "src", "remote.ts"), "");
  const programPath = join(lata, "src", "resume-remote.ts");
  writeFileSync(programPath, PROGRAM);
  const pausePath = join(lata, "src", "remote-cli.ts");
  writeFileSync(pausePath, PAUSE);
  process.env.LATA_CHAT_DB = lataFile;
  t.after(() => {
    delete process.env.LATA_CHAT_DB;
    rmSync(root, { recursive: true });
  });
  const env = {
    HILO_HOST: HOST,
    HILO_RELAY: "relay.example.test",
    HILO_DIR: dir,
    HILO_LATA: lata,
  };
  // HILO_ACME isn't set, which means staging.
  const config = loadConfig(env);
  const files = new SignInFiles(dir, HOST);
  const code = files.createEnrollCode();
  assert.ok(files.isEnrollCode(code));
  files.enroll({ id: "A".repeat(43), publicKey: "A".repeat(100) });
  const grants = new Grants(files);
  const { productionPaths, stagingPaths } = config;
  const now = Date.now();
  const save = (path: string, value: object | string) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(
      path,
      typeof value === "string" ? value : JSON.stringify(value),
    );
  };
  const keys = (values: object = {}) =>
    save(productionPaths.keys, {
      since: now - 30 * DAY_MS,
      first_checked: now - 30 * DAY_MS,
      keys: [{ hash: OURS, requested: now }],
      ...values,
    });
  const watch = (values: Partial<Watch> = {}) =>
    save(productionPaths.watch, {
      checked: now - HOUR_MS,
      failure: null,
      gaps: [],
      lost: null,
      certificates: [],
      ...values,
    });
  const found = (notAfter = now + 60 * DAY_MS) => ({
    hash: THEIRS,
    notBefore: now - 5 * DAY_MS,
    notAfter,
    names: [HOST],
    issuer: "Some CA",
  });
  const run = async (answer = true, options = {}) => {
    const printed: string[] = [];
    let questions = 0;
    rmSync(lataFile, { force: true });
    const worked = await resume({
      ...config,
      files,
      print: (text) => printed.push(text),
      confirm: async () => {
        questions += 1;
        return answer;
      },
      ...options,
    });
    const state = existsSync(lataFile) ? readFileSync(lataFile, "utf8") : "";
    return {
      worked,
      text: printed.join("\n"),
      questions,
      isOn: state.startsWith("on"),
      wasPaused: state.endsWith("pause") || state === "paused",
      get hasPasskey() {
        return files.passkeys().length > 0;
      },
    };
  };
  return {
    dir,
    env,
    files,
    grants,
    lata,
    lataFile,
    programPath,
    pausePath,
    productionPaths,
    stagingPaths,
    now,
    save,
    keys,
    watch,
    found,
    run,
  };
}

const nothing = {
  worked: false,
  questions: 0,
  isOn: false,
  wasPaused: false,
  hasPasskey: true,
};
const kept = { ...nothing, worked: true, isOn: true };
const wasReset = {
  worked: true,
  questions: 1,
  isOn: true,
  wasPaused: true,
  hasPasskey: false,
};

test("keeps access if nothing unexpected was found", async (t) => {
  const { keys, watch, run, lataFile } = setUp(t);
  keys();
  watch();
  const { text, ...result } = await run();
  assert.deepEqual(result, kept);
  assert.ok(text.includes(`lata's file ${lataFile}\n`));
  assert.match(text, /keep their access/);
  assert.match(text, new RegExp(`Hostname: ${HOST}`));
});

test("with the wrong settings, changes nothing", async (t) => {
  const { run, dir } = setUp(t);
  const { text, ...result } = await run();
  assert.deepEqual(result, nothing);
  assert.match(text, /Check HILO_HOST and HILO_DIR/);
  assert.ok(text.includes(dir));
});

test("with only staging certificates, changes nothing", async (t) => {
  const { run, save, stagingPaths } = setUp(t);
  save(stagingPaths.certificate, {});
  const { text, ...result } = await run();
  assert.deepEqual(result, nothing);
  assert.match(text, /HILO_ACME=production.*If remote access was on/s);
});

test("without a recent check, changes nothing and doesn't ask", async (t) => {
  const { run, keys, watch, now } = setUp(t);
  for (const write of [
    () => keys({ first_checked: undefined }),
    () => watch({ checked: null }),
    () => watch({ checked: now - 13 * HOUR_MS }),
    // The clock was wrong then.
    () => watch({ checked: now + DAY_MS }),
  ]) {
    write();
    const { text, ...result } = await run();
    assert.deepEqual(result, nothing);
    assert.match(text, /hasn't checked.*Nothing changed/s);
  }
});

test("if the check fails, offers a reset instead of waiting", async (t) => {
  const { run, keys, watch, now } = setUp(t);
  keys();
  const failure = { at: now, reason: "", isKeyRefused: false, retryAt: now };
  watch({ checked: now - 13 * HOUR_MS, failure });
  const declined = await run(false);
  assert.match(declined.text, /can't check.*wait until a check works/s);
  assert.deepEqual(
    [declined.isOn, declined.hasPasskey, declined.questions],
    [false, true, 1],
  );
  const { text: _, ...result } = await run();
  assert.deepEqual(result, wasReset);
  // hilo would have tried again by now if it was running.
  const old = { ...failure, at: now - DAY_MS, retryAt: now - HOUR_MS };
  for (const each of [old, { ...failure, at: now + DAY_MS }]) {
    watch({ checked: now - 2 * DAY_MS, failure: each });
    const { text, questions } = await run();
    assert.equal(questions, 0);
    assert.match(text, /Start it.*Nothing changed/s);
  }
  // A recent success is enough, even if the latest check failed.
  watch({ failure });
  assert.equal((await run()).questions, 0);
});

test("an unexpected certificate forces a reset, unless it is dealt with", async (t) => {
  const { run, keys, watch, found, productionPaths, files, grants, now } =
    setUp(t);
  const { accepted, watch: watchPath } = productionPaths;
  keys();
  for (const certificate of [found(), found(now - DAY_MS)]) {
    watch({ certificates: [certificate] });
    accept(accepted, [certificate]);
    assert.equal((await run()).questions, 0);
    rmSync(accepted);
    const { text, ...declined } = await run(false);
    assert.deepEqual(declined, { ...nothing, questions: 1 });
    assert.match(text, /didn't request.*DNS is secure.*ends the access/s);
  }
  // Only an expired one can be covered by an earlier reset.
  recordReset(accepted, watchPath);
  assert.equal((await run()).questions, 0);
  rmSync(accepted);

  const { tokens } = grants.create("claude", {
    created: now,
    period: files.periods().grants,
  });
  const { access, refresh } = tokens;
  assert.ok(grants.check(access));
  files.addAgent("Other agent", "https://agent.example/callback");
  const { text, ...result } = await run();
  assert.deepEqual(result, wasReset);
  assert.ok(!grants.check(access));
  assert.equal(grants.refresh("claude", refresh), null);
  assert.match(text, /--new-secret.*Other agent: agent-/s);
  assert.match(text, /sets LATA_CHAT_DB.*paused.\nFile: .a file\nOutbox: /s);
  // That covers it, so this doesn't ask again.
  assert.equal((await run()).questions, 0);
});

test("old results don't hide a certificate that is known", async (t) => {
  const { run, keys, watch, found, now } = setUp(t);
  keys();
  watch({ checked: now - 13 * HOUR_MS, certificates: [found()] });
  assert.match((await run(false)).text, /found a certificate/);
});

test("damaged or lost records force a reset", async (t) => {
  const { run, keys, watch, save, productionPaths, now } = setUp(t);
  for (const lose of [
    () => save(productionPaths.keys, "damaged"),
    () => rmSync(productionPaths.keys),
    () => save(productionPaths.watch, "damaged"),
    () => rmSync(productionPaths.watch),
    () => watch({ lost: now }),
  ]) {
    keys();
    watch();
    lose();
    const { text, ...declined } = await run(false);
    assert.deepEqual(declined, { ...nothing, questions: 1 });
    assert.match(text, /damaged or were lost/);
  }
  // The last one is covered by a reset.
  assert.equal((await run()).hasPasskey, false);
  assert.equal((await run()).questions, 0);
});

test("resets even if there seems to be nothing to end", async (t) => {
  const { run, keys, watch, found, files } = setUp(t);
  keys();
  watch({ certificates: [found()] });
  files.forgetPasskeys();
  const code = files.createEnrollCode();
  assert.ok((await run()).worked);
  assert.ok(!files.isEnrollCode(code));
  // Used while it asked.
  const { hasPasskey } = await run(true, {
    confirm: async () => {
      files.createEnrollCode();
      files.enroll({ id: "A".repeat(43), publicKey: "A".repeat(100) });
      return true;
    },
  });
  assert.ok(!hasPasskey);
});

test("after a reset for lost records, doesn't ask for another", async (t) => {
  const { run, keys, watch, save, productionPaths, files } = setUp(t);
  for (const lose of [
    () => save(productionPaths.keys, "damaged"),
    () => rmSync(productionPaths.keys),
    () => save(productionPaths.watch, "damaged"),
    () => rmSync(productionPaths.watch),
    () => {
      save(productionPaths.keys, "damaged");
      save(productionPaths.watch, "damaged");
      save(productionPaths.certificate, "damaged");
    },
  ]) {
    keys();
    watch();
    lose();
    assert.equal((await run()).questions, 1);
    files.createEnrollCode();
    files.enroll({ id: "A".repeat(43), publicKey: "A".repeat(100) });
    // Without results, it has to wait for a check first.
    const { questions, hasPasskey } = await run();
    assert.deepEqual([questions, hasPasskey], [0, true]);
    // hilo's next check.
    const { lost } = JSON.parse(readFileSync(productionPaths.watch, "utf8"));
    watch({ lost });
    const { text: _, ...result } = await run();
    assert.deepEqual(result, kept);
  }
});

test("mentions times without a check, and goes on", async (t) => {
  const { run, keys, watch, now } = setUp(t);
  keys();
  const gap = { from: now - 3 * DAY_MS, to: now - 2 * DAY_MS };
  watch({ gaps: [{ from: null, to: now - 9 * DAY_MS }, gap] });
  const { text, ...result } = await run();
  assert.deepEqual(result, kept);
  assert.match(text, /didn't check.*and 1 times before.*access -- reset/s);
});

test("resets nothing if lata can't pause", async (t) => {
  const { run, keys, watch, found, pausePath } = setUp(t);
  keys();
  watch({ certificates: [found()] });
  writeFileSync(pausePath, `console.error("disk full"); process.exit(1);`);
  const { text, ...result } = await run();
  assert.deepEqual(result, { ...nothing, questions: 1 });
  assert.match(text, /could not pause.*wasn't reset. disk full/);
});

test("says which secrets to replace even if something else fails", async (t) => {
  const { run, keys, watch, found, now, programPath, save, dir } = setUp(t);
  keys();
  // Expired, so the reset covers it.
  watch({ certificates: [found(now - DAY_MS)] });
  save(join(dir, "sign-in", HOST, "agents.json"), "damaged");
  writeFileSync(programPath, "process.exit(1);");
  const { text, ...result } = await run();
  assert.deepEqual(result, { ...wasReset, worked: false, isOn: false });
  assert.match(text, /--new-secret.*list of other agents.*could not turn/s);
});

test("a failed reset leaves remote access off", async (t) => {
  const { run, keys, watch, found, files, dir } = setUp(t);
  keys();
  watch({ certificates: [found()] });
  writeFileSync(join(dir, "sign-in", HOST, "periods.json"), "damaged");
  const { worked, isOn, text } = await run(true, { files });
  assert.deepEqual([worked, isOn], [false, false]);
  assert.match(text, /Could not reset access, so remote access stays paused/);
});

test("says so if lata can't turn it on", async (t) => {
  const { run, keys, watch, programPath } = setUp(t);
  keys();
  watch();
  writeFileSync(programPath, `console.error("disk full"); process.exit(1);`);
  const { worked, text } = await run();
  assert.ok(!worked);
  assert.match(text, /could not turn remote access on. disk full/);
  assert.doesNotMatch(text, /access is on/);
});

test("with an older lata, resets nothing", async (t) => {
  const { run, keys, watch, found, programPath, lata } = setUp(t);
  keys();
  watch({ certificates: [found()] });
  rmSync(programPath);
  const { text, ...result } = await run();
  assert.deepEqual(result, nothing);
  assert.match(text, /Update lata/);
  rmSync(join(lata, "src", "remote.ts"));
  await assert.rejects(run(), /HILO_LATA must be a clone of lata/);
});

test("the command checks production whatever HILO_ACME says, and asks only in a terminal", (t) => {
  const { env, keys, watch, found, files, save, stagingPaths } = setUp(t);
  keys();
  watch({ certificates: [found()] });
  save(stagingPaths.keys, {});
  const access = join(import.meta.dirname, "..", "src", "mac", "access.ts");
  for (const extra of [{}, { HILO_ACME: "staging" }]) {
    const { status, stdout } = spawnSync(process.execPath, [access, "resume"], {
      encoding: "utf8",
      env: { ...env, ...extra },
      input: "yes\n",
    });
    assert.equal(status, 1);
    assert.match(
      stdout,
      /found a certificate.*in a terminal.*Nothing changed/s,
    );
  }
  assert.equal(files.passkeys().length, 1);
  assert.match(readFileSync(stagingPaths.keys, "utf8"), /^{}$/);
});
