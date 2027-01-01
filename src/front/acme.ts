import { join } from "node:path";
import acme from "acme-client";
import { publicKeyHash } from "./certificate-keys.ts";
import { readIfExists, writePrivate } from "./files.ts";
import type { KeyAndCertificate } from "./front.ts";

// The library sets no limit, so a lost connection would wait forever.
acme.axios.defaults.timeout = 30_000;

export type AcmeEnvironment = "staging" | "production";

function createClient(accountKey: string, environment: AcmeEnvironment) {
  return new acme.Client({
    directoryUrl: acme.directory.letsencrypt[environment],
    accountKey,
  });
}

function accountKeyPath(dir: string, environment: AcmeEnvironment): string {
  return join(dir, environment, "account.pem");
}

/**
 * Registers with Let's Encrypt, or finds the existing account. Call this only
 * when the user has agreed to the terms of service. Returns the account's URL.
 */
export async function registerAccount(
  dir: string,
  environment: AcmeEnvironment,
): Promise<string> {
  const path = accountKeyPath(dir, environment);
  let key = readIfExists(path);
  if (!key) {
    key = (await acme.crypto.createPrivateEcdsaKey()).toString();
    writePrivate(path, key);
  }
  const client = createClient(key, environment);
  await client.createAccount({ termsOfServiceAgreed: true });
  return client.getAccountUrl();
}

/** Gets a certificate for a new key. The key never leaves this Mac. */
export async function requestCertificate(options: {
  dir: string;
  environment: AcmeEnvironment;
  host: string;
  /** Called before anything is ordered. If it throws, nothing is. */
  recordKey: (hash: string) => void;
  answerChallenge: (certificate: KeyAndCertificate) => () => void;
  /** The library can't be interrupted, but this stops it before it answers. */
  signal: AbortSignal;
}): Promise<KeyAndCertificate> {
  const { dir, environment, host, recordKey, answerChallenge, signal } =
    options;
  const accountKey = readIfExists(accountKeyPath(dir, environment));
  if (!accountKey) {
    throw new Error(`No ${environment} account. Run npm run setup first.`);
  }
  const [key, csr] = await acme.crypto.createCsr(
    { altNames: [host] },
    await acme.crypto.createPrivateEcdsaKey(),
  );
  recordKey(publicKeyHash(key.toString()));
  const client = createClient(accountKey, environment);
  // The account exists already; this only looks it up.
  await client.createAccount({ onlyReturnExisting: true });
  let stopAnswering: (() => void) | undefined;
  const cert = await client.auto({
    csr,
    challengePriority: ["tls-alpn-01"],
    // The library's own check would connect from this Mac, which proves little.
    skipChallengeVerification: true,
    challengeCreateFn: async (authorization, challenge, keyAuthorization) => {
      // The library's types leave out this challenge, though it supports it.
      if ((challenge.type as string) !== "tls-alpn-01") {
        throw new Error("Let's Encrypt did not offer a tls-alpn-01 challenge.");
      }
      const [challengeKey, challengeCert] =
        await acme.crypto.createAlpnCertificate(
          authorization,
          keyAuthorization,
        );
      signal.throwIfAborted();
      stopAnswering = answerChallenge({
        key: challengeKey.toString(),
        cert: challengeCert.toString(),
      });
    },
    challengeRemoveFn: async () => stopAnswering?.(),
  });
  return { key: key.toString(), cert };
}
