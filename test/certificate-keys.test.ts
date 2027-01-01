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
  const now = () => clock.now;
  return {
    dir,
    path,
    certificatePath,
    clock,
    logs,
    keys: new CertificateKeys({ path, certificatePath, log, now }),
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
  keys.start();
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
  keys.start();
  assert.deepEqual(saved(), { since: NOW, keys: [] });
  writeFileSync(certificatePath, JSON.stringify(selfSigned()));
  clock.now += DAY_MS;
  keys.start();
  assert.deepEqual(saved(), { since: NOW, keys: [] });
});

test("keeps every key", (t) => {
  const { keys, clock, saved, logs } = setUp(t);
  keys.start();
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
  keys.start();
  keys.add(A);
  rmSync(path);
  clock.now += DAY_MS;
  keys.add(B);
  assert.equal(saved().since, NOW + DAY_MS);
  assert.equal(logs.length, 2);
  rmSync(path);
  keys.start();
  assert.equal(logs.length, 3);
  for (const line of logs) assert.match(line, /started a new list/);
});

test("never replaces a damaged list", (t) => {
  const { keys, dir, path } = setUp(t);
  mkdirSync(join(dir, "staging"));
  for (const content of ["", "{}", '{"since":1,"keys":[{"hash":"x"}]}']) {
    writeFileSync(path, content);
    assert.throws(() => keys.start(), /damaged/);
    assert.throws(() => keys.add(A), /damaged/);
    assert.equal(readFileSync(path, "utf8"), content);
  }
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
