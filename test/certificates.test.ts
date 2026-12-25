import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { Certificates, needsRenewal } from "../src/front/certificates.ts";
import type { KeyAndCertificate } from "../src/front/front.ts";
import { selfSigned } from "./helpers.ts";

function setUp(
  t: TestContext,
  request: (signal: AbortSignal) => Promise<KeyAndCertificate>,
) {
  const dir = mkdtempSync(join(tmpdir(), "hilo-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const used: KeyAndCertificate[] = [];
  const logs: string[] = [];
  const options = {
    path: join(dir, "staging", "host.json"),
    request,
    use: (certificate: KeyAndCertificate) => used.push(certificate),
    log: (message: string) => logs.push(message),
  };
  return { options, used, logs };
}

test("renews when a third of the certificate's life is left", () => {
  const { cert } = selfSigned();
  const { validFrom, validTo } = new X509Certificate(cert);
  const start = Date.parse(validFrom);
  const life = Date.parse(validTo) - start;
  assert.equal(needsRenewal(cert, start + life * 0.6), false);
  assert.equal(needsRenewal(cert, start + life * 0.7), true);
});

test("saves the certificate privately and reuses it", async (t) => {
  const certificate = selfSigned();
  let requests = 0;
  const { options, used, logs } = setUp(t, async () => {
    requests += 1;
    return certificate;
  });
  await new Certificates(options).renewIfNeeded();
  await new Certificates(options).renewIfNeeded();
  assert.equal(requests, 1);
  assert.deepEqual(used, [certificate, certificate]);
  assert.equal(statSync(options.path).mode & 0o777, 0o600);
  assert.ok(!logs.join().includes("PRIVATE KEY"));
});

test("gives up on a request that never finishes", async (t) => {
  let signal: AbortSignal | undefined;
  const { options, logs } = setUp(t, (given) => {
    signal = given;
    return new Promise(() => {});
  });
  const certificates = new Certificates({ ...options, deadlineMs: 50 });
  await certificates.start();
  certificates.stop();
  assert.equal(signal?.aborted, true);
  assert.match(logs.join(), /could not get a certificate/);
});

test("stopping during a request leaves nothing scheduled", async (t) => {
  const { options, logs } = setUp(t, () => new Promise(() => {}));
  const certificates = new Certificates(options);
  const timers = () =>
    process.getActiveResourcesInfo().filter((name) => name === "Timeout");
  const before = timers().length;
  const started = certificates.start();
  certificates.stop();
  await started;
  assert.equal(timers().length, before);
  assert.doesNotMatch(logs.join(), /could not get/);
});

test("uses a certificate it can't save, and saves it later", async (t) => {
  const certificate = selfSigned();
  let requests = 0;
  const { options, used, logs } = setUp(t, async () => {
    requests += 1;
    return certificate;
  });
  const certificates = new Certificates(options);
  // A file where the folder should go makes saving fail.
  const folder = dirname(options.path);
  writeFileSync(folder, "");
  await certificates.renewIfNeeded();
  assert.deepEqual(used, [certificate]);
  assert.match(logs.join(), /could not save/);
  rmSync(folder);
  await certificates.renewIfNeeded();
  assert.equal(requests, 1);
  assert.deepEqual(JSON.parse(readFileSync(options.path, "utf8")), certificate);
});

test("a failed request is logged, not thrown", async (t) => {
  const { options, logs } = setUp(t, async () => {
    throw new Error("rate limited");
  });
  const certificates = new Certificates(options);
  await certificates.start();
  certificates.stop();
  assert.match(logs.join(), /could not get a certificate: rate limited/);
});
