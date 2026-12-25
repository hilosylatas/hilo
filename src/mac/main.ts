import { Connector } from "../connector/connector.ts";
import { requestCertificate } from "../front/acme.ts";
import { Certificates } from "../front/certificates.ts";
import { readIfExists } from "../front/files.ts";
import { Front } from "../front/front.ts";
import { testPage } from "../front/test-page.ts";
import { loadConfigOrExit } from "./config.ts";

const { host, relay, environment, dir, keyPath, certificatePath } =
  loadConfigOrExit();
const log = (message: string) =>
  console.error(`${new Date().toISOString()} hilo: ${message}`);

const key = readIfExists(keyPath)?.trim();
if (!key) {
  log("no relay key. Run npm run setup first.");
  process.exit(1);
}

const front = new Front(host, testPage);
const certificates = new Certificates({
  path: certificatePath,
  request: (signal) =>
    requestCertificate({
      signal,
      dir,
      environment,
      host,
      answerChallenge: (certificate) => front.answerChallenge(certificate),
    }),
  use: (certificate) => front.useCertificate(certificate),
  log,
});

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

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    certificates.stop();
    connector.stop();
    // A certificate request can't be interrupted, so don't wait for it.
    process.exit();
  });
}
