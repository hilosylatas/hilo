import type { Duplex } from "node:stream";
import { z } from "zod";

const PROTOCOL_VERSION = "2025-11-25";
const TIMEOUT_MS = 30_000;
/** A full page of long messages fits many times over. */
const MAX_LINE_BYTES = 16 * 1024 * 1024;
/** See tools.ts for who they are for. */
const MAX_WAITING = 21;
/**
 * lata stops if it gets more than 256 KB that it hasn't read. This leaves room
 * for the start of the next request to arrive with the end of this one.
 */
const MAX_REQUEST_BYTES = 128 * 1024;

const answerSchema = z.object({
  id: z.number(),
  result: z.looseObject({}).optional(),
});

/** Its message is safe to send to an agent. */
export class LataError extends Error {
  override name = "LataError";
}

/**
 * lata was sent the request, but what became of it isn't known. Anything that
 * changes something may have happened.
 */
export class NoReplyError extends LataError {
  override name = "NoReplyError";
}

/** lata replied with an error, such as an older one that doesn't know a method. */
export class RefusedError extends LataError {
  override name = "RefusedError";
}

/** What lata sent back. Without a result, it was an error. */
type Reply = { result?: object | undefined };

const toLine = (message: object) =>
  `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;

/**
 * Passes requests to lata, over a pipe that no other program can reach. This
 * is the part of MCP that hilo needs, without the official client's
 * dependencies.
 */
export class Lata {
  readonly #stream: Duplex;
  readonly #timeoutMs: number;
  readonly #waiting = new Map<number, (reply: Reply | null) => void>();
  #lastId = 0;
  #chunks: Buffer[] = [];
  #length = 0;

  constructor(
    stream: Duplex,
    { onClose = () => {}, timeoutMs = TIMEOUT_MS } = {},
  ) {
    this.#stream = stream;
    this.#timeoutMs = timeoutMs;
    stream.on("data", (chunk: Buffer) => this.#read(chunk));
    // "close" follows, and handles it.
    stream.on("error", () => {});
    stream.once("end", () => stream.destroy());
    stream.once("close", () => {
      for (const answer of this.#waiting.values()) answer(null);
      onClose();
    });
  }

  /** Must finish before any other request. */
  async start(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "hilo", version: "0.1.0" },
    });
    this.#stream.write(toLine({ method: "notifications/initialized" }));
  }

  async request(method: string, params: object = {}): Promise<object> {
    if (this.#stream.destroyed) throw new LataError("lata has stopped.");
    if (this.#waiting.size >= MAX_WAITING) {
      throw new LataError("lata is busy. Try again.");
    }
    this.#lastId += 1;
    const id = this.#lastId;
    // An agent's request can grow when it is written out again: 1e20 becomes
    // 100000000000000000000.
    const line = toLine({ id, method, params });
    if (Buffer.byteLength(line) > MAX_REQUEST_BYTES) {
      throw new LataError("The request is too large.");
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const reply = await new Promise<Reply | null>((resolve) => {
        timer = setTimeout(() => resolve(null), this.#timeoutMs);
        this.#waiting.set(id, resolve);
        this.#stream.write(line);
      });
      if (!reply) {
        throw new NoReplyError(
          method === "tools/call"
            ? "lata didn't answer, but the call may have gone through. If you repeat it, change nothing, and above all use the same request_id if it has one. A new one could send a text twice."
            : "lata didn't answer. Try again.",
        );
      }
      if (!reply.result) throw new RefusedError("lata refused the request.");
      return reply.result;
    } finally {
      clearTimeout(timer);
      this.#waiting.delete(id);
    }
  }

  #read(chunk: Buffer): void {
    let rest = chunk;
    for (;;) {
      const end = rest.indexOf(0x0a);
      const part = end === -1 ? rest : rest.subarray(0, end);
      this.#length += part.length;
      if (this.#length > MAX_LINE_BYTES) {
        this.#giveUp();
        return;
      }
      this.#chunks.push(part);
      if (end === -1) return;
      const line = Buffer.concat(this.#chunks).toString();
      this.#chunks = [];
      this.#length = 0;
      if (!this.#handle(line)) {
        this.#giveUp();
        return;
      }
      rest = rest.subarray(end + 1);
    }
  }

  /** Returns false if the line isn't something lata would send. */
  #handle(line: string): boolean {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return false;
    }
    // lata may send notifications, which hilo has no use for.
    if (typeof message !== "object" || !message) return false;
    if (!("id" in message)) return true;
    const answer = answerSchema.safeParse(message);
    if (!answer.success) return false;
    // Nobody is waiting any more if it took too long.
    this.#waiting.get(answer.data.id)?.({ result: answer.data.result });
    return true;
  }

  #giveUp(): void {
    this.#chunks = [];
    this.#stream.destroy();
  }
}
