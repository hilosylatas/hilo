import { CertificateKeys, readKeyFile } from "../front/certificate-keys.ts";
import { readWatch, recordReset } from "../front/certificate-records.ts";
import type { SignInFiles } from "../front/sign-in-files.ts";
import type { CertificatePaths } from "./config.ts";

/** Ends the access of every agent, and forgets all passkeys. */
export function resetAccess(files: SignInFiles): void {
  files.forgetPasskeys();
  files.revokeGrants();
}

/**
 * For what follows a reset. Access is reset already, so a failure here must not
 * look like one of that.
 */
export function attempt(action: () => void, problem: string): void {
  try {
    action();
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown error";
    console.error(`\n${problem} (${reason})`);
    process.exitCode = 1;
  }
}

/**
 * So that certificates from before the reset, or records that were lost by then,
 * aren't held against new access.
 */
export function saveReset(paths: CertificatePaths): void {
  const { certificate, keys, accepted, watch } = paths;
  attempt(() => {
    const list = readKeyFile(keys);
    const isMissing = readWatch(watch) === "missing";
    if (isMissing) {
      // Nothing was ever checked.
      const wasChecked = typeof list !== "string" && list.first_checked;
      if (list !== "damaged" && !wasChecked) return;
    }
    if (typeof list === "string") {
      // Starts a new one, as hilo would when it next checks.
      attempt(() => {
        new CertificateKeys({
          path: keys,
          certificatePath: certificate,
          watchPath: watch,
          log: (message) => console.log(`hilo's records: ${message}.`),
        }).read();
      }, "Access is reset, but hilo couldn't start a new list of its certificate keys. Until it does, npm run access -- resume asks for another reset.");
    }
    recordReset(accepted, watch);
  }, "Access is reset, but hilo couldn't save that in its certificate records. npm run certificates may go on listing expired certificates, and npm run access -- resume may ask for another reset.");
}
