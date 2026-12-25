import { createHmac } from "node:crypto";
import { z } from "zod";
import { parseFile, readIfExists, writePrivate } from "./files.ts";
import { hashSecret, matchesHash, newSecret } from "./secrets.ts";
import type { SignInFiles } from "./sign-in-files.ts";

export const ACCESS_MS = 60 * 60 * 1000;
const IDLE_MS = 30 * 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const MAX_GRANTS = 20;
/** Per grant. Refreshing early or twice leaves more than one. */
const MAX_ACCESS_TOKENS = 5;

const expiringHash = z.object({ hash: z.string(), expires: z.number() });

const grantSchema = z.object({
  id: z.string(),
  client: z.string(),
  /** When the user approved it. */
  created: z.number(),
  /** See SignInFiles.periods. */
  period: z.string().default(""),
  refreshed: z.number(),
  /** Makes each refresh token from the one before it. */
  seed: z.string(),
  refresh: z.string(),
  previous: expiringHash.optional(),
  access: z.array(expiringHash),
});
export type Grant = z.infer<typeof grantSchema>;

export type Tokens = { access: string; refresh: string };

/** Reads the grants without changing them. */
export function readGrants(files: SignInFiles, now = Date.now()): Grant[] {
  const saved = readIfExists(files.grantsPath);
  const grants =
    saved !== undefined ? parseFile(saved, z.array(grantSchema)) : [];
  const current = files.periods().grants;
  return grants.filter(
    (grant) => grant.period === current && now < grant.refreshed + IDLE_MS,
  );
}

/**
 * The access that the user has approved. A token is its grant's ID and a
 * secret, and only the secret's hash is stored.
 */
export class Grants {
  readonly #files: SignInFiles;
  readonly #now: () => number;

  constructor(files: SignInFiles, now = Date.now) {
    this.#files = files;
    this.#now = now;
  }

  create(
    client: string,
    approval: { created: number; period: string },
  ): { id: string; tokens: Tokens } {
    const id = newSecret(16);
    const secret = newSecret();
    const grant: Grant = {
      id,
      client,
      ...approval,
      refreshed: this.#now(),
      seed: newSecret(),
      refresh: hashSecret(secret),
      access: [],
    };
    const access = this.#addAccess(grant);
    this.#save([...this.#read(), grant].slice(-MAX_GRANTS));
    return { id, tokens: { access, refresh: `${id}.${secret}` } };
  }

  /**
   * Exchanges a refresh token for new tokens. The previous one still works for
   * a minute, and gives the same replacement, in case the answer got lost.
   * After that, someone else may have a copy, so using it ends the grant.
   */
  refresh(client: string, token: string): Tokens | "reused" | null {
    const [id, secret] = split(token);
    const grants = this.#read();
    const grant = grants.find((item) => item.id === id);
    if (!grant || grant.client !== client) return null;
    const now = this.#now();
    const next = createHmac("sha256", grant.seed)
      .update(secret)
      .digest("base64url");
    if (matchesHash(secret, grant.refresh)) {
      grant.previous = { hash: grant.refresh, expires: now + RETRY_MS };
      grant.refresh = hashSecret(next);
      grant.refreshed = now;
    } else if (
      !grant.previous ||
      now >= grant.previous.expires ||
      !matchesHash(secret, grant.previous.hash)
    ) {
      this.revoke(grant.id);
      return "reused";
    }
    const access = this.#addAccess(grant);
    this.#save(grants);
    return { access, refresh: `${id}.${next}` };
  }

  /** Returns the client that an access token belongs to. */
  check(token: string): string | null {
    const [id, secret] = split(token);
    const grant = this.#read().find((item) => item.id === id);
    const now = this.#now();
    const valid = grant?.access.some(
      ({ hash, expires }) => now < expires && matchesHash(secret, hash),
    );
    return grant && valid ? grant.client : null;
  }

  /** Ends one client's access. */
  revokeClient(id: string): void {
    const grants = this.#read();
    const kept = grants.filter(({ client }) => client !== id);
    if (kept.length < grants.length) this.#save(kept);
  }

  revoke(id: string): void {
    this.#save(this.#read().filter((grant) => grant.id !== id));
  }

  #addAccess(grant: Grant): string {
    const secret = newSecret();
    const now = this.#now();
    const current = grant.access.filter(({ expires }) => now < expires);
    grant.access = [
      ...current,
      { hash: hashSecret(secret), expires: now + ACCESS_MS },
    ].slice(-MAX_ACCESS_TOKENS);
    return `${grant.id}.${secret}`;
  }

  #read(): Grant[] {
    return readGrants(this.#files, this.#now());
  }

  #save(grants: Grant[]): void {
    writePrivate(this.#files.grantsPath, JSON.stringify(grants, null, 2));
  }
}

function split(token: string): [id: string, secret: string] {
  const [id = "", secret = "", extra] = token.split(".");
  return extra === undefined ? [id, secret] : ["", ""];
}
