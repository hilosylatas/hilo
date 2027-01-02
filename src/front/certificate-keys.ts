import { createHash, createPublicKey, X509Certificate } from "node:crypto";
import { z } from "zod";
import {
  CLOCK_SLACK_MS,
  readIfExists,
  readSaved,
  writePrivate,
} from "./files.ts";

const schema = z.object({
  /**
   * Certificates from before this may be this Mac's, though their key isn't here.
   * 0 if an earlier list was lost, or the clock was wrong, so that none gets the
   * benefit of the doubt.
   */
  since: z.number(),
  /**
   * When the logs were first checked, to notice if the results get lost. Also set
   * if that isn't known, because this list was damaged.
   */
  first_checked: z.number().optional(),
  keys: z.array(
    z.object({
      hash: z.string().regex(/^[\da-f]{64}$/),
      requested: z.number(),
    }),
  ),
});
export type KeyFile = z.infer<typeof schema>;

/**
 * The SHA-256 of a public key as it is in a certificate, which is how services
 * that search certificate logs name it. Takes a private key or a certificate.
 */
export function publicKeyHash(pem: string): string {
  const spki = createPublicKey(pem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(spki).digest("hex");
}

const isFuture = (since: number, now: number) => since > now + CLOCK_SLACK_MS;

/** For commands, which never change the list. */
export function readKeyFile(path: string, now = Date.now()) {
  const saved = readSaved(path, schema);
  if (typeof saved === "string" || !isFuture(saved.since, now)) return saved;
  return { ...saved, since: 0 };
}

export type CertificateKeysOptions = {
  path: string;
  /** Where the certificate in use is saved, with its key. */
  certificatePath: string;
  /** The results of checking the logs. If they exist, so did a list. */
  watchPath: string;
  log: (message: string) => void;
  now?: () => number;
};

/**
 * Which keys this Mac asked for certificates with. Each is added before the
 * request, because Let's Encrypt can issue a certificate that never arrives
 * here. One for any other key wasn't requested by this Mac.
 */
export class CertificateKeys {
  readonly #path: string;
  readonly #certificatePath: string;
  readonly #watchPath: string;
  readonly #log: (message: string) => void;
  readonly #now: () => number;

  constructor(options: CertificateKeysOptions) {
    this.#path = options.path;
    this.#certificatePath = options.certificatePath;
    this.#watchPath = options.watchPath;
    this.#log = options.log;
    this.#now = options.now ?? Date.now;
  }

  /**
   * The list, which this starts if there is none. If an earlier one was lost or
   * damaged, this Mac's own certificates may look like someone else's. The
   * opposite mistake would hide someone else's.
   */
  read(): KeyFile {
    const saved = readSaved(this.#path, schema);
    if (saved === "missing") {
      const isLost = readIfExists(this.#watchPath) !== undefined;
      return this.#begin(
        isLost
          ? "the list of certificate keys was lost, so hilo started a new one. It may warn about this Mac's own earlier certificates"
          : "started a new list of certificate keys; earlier certificates may not be recognized",
        isLost ? 0 : this.#now(),
      );
    }
    if (saved === "damaged") {
      const copy = `${this.#path}.damaged-${this.#now()}`;
      writePrivate(copy, readIfExists(this.#path) ?? "");
      return this.#begin(
        `the list of certificate keys was damaged, so hilo started a new one. It may warn about this Mac's own earlier certificates. The damaged list is in ${copy}`,
        0,
        true,
      );
    }
    if (isFuture(saved.since, this.#now())) {
      // The clock was wrong then, or is now. Saved, because once that time has
      // passed, certificates from until then would seem to be from before.
      const file = { ...saved, since: 0 };
      this.#save(file);
      this.#log(
        "the list of certificate keys starts in the future, so hilo may warn about this Mac's own earlier certificates",
      );
      return file;
    }
    return saved;
  }

  /**
   * Throws if it can't be saved. Then no certificate may be requested. Keys stay
   * on the list for good, so that it doesn't depend on how long certificates last.
   */
  add(hash: string): void {
    const file = this.read();
    const keys = [...file.keys, { hash, requested: this.#now() }];
    this.#save({ ...file, keys });
  }

  markChecked(): void {
    const file = this.read();
    if (file.first_checked !== undefined) return;
    this.#save({ ...file, first_checked: this.#now() });
  }

  /** With the key of the certificate in use, if there is one. */
  #begin(message: string, since: number, mayBeChecked = false): KeyFile {
    const file: KeyFile = { since, keys: [] };
    if (mayBeChecked) file.first_checked = this.#now();
    const saved = readIfExists(this.#certificatePath);
    let isReadable = true;
    if (saved !== undefined) {
      try {
        const { cert } = z
          .object({ cert: z.string() })
          .parse(JSON.parse(saved));
        const requested = Date.parse(new X509Certificate(cert).validFrom);
        file.keys.push({ hash: publicKeyHash(cert), requested });
      } catch {
        isReadable = false;
      }
    }
    this.#save(file);
    this.#log(message);
    if (!isReadable) {
      this.#log(
        "the saved certificate is damaged, so its key isn't on the new list, and hilo may warn about it",
      );
    }
    return file;
  }

  #save(file: KeyFile): void {
    writePrivate(this.#path, JSON.stringify(file, null, 2));
  }
}
