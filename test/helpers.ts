import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type AddressInfo, connect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { connect as connectTls } from "node:tls";
import acme from "acme-client";
import type { KeyAndCertificate } from "../src/front/front.ts";
import { type LogEntry, Relay, type RelayOptions } from "../src/relay/relay.ts";

export const HOST = "mac.example.test";
export const KEY = "test-key";

/** An ordinary self-signed server certificate, good for 90 days. */
export function selfSigned(host = HOST): KeyAndCertificate {
  const dir = mkdtempSync(join(tmpdir(), "hilo-cert-"));
  try {
    const [keyPath, certPath] = [join(dir, "key"), join(dir, "cert")];
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "90"],
        ...["-subj", `/CN=${host}`, "-addext", `subjectAltName=DNS:${host}`],
        ...["-keyout", keyPath, "-out", certPath],
      ],
      { stdio: "ignore" },
    );
    return {
      key: readFileSync(keyPath, "utf8"),
      cert: readFileSync(certPath, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

/** The special certificate that answers a tls-alpn-01 check. */
export async function challengeCertificate(): Promise<KeyAndCertificate> {
  const [key, cert] = await acme.crypto.createAlpnCertificate(
    {
      identifier: { type: "dns", value: HOST },
      status: "pending",
      challenges: [],
      url: "",
    },
    "test",
  );
  return { key: key.toString(), cert: cert.toString() };
}

export async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

export async function startRelay(
  t: TestContext,
  options: Partial<RelayOptions> = {},
) {
  const logs: LogEntry[] = [];
  const relay = new Relay({
    routes: new Map([[HOST, createHash("sha256").update(KEY).digest()]]),
    proxyHeader: false,
    log: (entry) => logs.push(entry),
    ...options,
  });
  t.after(() => relay.close());
  return {
    relay,
    logs,
    publicPort: await listen(relay.publicServer),
    macPort: await listen(relay.macServer),
  };
}

export function dial(t: TestContext, port: number): Socket {
  const socket = connect({ port, host: "127.0.0.1" });
  socket.on("error", () => {});
  t.after(() => socket.destroy());
  return socket;
}

/** Resolves with everything received before the socket closed. */
export async function untilClosed(socket: Socket): Promise<string> {
  const chunks: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  socket.resume();
  // Not `once`, which would reject on a connection reset.
  if (!socket.closed) {
    await new Promise((resolve) => socket.once("close", resolve));
  }
  return Buffer.concat(chunks).toString();
}

export async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition never became true");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** The first bytes a real TLS client sends. */
export async function clientHello(
  t: TestContext,
  servername?: string,
): Promise<Buffer> {
  const { createServer } = await import("node:net");
  const server = createServer();
  const port = await listen(server);
  const accepted = once(server, "connection");
  const client = connectTls({
    port,
    host: "127.0.0.1",
    ...(servername && { servername }),
  });
  client.on("error", () => {});
  const [socket] = (await accepted) as [Socket];
  const [hello] = (await once(socket, "data")) as [Buffer];
  t.after(() => server.close());
  client.destroy();
  socket.destroy();
  return hello;
}
