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
  params?: {
    name: string;
    arguments: Record<string, unknown>;
    id?: string;
    answer?: string;
    question?: string;
  };
};

type Result = object | undefined | Promise<object>;

/** How it answers a lookup, and what the user chose. Undefined is an error. */
export type Approval = {
  get: (id: string) => Result;
  answer: (id: string, answer: string) => Result;
  progress: (id: string, question: string) => Result;
};

/** What it does until a test replaces it. */
const nothingWaiting = (): Approval => ({
  get: () => ({ sealed: null }),
  answer: () => ({ result: "gone" }),
  progress: () => ({ result: "gone" }),
});

/**
 * Stands in for lata, with one tool that repeats what it is given. It never
 * answers a call with the text "never".
 */
export function serveFakeLata(
  input: Readable,
  output: Writable,
  approval = nothingWaiting(),
) {
  const seen: Request[] = [];
  createInterface({ input }).on("line", async (line) => {
    const request = JSON.parse(line) as Request;
    seen.push(request);
    if (request.id === undefined) return;
    if (request.params?.arguments?.text === "never") return;
    const { id, answer: chosen, question } = request.params ?? {};
    let result: Awaited<Result>;
    if (request.method === "approval/get") {
      result = await approval.get(String(id));
    } else if (request.method === "approval/answer") {
      result = await approval.answer(String(id), String(chosen));
    } else if (request.method === "approval/progress") {
      result = await approval.progress(String(id), String(question));
    } else result = answer(request);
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
  const approval = nothingWaiting();
  return { lata, far, approval, seen: serveFakeLata(far, far, approval) };
}
