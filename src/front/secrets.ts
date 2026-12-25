import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const newSecret = (bytes = 32) =>
  randomBytes(bytes).toString("base64url");

/** Fast hashing is fine here, because every secret is long and random. */
export const hashSecret = (secret: string) =>
  createHash("sha256").update(secret).digest("hex");

export function matchesHash(secret: string, hash: string): boolean {
  const [actual, expected] = [hashSecret(secret), hash].map((text) =>
    Buffer.from(text, "hex"),
  ) as [Buffer, Buffer];
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
