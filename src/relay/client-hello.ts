import type { Parsed } from "../wire/read.ts";

export const MAX_CLIENT_HELLO_BYTES = 16 * 1024;

const HANDSHAKE_RECORD = 22;
const CLIENT_HELLO = 1;
const SERVER_NAME_EXTENSION = 0;
const HOST_NAME = 0;

/** Reads fields in order, and throws rather than read past the end. */
class Reader {
  readonly #bytes: Buffer;
  #offset = 0;

  constructor(bytes: Buffer) {
    this.#bytes = bytes;
  }

  get done(): boolean {
    return this.#offset >= this.#bytes.length;
  }

  number(size: 1 | 2 | 3): number {
    return this.take(size).readUIntBE(0, size);
  }

  take(length: number): Buffer {
    const end = this.#offset + length;
    if (end > this.#bytes.length) throw new Error("truncated");
    const taken = this.#bytes.subarray(this.#offset, end);
    this.#offset = end;
    return taken;
  }

  /** A field that starts with its own length. */
  field(sizeOfLength: 1 | 2 | 3): Buffer {
    return this.take(this.number(sizeOfLength));
  }
}

/**
 * Returns a parser that finds the hostname in a TLS ClientHello. It consumes no
 * bytes, because the Mac needs the whole message. A ClientHello can span many
 * small records, so the parser remembers the ones it has read. Starting over
 * each time would let a stranger keep the relay busy.
 */
export function serverNameParser(): (bytes: Buffer) => Parsed<string> | null {
  const parts: Buffer[] = [];
  let received = 0;
  let size: number | undefined;
  let offset = 0;
  return (bytes) => {
    for (;;) {
      if (bytes.length > offset && bytes[offset] !== HANDSHAKE_RECORD) {
        throw new Error("not a TLS handshake");
      }
      if (bytes.length < offset + 5) return null;
      const length = bytes.readUInt16BE(offset + 3);
      if (length === 0) throw new Error("empty record");
      const end = offset + 5 + length;
      if (bytes.length < end) return null;
      parts.push(bytes.subarray(offset + 5, end));
      received += length;
      offset = end;
      if (received < 4) continue;
      if (size === undefined) {
        const start = Buffer.concat(parts);
        if (start[0] !== CLIENT_HELLO) throw new Error("not a ClientHello");
        size = start.readUIntBE(1, 3);
        if (size > MAX_CLIENT_HELLO_BYTES) throw new Error("too large");
      }
      if (received < 4 + size) continue;
      const hello = Buffer.concat(parts).subarray(4, 4 + size);
      return { value: serverName(hello), consumed: 0 };
    }
  };
}

function serverName(hello: Buffer): string {
  const reader = new Reader(hello);
  reader.take(2 + 32); // version, random
  reader.field(1); // session ID
  reader.field(2); // cipher suites
  reader.field(1); // compression methods
  const extensions = new Reader(reader.field(2));
  while (!extensions.done) {
    const type = extensions.number(2);
    const data = extensions.field(2);
    if (type !== SERVER_NAME_EXTENSION) continue;
    const names = new Reader(new Reader(data).field(2));
    while (!names.done) {
      const nameType = names.number(1);
      const name = names.field(2).toString("latin1").toLowerCase();
      if (nameType === HOST_NAME && isHostname(name)) return name;
    }
  }
  throw new Error("no hostname");
}

/** Also keeps control characters out of the logs. */
export function isHostname(name: string): boolean {
  return name.length <= 253 && /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(name);
}
