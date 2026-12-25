import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import {
  type ErrorCode,
  encode,
  firstMessage,
  MAX_LINE_BYTES,
  macMessage,
  PING_INTERVAL_MS,
  SILENCE_LIMIT_MS,
  VERSION,
} from "../wire/messages.ts";
import { jsonLine, onMessages, readStart } from "../wire/read.ts";
import { MAX_CLIENT_HELLO_BYTES, serverNameParser } from "./client-hello.ts";
import { ConnectionLimit, ipKey } from "./limits.ts";
import { MAX_PROXY_HEADER_BYTES, parseProxyHeader } from "./proxy-header.ts";
import { splice } from "./splice.ts";

export type LogEntry = Record<string, string | number | undefined>;

export type RelayOptions = {
  /** Hostname to the SHA-256 hash of the key its Mac connects with. */
  routes: ReadonlyMap<string, Buffer>;
  /** Whether connections start with a PROXY header, as they do on Fly. */
  proxyHeader: boolean;
  log: (entry: LogEntry) => void;
  startTimeoutMs?: number;
  openTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxPerIp?: number;
  maxPerHost?: number;
  /** Per IP, Mac connections that haven't sent their first line yet. */
  maxMacStarts?: number;
  /** Everything open on each port, whatever its state. */
  maxClients?: number;
  maxMacs?: number;
};

type Waiting = { client: Socket; accept: (mac: Socket) => void };

/** See docs/protocol.md. */
export class Relay {
  /** For clients. */
  readonly publicServer: Server;
  /** For Macs. Something in front of it must add TLS. */
  readonly macServer: Server;
  readonly #options: Required<RelayOptions>;
  readonly #controls = new Map<string, Socket>();
  readonly #waiting = new Map<string, Waiting>();
  readonly #sockets = new Set<Socket>();
  readonly #perIp: ConnectionLimit;
  readonly #perHost: ConnectionLimit;
  readonly #macStarts: ConnectionLimit;

  constructor(options: RelayOptions) {
    this.#options = {
      startTimeoutMs: 5_000,
      openTimeoutMs: 10_000,
      idleTimeoutMs: 5 * 60_000,
      maxPerIp: 50,
      maxPerHost: 100,
      // Above maxPerHost, so that one Mac can answer a burst of clients. It
      // also needs a place for its control connection.
      maxMacStarts: 125,
      // Separate, so that a flood of clients can't keep a Mac from connecting.
      // Each client also needs a stream, so the Mac port needs more. These are
      // low because stalled connections hold memory, and Fly's machine has only
      // 256 MB.
      maxClients: 200,
      maxMacs: 300,
      ...options,
    };
    this.#perIp = new ConnectionLimit(this.#options.maxPerIp);
    this.#perHost = new ConnectionLimit(this.#options.maxPerHost);
    this.#macStarts = new ConnectionLimit(this.#options.maxMacStarts);
    const { maxClients, maxMacs } = this.#options;
    this.publicServer = this.#serve("clients", maxClients, (socket) =>
      this.#onClient(socket),
    );
    this.macServer = this.#serve("macs", maxMacs, (socket) =>
      this.#onMac(socket),
    );
  }

  close(): void {
    this.publicServer.close();
    this.macServer.close();
    for (const socket of this.#sockets) socket.destroy();
  }

  #serve(
    port: string,
    maxConnections: number,
    handle: (socket: Socket) => Promise<void>,
  ): Server {
    const server = createServer(
      { allowHalfOpen: true, noDelay: true },
      (socket) => {
        this.#sockets.add(socket);
        socket.once("close", () => this.#sockets.delete(socket));
        socket.on("error", () => {});
        handle(socket).catch(() => socket.destroy());
      },
    );
    server.maxConnections = maxConnections;
    server.on("drop", () => {
      this.#options.log({ event: "refused", reason: "full", port });
    });
    return server;
  }

  async #clientIp(socket: Socket, deadline: number): Promise<string> {
    if (!this.#options.proxyHeader) return socket.remoteAddress ?? "unknown";
    return readStart(socket, parseProxyHeader, {
      maxBytes: MAX_PROXY_HEADER_BYTES,
      deadline,
    });
  }

  async #onClient(client: Socket): Promise<void> {
    const started = Date.now();
    const deadline = started + this.#options.startTimeoutMs;
    const ip = await this.#clientIp(client, deadline);
    const leaveIp = this.#perIp.enter(ipKey(ip));
    if (!leaveIp) {
      this.#options.log({ event: "refused", reason: "ip_limit", ip });
      client.destroy();
      return;
    }
    client.once("close", leaveIp);

    const host = await readStart(client, serverNameParser(), {
      maxBytes: MAX_CLIENT_HELLO_BYTES,
      deadline,
    });
    const refuse = (reason: string) => {
      // Strangers choose this name, so log it only when it is one of ours.
      const known = this.#options.routes.has(host) ? { host } : {};
      this.#options.log({ event: "refused", reason, ip, ...known });
      client.destroy();
    };
    const control = this.#controls.get(host);
    if (!control) return refuse("not_connected");
    const leaveHost = this.#perHost.enter(host);
    if (!leaveHost) return refuse("host_limit");
    client.once("close", leaveHost);
    if (client.destroyed) return leaveHost();

    const id = randomBytes(24).toString("base64url");
    const timer = setTimeout(() => {
      this.#waiting.delete(id);
      refuse("mac_timeout");
    }, this.#options.openTimeoutMs);
    const forget = () => {
      clearTimeout(timer);
      this.#waiting.delete(id);
    };
    client.once("close", forget);
    this.#waiting.set(id, {
      client,
      accept: (mac) => {
        forget();
        splice(client, mac, this.#options.idleTimeoutMs, () => {
          this.#options.log({
            event: "closed",
            host,
            ip,
            bytes_in: client.bytesRead,
            bytes_out: client.bytesWritten,
            ms: Date.now() - started,
          });
        });
      },
    });
    control.write(encode({ type: "open", id, ip }));
  }

  async #onMac(socket: Socket): Promise<void> {
    const deadline = Date.now() + this.#options.startTimeoutMs;
    const ip = await this.#clientIp(socket, deadline);
    // Limits connections that haven't identified themselves yet.
    const leave = this.#macStarts.enter(ipKey(ip));
    if (!leave) {
      socket.destroy();
      return;
    }
    const first = await readStart(socket, jsonLine(firstMessage), {
      maxBytes: MAX_LINE_BYTES,
      deadline,
    }).finally(leave);

    if (first.type === "stream") {
      // No error line: the Mac would take it for the client's first bytes.
      const known = first.v === VERSION;
      const waiting = known ? this.#waiting.get(first.id) : undefined;
      if (waiting) waiting.accept(socket);
      else socket.destroy();
      return;
    }
    if (first.v !== VERSION) return this.#refuse(socket, "unsupported_version");
    const host = first.host.toLowerCase();
    if (!this.#isAuthorized(host, first.key)) {
      this.#options.log({ event: "mac_refused", ip });
      return this.#refuse(socket, "unauthorized");
    }
    this.#startControl(host, socket);
  }

  #isAuthorized(host: string, key: string): boolean {
    const expected = this.#options.routes.get(host);
    const actual = createHash("sha256").update(key).digest();
    return expected !== undefined && timingSafeEqual(expected, actual);
  }

  #refuse(socket: Socket, code: ErrorCode): void {
    socket.write(encode({ type: "error", code }));
    socket.destroySoon();
  }

  #startControl(host: string, socket: Socket): void {
    const previous = this.#controls.get(host);
    this.#controls.set(host, socket);
    if (previous) this.#refuse(previous, "replaced");
    this.#options.log({ event: "mac_connected", host });

    const ping = setInterval(
      () => socket.write(encode({ type: "ping" })),
      PING_INTERVAL_MS,
    );
    let silence: NodeJS.Timeout | undefined;
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(() => socket.destroy(), SILENCE_LIMIT_MS);
    };
    heard();
    onMessages(socket, macMessage, heard);
    socket.once("end", () => socket.destroy());
    socket.once("close", () => {
      clearInterval(ping);
      clearTimeout(silence);
      if (this.#controls.get(host) !== socket) return;
      this.#controls.delete(host);
      this.#options.log({ event: "mac_disconnected", host });
    });
    socket.write(encode({ type: "ready" }));
  }
}
