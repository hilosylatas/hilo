import { createHash, createPublicKey, X509Certificate } from "node:crypto";
import { z } from "zod";
import { readIfExists, writePrivate } from "./files.ts";

const schema = z.object({
  /** Certificates from before this may be this Mac's, though their key isn't here. */
  since: z.number(),
  keys: z.array(
    z.object({
      hash: z.string().regex(/^[\da-f]{64}$/),
      requested: z.number(),
    }),
  ),
});
type KeyFile = z.infer<typeof schema>;

/**
 * The SHA-256 of a public key as it is in a certificate, which is how services
 * that search certificate logs name it. Takes a private key or a certificate.
 */
export function publicKeyHash(pem: string): string {
  const spki = createPublicKey(pem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(spki).digest("hex");
}

export type CertificateKeysOptions = {
  path: string;
  /** Where the certificate in use is saved, with its key. */
  certificatePath: string;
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
  readonly #log: (message: string) => void;
  readonly #now: () => number;

  constructor(options: CertificateKeysOptions) {
    this.#path = options.path;
    this.#certificatePath = options.certificatePath;
    this.#log = options.log;
    this.#now = options.now ?? Date.now;
  }

  /**
   * Starts the list if there is none. Throws if the list is damaged, so that the
   * user hears of it before the next renewal.
   */
  start(): void {
    if (!this.#read()) this.#begin();
  }

  /**
   * Throws if it can't be saved. Then no certificate may be requested. Keys stay
   * on the list for good, so that it doesn't depend on how long certificates last.
   */
  add(hash: string): void {
    const { since, keys } = this.#read() ?? this.#begin();
    this.#save({ since, keys: [...keys, { hash, requested: this.#now() }] });
  }

  #read(): KeyFile | undefined {
    const saved = readIfExists(this.#path);
    if (saved === undefined) return undefined;
    try {
      return schema.parse(JSON.parse(saved));
    } catch {
      // Starting again would move `since` to now. Someone else's certificate
      // from before that would then pass as one that may be this Mac's. It would
      // also forget keys, so this Mac's own could look like someone else's.
      throw new Error("the list of certificate keys is damaged");
    }
  }

  /** Logged, because an earlier list may have been lost. */
  #begin(): KeyFile {
    const file = this.#first();
    this.#save(file);
    this.#log(
      "started a new list of certificate keys; earlier certificates may not be recognized",
    );
    return file;
  }

  /** With the key of the certificate in use, if there is one. */
  #first(): KeyFile {
    const now = this.#now();
    const saved = readIfExists(this.#certificatePath);
    if (saved === undefined) return { since: now, keys: [] };
    const { cert } = z.object({ cert: z.string() }).parse(JSON.parse(saved));
    const requested = Date.parse(new X509Certificate(cert).validFrom);
    return { since: now, keys: [{ hash: publicKeyHash(cert), requested }] };
  }

  #save(file: KeyFile): void {
    writePrivate(this.#path, JSON.stringify(file, null, 2));
  }
}
