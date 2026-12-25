import { createInterface } from "node:readline";
import {
  type Duplex,
  duplexPair,
  type Readable,
  type Writable,
} from "node:stream";
import { Lata } from "../src/front/lata.ts";

type Request = {
  id?: number;
  method: string;
  params?: { name: string; arguments: Record<string, unknown> };
};

/** Stands in for lata, with one tool that repeats what it is given. */
export function serveFakeLata(input: Readable, output: Writable) {
  const seen: Request[] = [];
  createInterface({ input }).on("line", (line) => {
    const request = JSON.parse(line) as Request;
    seen.push(request);
    if (request.id === undefined) return;
    const result = answer(request);
    output.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`,
    );
  });
  return seen;
}

function answer({ method, params }: Request): object {
  if (method === "initialize") {
    return {
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "fake-lata", version: "0" },
    };
  }
  if (method === "tools/list") {
    const properties = { text: { type: "string" } };
    const inputSchema = { type: "object", properties, required: ["text"] };
    return { tools: [{ name: "echo", description: "Repeats.", inputSchema }] };
  }
  const text = String(params?.arguments.text);
  return { content: [{ type: "text", text }] };
}

/** A Lata whose other end is in this process. */
export function pair(options?: ConstructorParameters<typeof Lata>[1]) {
  const [near, far] = duplexPair() as [Duplex, Duplex];
  return { lata: new Lata(near, options), near, far };
}

export function fakeLata() {
  const { lata, far } = pair();
  return { lata, seen: serveFakeLata(far, far) };
}
