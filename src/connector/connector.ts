import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import {
  encode,
  relayMessage,
  SILENCE_LIMIT_MS,
  VERSION,
} from "../wire/messages.ts";
import { onMessages } from "../wire/read.ts";

export type ConnectorOptions = {
  /** `plain` skips the outer TLS. Only for tests. */
  relay: { host: string; port: number; plain?: boolean };
  host: string;
  key: string;
  /** Receives a client's connection. Its bytes are still encrypted. */
  onStream: (socket: Socket, ip: string) => void;
  /** Called every time the relay accepts this Mac. */
  onReady?: () => void;
  log: (message: string) => void;
  minRetryMs?: number;
};

const MAX_RETRY_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;
/** The relay has its own limit, but the Mac shouldn't depend on it. */
const MAX_STREAMS = 200;

/** Keeps the Mac connected to the relay. See docs/protocol.md. */
export class Connector {
  readonly #options: ConnectorOptions;
  readonly #minRetryMs: number;
  readonly #streams = new Set<Socket>();
  #control: Socket | undefined;
  #retry: NodeJS.Timeout | undefined;
  #retryMs: number;
  #stopped = false;

  constructor(options: ConnectorOptions) {
    this.#options = options;
    this.#minRetryMs = options.minRetryMs ?? 1_000;
    this.#retryMs = this.#minRetryMs;
  }

  start(): void {
    const { host, key, log } = this.#options;
    const socket = this.#dial(() =>
      socket.write(encode({ type: "hello", v: VERSION, host, key })),
    );
    this.#control = socket;
    let silence: NodeJS.Timeout | undefined;
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(() => socket.destroy(), SILENCE_LIMIT_MS);
    };
    heard();
    let reason = "connection closed";
    socket.on("error", (error) => {
      reason = error.message;
    });
    onMessages(socket, relayMessage, (message) => {
      heard();
      switch (message.type) {
        case "ready":
          this.#retryMs = this.#minRetryMs;
          log("connected to the relay");
          this.#options.onReady?.();
          break;
        case "ping":
          socket.write(encode({ type: "pong" }));
          break;
        case "open":
          this.#openStream(message.id, message.ip);
          break;
        case "error":
          reason = `relay refused: ${message.code}`;
          // Retrying soon won't help, and would fight a copy that took over.
          this.#retryMs = MAX_RETRY_MS;
          break;
      }
    });
    socket.once("end", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(silence);
      if (this.#stopped) return;
      // Spread out retries, so that many Macs don't return at the same moment.
      const wait = this.#retryMs * (0.5 + Math.random() / 2);
      this.#retryMs = Math.min(this.#retryMs * 2, MAX_RETRY_MS);
      log(`disconnected (${reason}); retrying in ${Math.ceil(wait / 1000)} s`);
      this.#retry = setTimeout(() => this.start(), wait);
    });
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#retry);
    this.#control?.destroy();
    for (const stream of this.#streams) stream.destroy();
  }

  #openStream(id: string, ip: string): void {
    if (this.#streams.size >= MAX_STREAMS) return;
    const socket = this.#dial(() => {
      socket.write(encode({ type: "stream", v: VERSION, id }));
      this.#options.onStream(socket, ip);
    });
    socket.on("error", () => {});
    this.#streams.add(socket);
    socket.once("close", () => this.#streams.delete(socket));
  }

  #dial(connected: () => void): Socket {
    const { host, port, plain } = this.#options.relay;
    const ready = () => {
      clearTimeout(timer);
      connected();
    };
    const socket = plain
      ? connectTcp({ host, port }, ready)
      : connectTls({ host, port, servername: host }, ready);
    socket.setNoDelay(true);
    const timer = setTimeout(
      () => socket.destroy(new Error("timed out")),
      CONNECT_TIMEOUT_MS,
    );
    socket.once("close", () => clearTimeout(timer));
    return socket;
  }
}
