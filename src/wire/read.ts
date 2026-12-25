import type { Socket } from "node:net";
import type { z } from "zod";
import { MAX_LINE_BYTES } from "./messages.ts";

/** What a parser found, and how many bytes to remove from the stream. */
export type Parsed<T> = { value: T; consumed: number };

/**
 * Reads from the start of a socket until `parse` has enough, then pauses the
 * socket with every unconsumed byte put back. `parse` returns null when it
 * needs more, and throws when the input is invalid. It gets everything received
 * so far, up to `maxBytes`. `deadline` is a time, not a duration, so that
 * several reads can share one.
 */
export function readStart<T>(
  socket: Socket,
  parse: (bytes: Buffer) => Parsed<T> | null,
  { maxBytes, deadline }: { maxBytes: number; deadline: number },
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) {
      reject(new Error("closed early"));
      return;
    }
    // Grows by doubling, because joining on every chunk would copy it all again.
    let buffer = Buffer.allocUnsafe(1024);
    let length = 0;
    const stop = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onClosed);
      socket.off("close", onClosed);
      socket.pause();
    };
    const fail = (reason: string) => {
      stop();
      reject(new Error(reason));
    };
    const onClosed = () => fail("closed early");
    const onData = (chunk: Buffer) => {
      const needed = length + chunk.length;
      if (needed > buffer.length) {
        const larger = Buffer.allocUnsafe(Math.max(needed, buffer.length * 2));
        buffer.copy(larger, 0, 0, length);
        buffer = larger;
      }
      chunk.copy(buffer, length);
      length = needed;
      let parsed: Parsed<T> | null;
      try {
        parsed = parse(buffer.subarray(0, Math.min(length, maxBytes)));
      } catch {
        return fail("invalid data");
      }
      if (!parsed) {
        if (length >= maxBytes) fail("too much data");
        return;
      }
      stop();
      const rest = buffer.subarray(parsed.consumed, length);
      if (rest.length > 0) socket.unshift(rest);
      resolve(parsed.value);
    };
    const timer = setTimeout(
      () => fail("timed out"),
      Math.max(0, deadline - Date.now()),
    );
    socket.on("data", onData);
    socket.on("end", onClosed);
    socket.on("close", onClosed);
    // An earlier readStart may have paused it.
    socket.resume();
  });
}

/** A parser for one line of JSON. */
export function jsonLine<T>(schema: z.ZodType<T>) {
  return (bytes: Buffer): Parsed<T> | null => {
    const end = bytes.indexOf(0x0a);
    if (end === -1) return null;
    if (end > MAX_LINE_BYTES) throw new Error("line too long");
    return {
      value: schema.parse(JSON.parse(bytes.toString("utf8", 0, end))),
      consumed: end + 1,
    };
  };
}

/** Handles every JSON line on a socket. Invalid input closes it. */
export function onMessages<T>(
  socket: Socket,
  schema: z.ZodType<T>,
  handle: (message: T) => void,
): void {
  const parse = jsonLine(schema);
  let bytes: Buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    bytes = Buffer.concat([bytes, chunk]);
    try {
      while (!socket.destroyed) {
        const parsed = parse(bytes);
        if (!parsed) break;
        bytes = bytes.subarray(parsed.consumed);
        handle(parsed.value);
      }
      if (bytes.length > MAX_LINE_BYTES) socket.destroy();
    } catch {
      socket.destroy();
    }
  });
  socket.resume();
}
