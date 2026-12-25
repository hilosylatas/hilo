import { isIP } from "node:net";
import type { Parsed } from "../wire/read.ts";

/** The longest valid header, from the PROXY protocol specification. */
export const MAX_PROXY_HEADER_BYTES = 107;

/** Reads the PROXY v1 line that Fly adds, and returns the client's IP. */
export function parseProxyHeader(bytes: Buffer): Parsed<string> | null {
  const end = bytes.indexOf("\r\n");
  if (end === -1) {
    if (bytes.length >= MAX_PROXY_HEADER_BYTES) throw new Error("too long");
    return null;
  }
  const [name, family, ip] = bytes.toString("latin1", 0, end).split(" ");
  if (name !== "PROXY" || !family?.startsWith("TCP") || !ip || !isIP(ip)) {
    throw new Error("invalid PROXY header");
  }
  return { value: ip, consumed: end + 2 };
}
