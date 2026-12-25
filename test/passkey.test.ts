import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  assertionSchema,
  registrationSchema,
  verifyAssertion,
  verifyRegistration,
} from "../src/front/passkey.ts";
import { type Changes, virtualPasskey } from "./virtual-passkey.ts";

// @simplewebauthn/server does the checking. These tests make sure that hilo
// asks it for the right checks, and acts on the answers.

const host = "mac.example.test";
const challenge = randomBytes(56).toString("base64url");
const expected = { host, challenge };
const refused = { name: "Error", message: /couldn't verify/ };

const wrong: Record<string, Changes> = {
  "another hostname": { host: "other.example.test" },
  "another origin": { clientData: { origin: "https://other.example.test" } },
  "plain http": { clientData: { origin: `http://${host}` } },
  "another port": { clientData: { origin: `https://${host}:8443` } },
  "another challenge": { clientData: { challenge: "AAAA" } },
  "the wrong type": { clientData: { type: "payment.get" } },
  "nobody present": { flags: 0x44 },
  "the user not verified": { flags: 0x41 },
  "use inside another site": {
    clientData: { crossOrigin: true, topOrigin: "https://other.example.test" },
  },
};

test("accepts a genuine approval", async () => {
  const key = virtualPasskey(host);
  for (const flags of [0x05, 0x0d, 0x1d]) {
    const assertion = assertionSchema.parse(key.approve(challenge, { flags }));
    await verifyAssertion(assertion, key, expected);
  }
});

test("accepts a genuine new passkey", async () => {
  const key = virtualPasskey(host);
  const registration = registrationSchema.parse(key.register(challenge));
  const { id, publicKey } = key;
  assert.deepEqual(await verifyRegistration(registration, expected), {
    id,
    publicKey,
  });
});

for (const [name, changes] of Object.entries(wrong)) {
  test(`refuses a passkey with ${name}`, async () => {
    const key = virtualPasskey(host);
    const flags = changes.flags && { flags: changes.flags & ~0x40 };
    const assertion = key.approve(challenge, { ...changes, ...flags });
    await assert.rejects(verifyAssertion(assertion, key, expected), refused);
    const registration = key.register(challenge, changes);
    await assert.rejects(verifyRegistration(registration, expected), refused);
  });
}

test("refuses another passkey's approval", async () => {
  const [key, other] = [virtualPasskey(host), virtualPasskey(host)];
  const theirs = other.approve(challenge);
  await assert.rejects(verifyAssertion(theirs, key, expected), refused);
  const renamed = { ...theirs, id: key.id };
  await assert.rejects(verifyAssertion(renamed, key, expected), refused);
});

test("refuses a new passkey under another ID", async () => {
  const [key, other] = [virtualPasskey(host), virtualPasskey(host)];
  const renamed = { ...key.register(challenge), id: other.id };
  await assert.rejects(verifyRegistration(renamed, expected), refused);
});

test("refuses an approval with any bit of its content changed", async () => {
  const key = virtualPasskey(host);
  const good = key.approve(challenge);
  for (const field of [
    "clientDataJSON",
    "authenticatorData",
    "signature",
  ] as const) {
    const bytes = Buffer.from(good[field], "base64url");
    for (let bit = 0; bit < bytes.length * 8; bit++) {
      const damaged = Buffer.from(bytes);
      const index = bit >> 3;
      // The wrapper around the signature's two numbers (DER) can vary without
      // changing them, and Node allows some of that.
      const second = 4 + bytes.readUInt8(3);
      const isWrapper = index < 4 || index === second || index === second + 1;
      if (field === "signature" && isWrapper) continue;
      damaged.writeUInt8(damaged.readUInt8(index) ^ (1 << (bit & 7)), index);
      const assertion = { ...good, [field]: damaged.toString("base64url") };
      await assert.rejects(
        verifyAssertion(assertion, key, expected),
        refused,
        `${field} bit ${bit}`,
      );
    }
  }
});
