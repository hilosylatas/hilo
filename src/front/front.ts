import type { IncomingMessage, RequestListener } from "node:http";
import { createServer, type Server } from "node:https";
import type { Socket } from "node:net";
import { createSecureContext, type TLSSocket } from "node:tls";

/** The protocol name that marks a certificate check (RFC 8737). */
export const ACME_PROTOCOL = "acme-tls/1";

export type KeyAndCertificate = { key: string; cert: string };

/**
 * The Mac's HTTPS server. It never listens on a port: connections arrive
 * through `accept`, from the connector.
 */
export class Front {
  readonly #server: Server;
  readonly #onRequest = new WeakMap<Socket, RequestListener>();
  #challenge: KeyAndCertificate | undefined;

  constructor(
    host: string,
    handler: RequestListener,
    { headersMs = 10_000, bodyMs = 30_000 } = {},
  ) {
    const front = this;
    this.#server = createServer(
      {
        minVersion: "TLSv1.2",
        handshakeTimeout: headersMs,
        ALPNCallback(this: TLSSocket, { servername, protocols }) {
          if (protocols.includes(ACME_PROTOCOL)) {
            if (!front.#challenge || servername !== host) return undefined;
            this.setKeyCert(createSecureContext(front.#challenge));
            return ACME_PROTOCOL;
          }
          return protocols.includes("http/1.1") ? "http/1.1" : undefined;
        },
      },
      handler,
    );
    // Scanners cause these constantly.
    this.#server.on("tlsClientError", (_error, socket) => socket.destroy());
    this.#server.on("secureConnection", (socket) => {
      // The check needs only the handshake, so there is no request to wait for.
      if (socket.alpnProtocol === ACME_PROTOCOL) socket.end();
      this.#limitRequests(socket, headersMs, bodyMs);
    });
    this.#server.on("request", (request, response) => {
      this.#onRequest.get(request.socket)?.(request, response);
    });
  }

  /**
   * Limits how long a client can take to send each request. Node's own
   * headersTimeout and requestTimeout only work on a server that listens. A
   * response can take as long as it needs.
   */
  #limitRequests(socket: TLSSocket, headersMs: number, bodyMs: number): void {
    let timer: NodeJS.Timeout | undefined;
    let answering = 0;
    const allow = (ms: number, request?: IncomingMessage) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!request?.complete) socket.destroy();
      }, ms);
    };
    this.#onRequest.set(socket, (request, response) => {
      answering += 1;
      allow(bodyMs, request);
      response.once("close", () => {
        answering -= 1;
        if (answering === 0 && !socket.destroyed) allow(headersMs);
      });
    });
    allow(headersMs);
    socket.once("close", () => clearTimeout(timer));
  }

  accept(socket: Socket): void {
    this.#server.emit("connection", socket);
  }

  /** Until this is called, ordinary connections fail their handshake. */
  useCertificate(certificate: KeyAndCertificate): void {
    this.#server.setSecureContext({ ...certificate, minVersion: "TLSv1.2" });
  }

  /**
   * Answers certificate checks until the returned function is called. That
   * function leaves a newer answer alone, in case an old attempt ends late.
   */
  answerChallenge(certificate: KeyAndCertificate): () => void {
    this.#challenge = certificate;
    return () => {
      if (this.#challenge === certificate) this.#challenge = undefined;
    };
  }
}
