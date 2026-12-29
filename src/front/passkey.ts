import {
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { z } from "zod";
import { TextError } from "./i18n.ts";

/** ES256, which most passkeys use, and RS256, for some Windows devices. */
const ALGORITHMS = [-7, -257];

/** Base64url in its only correct spelling: no padding or stray bits. */
const base64url = (maxBytes: number) =>
  z
    .string()
    .min(1)
    .max(Math.ceil((maxBytes * 4) / 3))
    .refine(
      (text) => Buffer.from(text, "base64url").toString("base64url") === text,
      "must be base64url",
    );

const credentialId = base64url(1023);

export const registrationSchema = z.strictObject({
  id: credentialId,
  clientDataJSON: base64url(4096),
  attestationObject: base64url(6144),
});
export type Registration = z.infer<typeof registrationSchema>;

export const assertionSchema = z.strictObject({
  id: credentialId,
  clientDataJSON: base64url(4096),
  authenticatorData: base64url(1024),
  signature: base64url(512),
});
export type Assertion = z.infer<typeof assertionSchema>;

export const passkeySchema = z.object({
  id: credentialId,
  /** In the passkey's own format (COSE). */
  publicKey: base64url(1024),
  created: z.number(),
  /** See SignInFiles.periods. */
  period: z.string().default(""),
});
export type Passkey = z.infer<typeof passkeySchema>;

export type Expected = { host: string; challenge: string };

/** Its message is safe to show. The library's can repeat what was sent. */
export class PasskeyError extends TextError {}

const expectations = ({ host, challenge }: Expected) => ({
  expectedChallenge: challenge,
  expectedOrigin: `https://${host}`,
  expectedRPID: host,
  requireUserVerification: true,
});

/** Checks a new passkey. Throws unless everything matches. */
export async function verifyRegistration(
  { id, ...response }: Registration,
  expected: Expected,
): Promise<{ id: string; publicKey: string }> {
  const { registrationInfo } = await verifyRegistrationResponse({
    ...expectations(expected),
    supportedAlgorithmIDs: ALGORITHMS,
    response: {
      id,
      rawId: id,
      type: "public-key",
      clientExtensionResults: {},
      response,
    },
  }).catch(refuse);
  const credential = registrationInfo?.credential;
  if (credential?.id !== id) return refuse();
  const publicKey = Buffer.from(credential.publicKey).toString("base64url");
  return { id, publicKey };
}

/** Checks an approval by an enrolled passkey. Throws unless it is genuine. */
export async function verifyAssertion(
  { id, ...response }: Assertion,
  passkey: Pick<Passkey, "id" | "publicKey">,
  expected: Expected,
): Promise<void> {
  if (id !== passkey.id) refuse();
  const { verified } = await verifyAuthenticationResponse({
    ...expectations(expected),
    response: {
      id,
      rawId: id,
      type: "public-key",
      clientExtensionResults: {},
      response,
    },
    credential: {
      id,
      publicKey: new Uint8Array(Buffer.from(passkey.publicKey, "base64url")),
      // Not tracked: synced passkeys always report zero.
      counter: 0,
    },
  }).catch(refuse);
  // The library reports a wrong signature here, without throwing.
  if (!verified) refuse();
}

function refuse(): never {
  throw new PasskeyError("passkey.unverified");
}
