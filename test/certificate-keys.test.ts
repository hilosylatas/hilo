import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { requestCertificate } from "../src/front/acme.ts";
import {
  CertificateKeys,
  publicKeyHash,
  readKeyFile,
} from "../src/front/certificate-keys.ts";
import { HOST, selfSigned } from "./helpers.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2027-01-01T00:00:00Z");
const [A, B] = ["a".repeat(64), "b".repeat(64)] as const;

function setUp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hilo-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const clock = { now: NOW };
  const logs: string[] = [];
  const log = (message: string) => logs.push(message);
  const path = join(dir, "staging", "host.keys.json");
  const certificatePath = join(dir, "host.json");
  const watchPath = join(dir, "staging", "host.watch.json");
  const now = () => clock.now;
  return {
    dir,
    path,
    watchPath,
    certificatePath,
    clock,
    logs,
    keys: new CertificateKeys({ path, certificatePath, watchPath, log, now }),
    saved: () => JSON.parse(readFileSync(path, "utf8")),
  };
}

test("names a key as openssl does, from either half", () => {
  const { key, cert } = selfSigned();
  const pem = execFileSync("openssl", ["x509", "-pubkey", "-noout"], {
    input: cert,
  });
  const der = execFileSync("openssl", ["pkey", "-pubin", "-outform", "DER"], {
    input: pem,
  });
  const line = execFileSync("openssl", ["dgst", "-sha256", "-r"], {
    input: der,
    encoding: "utf8",
  });
  const expected = line.split(" ")[0];
  assert.equal(publicKeyHash(cert), expected);
  assert.equal(publicKeyHash(key), expected);
});

test("starts with the key of the certificate in use", (t) => {
  const { keys, certificatePath, saved, path } = setUp(t);
  const certificate = selfSigned();
  writeFileSync(certificatePath, JSON.stringify(certificate));
  keys.read();
  const file = saved();
  assert.equal(file.since, NOW);
  assert.deepEqual(
    file.keys.map(({ hash }: { hash: string }) => hash),
    [publicKeyHash(certificate.cert)],
  );
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(!readFileSync(path, "utf8").includes("PRIVATE KEY"));
});

test("an empty list is not a new start", (t) => {
  const { keys, clock, certificatePath, saved } = setUp(t);
  keys.read();
  assert.deepEqual(saved(), { since: NOW, keys: [] });
  writeFileSync(certificatePath, JSON.stringify(selfSigned()));
  clock.now += DAY_MS;
  keys.read();
  assert.deepEqual(saved(), { since: NOW, keys: [] });
});

test("keeps every key", (t) => {
  const { keys, clock, saved, logs } = setUp(t);
  keys.read();
  keys.add(A);
  clock.now += 1000 * DAY_MS;
  keys.add(B);
  assert.deepEqual(saved(), {
    since: NOW,
    keys: [
      { hash: A, requested: NOW },
      { hash: B, requested: NOW + 1000 * DAY_MS },
    ],
  });
  assert.equal(logs.length, 1);
});

test("says so when it starts a list again", (t) => {
  const { keys, path, clock, saved, logs } = setUp(t);
  keys.read();
  keys.add(A);
  rmSync(path);
  clock.now += DAY_MS;
  keys.add(B);
  assert.equal(saved().since, NOW + DAY_MS);
  assert.equal(logs.length, 2);
  rmSync(path);
  keys.read();
  assert.equal(logs.length, 3);
  for (const line of logs) assert.match(line, /started a new list/);
});

test("replaces a damaged list, and trusts nothing from before it", (t) => {
  const { keys, dir, path, certificatePath, clock, saved, logs } = setUp(t);
  const certificate = selfSigned();
  writeFileSync(certificatePath, JSON.stringify(certificate));
  mkdirSync(join(dir, "staging"));
  for (const content of ["", "{}", '{"since":1,"keys":[{"hash":"x"}]}']) {
    clock.now += 1;
    writeFileSync(path, content);
    keys.add(A);
    assert.equal(saved().since, 0);
    assert.deepEqual(
      saved().keys.map(({ hash }: { hash: string }) => hash),
      [publicKeyHash(certificate.cert), A],
    );
    const copy = `${path}.damaged-${clock.now}`;
    assert.equal(readFileSync(copy, "utf8"), content);
    assert.ok(logs.at(-1)?.includes(copy));
  }
});

test("starts a list even if the certificate is damaged", (t) => {
  const { keys, certificatePath, saved, logs } = setUp(t);
  writeFileSync(certificatePath, "damaged");
  keys.add(A);
  assert.deepEqual(
    saved().keys.map(({ hash }: { hash: string }) => hash),
    [A],
  );
  assert.match(logs.at(-1) ?? "", /certificate is damaged/);
});

test("a list that went missing after a check was lost", (t) => {
  const { keys, path, watchPath, saved, logs } = setUp(t);
  keys.read();
  writeFileSync(watchPath, "{}");
  rmSync(path);
  keys.read();
  assert.equal(saved().since, 0);
  assert.match(logs.at(-1) ?? "", /was lost/);
});

test("a list from the future trusts nothing from before it", (t) => {
  const { keys, path, clock, saved, logs } = setUp(t);
  keys.add(A);
  // A small correction doesn't matter.
  clock.now -= 60_000;
  assert.equal(keys.read().since, NOW);
  clock.now -= 30 * DAY_MS;
  const shown = readKeyFile(path, clock.now);
  assert.ok(typeof shown !== "string" && shown.since === 0);
  assert.equal(keys.read().since, 0);
  assert.match(logs.at(-1) ?? "", /in the future/);
  // Also once that time has come.
  clock.now += 60 * DAY_MS;
  assert.equal(keys.read().since, 0);
  assert.equal(saved().keys.length, 1);
});

test("remembers when the logs were first checked", (t) => {
  const { keys, clock, saved } = setUp(t);
  keys.markChecked();
  clock.now += DAY_MS;
  keys.markChecked();
  keys.add(A);
  assert.equal(saved().first_checked, NOW);
});

test("orders nothing if the key can't be recorded", async (t) => {
  const { dir } = setUp(t);
  mkdirSync(join(dir, "staging"));
  // Not a real key, so getting as far as Let's Encrypt would fail differently.
  writeFileSync(join(dir, "staging", "account.pem"), "not a key");
  const hashes: string[] = [];
  const request = requestCertificate({
    dir,
    environment: "staging",
    host: HOST,
    recordKey: (hash) => {
      hashes.push(hash);
      throw new Error("disk full");
    },
    answerChallenge: () => assert.fail("asked for a certificate"),
    signal: new AbortController().signal,
  });
  await assert.rejects(request, /disk full/);
  assert.equal(hashes.length, 1);
  assert.match(hashes[0] ?? "", /^[\da-f]{64}$/);
});
