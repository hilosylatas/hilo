import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";

const b64 = (data: Buffer | string) => Buffer.from(data).toString("base64url");
const sha256 = (data: Buffer | string) =>
  createHash("sha256").update(data).digest();

export type Changes = {
  host?: string;
  clientData?: Record<string, unknown>;
  flags?: number;
  extra?: Buffer;
};

/** CBOR for {fmt: "none", attStmt: {}, authData: data}. */
const attestation = (data: Buffer) =>
  Buffer.concat([
    Buffer.from(
      "a363666d74646e6f6e656761747453746d74a068617574684461746158",
      "hex",
    ),
    Buffer.from([data.length]),
    data,
  ]);

/** Behaves like a real ES256 passkey, but can be told to misbehave. */
export function virtualPasskey(host: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const { x = "", y = "" } = publicKey.export({ format: "jwk" });
  const id = randomBytes(20);
  const cose = Buffer.concat([
    Buffer.from("a5010203262001215820", "hex"),
    Buffer.from(x, "base64url"),
    Buffer.from("225820", "hex"),
    Buffer.from(y, "base64url"),
  ]);

  const header = (flags: number, changes: Changes) =>
    Buffer.concat([
      sha256(changes.host ?? host),
      Buffer.from([changes.flags ?? flags]),
      Buffer.alloc(4),
    ]);
  const client = (type: string, challenge: string, changes: Changes) =>
    Buffer.from(
      JSON.stringify({
        type,
        challenge,
        origin: `https://${host}`,
        crossOrigin: false,
        ...changes.clientData,
      }),
    );

  return {
    id: b64(id),
    publicKey: b64(cose),
    register(challenge: string, changes: Changes = {}) {
      const data = Buffer.concat([
        header(0x5d, changes),
        Buffer.alloc(16),
        Buffer.from([0, id.length]),
        id,
        cose,
        changes.extra ?? Buffer.alloc(0),
      ]);
      return {
        id: b64(id),
        clientDataJSON: b64(client("webauthn.create", challenge, changes)),
        attestationObject: b64(attestation(data)),
      };
    },
    approve(challenge: string, changes: Changes = {}) {
      const data = Buffer.concat([
        header(0x1d, changes),
        changes.extra ?? Buffer.alloc(0),
      ]);
      const clientData = client("webauthn.get", challenge, changes);
      const signed = Buffer.concat([data, sha256(clientData)]);
      return {
        id: b64(id),
        clientDataJSON: b64(clientData),
        authenticatorData: b64(data),
        signature: b64(sign("sha256", signed, privateKey)),
      };
    },
  };
}
