import { X509Certificate } from "node:crypto";
import { z } from "zod";
import { readIfExists, writePrivate } from "./files.ts";
import type { KeyAndCertificate } from "./front.ts";

const HOUR_MS = 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 12 * HOUR_MS;
const FIRST_RETRY_MS = 15 * 60 * 1000;
const DEADLINE_MS = 5 * 60 * 1000;

const schema = z.object({ key: z.string(), cert: z.string() });

export type CertificatesOptions = {
  /** Holds the key and certificate together, so they can't get out of step. */
  path: string;
  /** Should stop when the signal says so, but may not be able to. */
  request: (signal: AbortSignal) => Promise<KeyAndCertificate>;
  use: (certificate: KeyAndCertificate) => void;
  log: (message: string) => void;
  deadlineMs?: number;
};

/** Renews when a third of the certificate's life is left. */
export function needsRenewal(cert: string, now = Date.now()): boolean {
  const { validFrom, validTo } = new X509Certificate(cert);
  const start = Date.parse(validFrom);
  const end = Date.parse(validTo);
  return now >= end - (end - start) / 3;
}

/** Keeps a valid certificate in use, across restarts. */
export class Certificates {
  readonly #options: CertificatesOptions;
  readonly #stopping = new AbortController();
  #current: KeyAndCertificate | undefined;
  #unsaved: KeyAndCertificate | undefined;
  #retryMs = FIRST_RETRY_MS;
  #timer: NodeJS.Timeout | undefined;

  constructor(options: CertificatesOptions) {
    this.#options = options;
    const saved = readIfExists(options.path);
    if (saved) this.#use(schema.parse(JSON.parse(saved)));
  }

  /** Checks now, then regularly. Never throws. */
  async start(): Promise<void> {
    if (this.#stopping.signal.aborted) return;
    let wait = CHECK_INTERVAL_MS;
    try {
      await this.renewIfNeeded();
      this.#retryMs = FIRST_RETRY_MS;
      if (this.#unsaved) wait = FIRST_RETRY_MS;
    } catch (error) {
      if (this.#stopping.signal.aborted) return;
      // Let's Encrypt limits failures, so wait longer each time.
      wait = this.#retryMs;
      this.#retryMs = Math.min(this.#retryMs * 2, CHECK_INTERVAL_MS);
      const reason = error instanceof Error ? error.message : "unknown error";
      this.#options.log(`could not get a certificate: ${reason}`);
    }
    if (this.#stopping.signal.aborted) return;
    this.#timer = setTimeout(() => this.start(), wait);
  }

  stop(): void {
    this.#stopping.abort();
    clearTimeout(this.#timer);
  }

  async renewIfNeeded(): Promise<void> {
    if (!this.#current || needsRenewal(this.#current.cert)) {
      this.#options.log("requesting a certificate");
      const certificate = await this.#request();
      // Use it before saving it. If saving fails, ordering another would only
      // use up Let's Encrypt's weekly limit.
      this.#use(certificate);
      this.#unsaved = certificate;
    }
    this.#save();
  }

  /** Stops waiting at the deadline, even if the request itself never ends. */
  async #request(): Promise<KeyAndCertificate> {
    const { request, deadlineMs = DEADLINE_MS } = this.#options;
    const attempt = new AbortController();
    const { signal } = attempt;
    const stop = () => attempt.abort(new Error("stopped"));
    const timer = setTimeout(
      () => attempt.abort(new Error("timed out")),
      deadlineMs,
    );
    this.#stopping.signal.addEventListener("abort", stop);
    try {
      return await new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
        request(signal).then(resolve, reject);
      });
    } finally {
      clearTimeout(timer);
      this.#stopping.signal.removeEventListener("abort", stop);
    }
  }

  #save(): void {
    if (!this.#unsaved) return;
    try {
      writePrivate(this.#options.path, JSON.stringify(this.#unsaved));
      this.#unsaved = undefined;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown error";
      this.#options.log(`could not save the certificate: ${reason}`);
    }
  }

  #use(certificate: KeyAndCertificate): void {
    this.#options.use(certificate);
    this.#current = certificate;
    const { fingerprint256, validTo } = new X509Certificate(certificate.cert);
    this.#options.log(
      `using certificate ${fingerprint256}, valid until ${validTo}`,
    );
  }
}
