import { z } from "zod";

// See docs/protocol.md.

export const VERSION = 1;
export const MAX_LINE_BYTES = 4096;
export const PING_INTERVAL_MS = 20_000;
export const SILENCE_LIMIT_MS = 60_000;

const errorCode = z.enum(["unauthorized", "unsupported_version", "replaced"]);
export type ErrorCode = z.infer<typeof errorCode>;

/** The first line on any connection from a Mac. */
export const firstMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    v: z.number(),
    host: z.string().max(253),
    key: z.string().max(200),
  }),
  z.object({
    type: z.literal("stream"),
    v: z.number(),
    id: z.string().max(100),
  }),
]);

export const macMessage = z.object({ type: z.literal("pong") });

export const relayMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }),
  z.object({ type: z.literal("error"), code: errorCode }),
  z.object({
    type: z.literal("open"),
    id: z.string().max(100),
    ip: z.string().max(64),
  }),
  z.object({ type: z.literal("ping") }),
]);

export type Message =
  | z.infer<typeof firstMessage>
  | z.infer<typeof macMessage>
  | z.infer<typeof relayMessage>;

export function encode(message: Message): string {
  return `${JSON.stringify(message)}\n`;
}
