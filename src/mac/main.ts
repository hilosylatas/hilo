import { readdirSync } from "node:fs";
import { Socket } from "node:net";
import { Connector } from "../connector/connector.ts";
import { requestCertificate } from "../front/acme.ts";
import { createApp } from "../front/app.ts";
import { CertificateKeys } from "../front/certificate-keys.ts";
import { searchCertificateLog } from "../front/certificate-log.ts";
import { CertificateWatch } from "../front/certificate-watch.ts";
import { Certificates } from "../front/certificates.ts";
import { readIfExists } from "../front/files.ts";
import { Front } from "../front/front.ts";
import { Lata } from "../front/lata.ts";
import { SignInFiles } from "../front/sign-in-files.ts";
import { loadConfigOrExit } from "./config.ts";

// Run this with npm run mac, which starts it in a sandbox.

const LATA_FD = 3;

const config = loadConfigOrExit();
const { host, relay, environment, dir, claudeCode, languages } = config;
const { keyPath, certificatePaths, sslmateKeyPath } = config;
const log = (message: string) =>
  console.error(`${new Date().toISOString()} hilo: ${message}`);

if (!isSandboxed()) {
  log("not in its sandbox. Start it with npm run mac.");
  process.exit(1);
}

const key = readIfExists(keyPath)?.trim();
if (!key) {
  log("no relay key. Run npm run setup first.");
  process.exit(1);
}

const files = new SignInFiles(dir, host);
if (!files.hasClientSecret()) {
  log("no client secret. Run npm run setup first.");
  process.exit(1);
}
if (claudeCode) log("Claude Code can ask for access, for development");

// start.ts joins this to lata.
const lata = new Lata(new Socket({ fd: LATA_FD }), {
  onClose: () => {
    log("lata has stopped, or sent something unexpected");
    process.exit(1);
  },
});
try {
  await lata.start();
} catch (error) {
  log(error instanceof Error ? error.message : "lata didn't start");
  process.exit(1);
}
log("connected to lata");

const app = createApp({ host, files, lata, claudeCode, languages, log });
const front = new Front(host, app);
const certificateKeys = new CertificateKeys({
  path: certificatePaths.keys,
  certificatePath: certificatePaths.certificate,
  watchPath: certificatePaths.watch,
  log,
});
try {
  certificateKeys.read();
} catch (error) {
  // The certificate in use still works, and the next request tries again.
  const reason = error instanceof Error ? error.message : "unknown error";
  log(`could not list the certificate's key: ${reason}`);
}
const certificates = new Certificates({
  path: certificatePaths.certificate,
  request: (signal) =>
    requestCertificate({
      signal,
      dir,
      environment,
      host,
      recordKey: (hash) => certificateKeys.add(hash),
      answerChallenge: (certificate) => front.answerChallenge(certificate),
    }),
  use: (certificate) => front.useCertificate(certificate),
  log,
});

const watch = new CertificateWatch({
  host,
  watchPath: certificatePaths.watch,
  acceptedPath: certificatePaths.accepted,
  keys: certificateKeys,
  search: (signal) =>
    searchCertificateLog({
      host,
      key: readIfExists(sslmateKeyPath)?.trim(),
      signal,
    }),
  // Without details, because lata wouldn't trust them.
  alert: async () => {
    const reply = await lata.request("certificates/alert");
    return "alerted" in reply && reply.alerted === true;
  },
  log,
});
// Staging certificates aren't trusted, so nobody could use one to intercept.
if (environment === "production") watch.start();

// The certificate check arrives through the relay, so connect before asking.
let started = false;
const connector = new Connector({
  relay,
  host,
  key,
  onStream: (socket) => front.accept(socket),
  onReady: () => {
    if (started) return;
    started = true;
    certificates.start();
  },
  log,
});
connector.start();

function stop(): void {
  certificates.stop();
  watch.stop();
  connector.stop();
  // A certificate request can't be interrupted, so don't wait for it.
  process.exit();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, stop);
// start.ts holds the other end, so this means that it has gone.
process.stdin.once("close", stop).resume();

/** Anyone can list this folder, unless a sandbox forbids it. */
function isSandboxed(): boolean {
  try {
    readdirSync("/Users");
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
