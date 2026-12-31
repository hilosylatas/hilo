import type {
  IncomingMessage,
  RequestListener,
  ServerResponse,
} from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { z } from "zod";
import {
  createTexts,
  TextError,
  type Texts,
  type Translations,
} from "./i18n.ts";
import { type Lata, LataError, NoReplyError, RefusedError } from "./lata.ts";
import { OAuth } from "./oauth.ts";
import {
  approvalPage,
  enrollPage,
  errorPage,
  noPasskeyPage,
  pageHeaders,
  script,
  style,
} from "./pages.ts";
import { assertionSchema, registrationSchema } from "./passkey.ts";
import type { SignInFiles } from "./sign-in-files.ts";
import { createTools } from "./tools.ts";

const MAX_SIGN_IN_BYTES = 16 * 1024;
const MAX_MCP_BYTES = 64 * 1024;
/** An answer is a few keys and signatures. */
const MAX_ANSWER_BYTES = 16 * 1024;
const RECHECK_MS = 5_000;
const APPROVAL_PATH = "/approval/";
/** Strangers can cause these, and agents need the rest of lata's places. */
const MAX_LOOKUPS = 4;
/** Apart from lookups, or those could keep the user's answer out. */
const MAX_ANSWERS = 2;
/** Apart from answers. The app asks often, and can leave some behind. */
const MAX_QUESTIONS = 2;
/** Enough for a full batch on a slow phone connection. */
const DELIVERY_MS = 60_000;

const code = z.string().max(100);
const challenge = z.string().max(200);
const approveSchema = z.strictObject({
  request: z.string().max(8192),
  challenge,
  assertion: assertionSchema,
});
const startSchema = z.strictObject({ code });
const finishSchema = z.strictObject({
  code,
  challenge,
  registration: registrationSchema,
});
/** The hash of an encrypted batch. */
const approvalId = /^[\w-]{43}$/;
const lookupSchema = z.object({
  sealed: z.base64().nullable(),
  try_again: z.boolean().optional(),
});
/** What lata did with an answer. It may add more outcomes later. */
const answerSchema = z.object({
  result: z.string(),
  count: z.number().int().optional(),
  /** Shows the page that the result came from lata, not from hilo. */
  proof: z.string().max(100).optional(),
});
/**
 * lata took the answer. That doesn't always finish it: "waiting" is a phone that
 * the user still has to confirm on the Mac.
 */
const ACCEPTED = new Set(["approved", "cancelled", "waiting"]);
/** What became of the approved texts so far. */
const progressSchema = z.discriminatedUnion("result", [
  z.object({
    result: z.literal("progress"),
    progress: z.object({
      sent: z.number().int(),
      failed: z.number().int(),
      unclear: z.number().int(),
      waiting: z.number().int(),
      is_paused: z.boolean(),
    }),
    proof: z.string().max(100),
  }),
  // Not a 404, which is what a hilo without this says.
  z.object({ result: z.literal("gone") }),
]);
const PROGRESS_PATH = "/progress";

/** An answer other than success. The message is safe to send. */
class HttpError extends Error {
  readonly status: number;
  readonly headers: Record<string, string>;

  constructor(
    status: number,
    message: string,
    headers: Record<string, string> = {},
  ) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

type Handler = (
  request: IncomingMessage,
  response: ServerResponse,
  query: string,
) => unknown;

type Route = {
  method?: "GET" | "POST";
  /**
   * Shows errors to the user, in their language: on a page, or as JSON that the
   * page's script shows.
   */
  signIn?: "page" | "script";
  /** Lets any site read the answer, including an error. */
  anySite?: boolean;
  handle: Handler;
};

/** Everything that hilo serves. */
export function createApp(options: {
  host: string;
  files: SignInFiles;
  lata: Lata;
  claudeCode: boolean;
  /** The user's, the preferred one first. */
  languages: string[];
  log: (message: string) => void;
  now?: () => number;
  recheckMs?: number;
  deliveryMs?: number;
  /** For tests. */
  translations?: Translations;
}): RequestListener {
  const { host, files, lata, log } = options;
  const { recheckMs = RECHECK_MS, deliveryMs = DELIVERY_MS } = options;
  const origin = `https://${host}`;
  const oauth = new OAuth(options);
  const texts = createTexts(options.languages, options.translations);
  const tools = createTools({ lata, log, maxBytes: MAX_MCP_BYTES });
  const metadataPath = "/.well-known/oauth-protected-resource";

  /** Reads JSON sent by hilo's own pages. */
  const readJson = async <T>(
    request: IncomingMessage,
    schema: z.ZodType<T>,
  ) => {
    // Other sites can't set these without permission, which hilo never gives.
    if (request.headers.origin !== origin) {
      throw new HttpError(403, "Wrong origin.");
    }
    requireType(request, "application/json");
    const body = await readBody(request, MAX_SIGN_IN_BYTES);
    const parsed = schema.safeParse(parseJson(body.toString()));
    if (!parsed.success) throw new HttpError(400, "Invalid request.");
    return parsed.data;
  };

  const resourceMetadata: Handler = (_, response) =>
    sendJson(response, 200, oauth.resourceMetadata);

  const serveMcp: Handler = async (request, response) => {
    // Agents call from a server or a program, so web pages aren't allowed.
    if (request.headers.origin !== undefined) {
      throw new HttpError(403, "Not allowed from a web page.");
    }
    const { authorization } = request.headers;
    const requireAccess = () => {
      if (oauth.isAuthorized(authorization)) return;
      const problem = authorization ? 'error="invalid_token", ' : "";
      throw new HttpError(401, "Sign in first.", {
        "www-authenticate": `Bearer ${problem}resource_metadata="${origin}${metadataPath}/mcp"`,
      });
    };
    requireAccess();
    const body = await readBody(request, MAX_MCP_BYTES);
    // The body can arrive much later, after the user has ended access.
    requireAccess();
    const closed = new AbortController();
    response.once("close", () => closed.abort());
    // A response can stay open for hours, and access can end before it does.
    const recheck = setInterval(() => {
      let allowed = false;
      try {
        allowed = oauth.isAuthorized(authorization);
      } catch {
        // An unreadable file must not stop hilo, or keep access open.
      }
      if (!allowed) response.destroy();
    }, recheckMs);
    response.once("close", () => clearInterval(recheck));
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      // The tools have no use for the token, so don't pass it on.
      if (name === "authorization" || value === undefined) continue;
      headers.set(name, String(value));
    }
    const method = request.method ?? "GET";
    const answer = await tools.fetch(
      new Request(oauth.resource, {
        method,
        headers,
        signal: closed.signal,
        ...(body.length > 0 && { body: new Uint8Array(body) }),
      }),
    );
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (!answer.body) return response.end();
    await pipeline(
      Readable.fromWeb(answer.body as ReadableStream<Uint8Array>),
      response,
    );
  };

  let lookups = 0;

  /**
   * Passes on texts that are waiting for approval, to a page that hilo doesn't
   * serve. They are encrypted, and hilo doesn't have the key.
   */
  const serveApproval = async (response: ServerResponse, id: string) => {
    if (!approvalId.test(id)) throw new HttpError(404, "Not found.");
    // The page must not mistake this for a batch that is gone.
    const tryAgain = () => new HttpError(503, "Try again in a minute.");
    if (lookups >= MAX_LOOKUPS) throw tryAgain();
    // A client that leaves still counts until lata answers, and a batch counts
    // until it is delivered, because it stays in memory.
    lookups += 1;
    try {
      const answer = await lata.request("approval/get", { id });
      const found = lookupSchema.safeParse(answer);
      if (!found.success || found.data.try_again) throw tryAgain();
      const { sealed } = found.data;
      if (sealed === null) throw new HttpError(404, "Not found.");
      const batch = Buffer.from(sealed, "base64");
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": batch.length,
      });
      // Otherwise a client that stops reading would keep its place.
      const signal = AbortSignal.timeout(deliveryMs);
      await pipeline(Readable.from([batch]), response, { signal });
    } catch (error) {
      throw error instanceof LataError ? tryAgain() : error;
    } finally {
      lookups -= 1;
    }
  };

  let answers = 0;

  /**
   * Passes on what the user chose on that page. hilo doesn't read it, and lata
   * trusts only what is signed or encrypted inside.
   */
  const takeAnswer = async (
    request: IncomingMessage,
    response: ServerResponse,
    id: string,
  ) => {
    if (!approvalId.test(id)) throw new HttpError(404, "Not found.");
    // A page can send this type to another site without asking first.
    requireType(request, "text/plain");
    // Before it counts, because a stranger could send it very slowly.
    const body = await readBody(request, MAX_ANSWER_BYTES);
    // Only if lata certainly didn't act on it.
    const tryAgain = () => new HttpError(503, "Try again in a minute.");
    // The texts may be approved, so the page must not say that nothing happened.
    const unknown = () => new HttpError(504, "This may have gone through.");
    if (answers >= MAX_ANSWERS) throw tryAgain();
    answers += 1;
    try {
      const answer = body.toString();
      const sent = await lata.request("approval/answer", { id, answer });
      const { data } = answerSchema.safeParse(sent);
      if (data?.result === "gone") throw new HttpError(404, "Not found.");
      if (data?.result === "refused") throw new HttpError(403, "Refused.");
      if (data?.result === "try_again") throw tryAgain();
      if (!data || !ACCEPTED.has(data.result)) throw unknown();
      sendJson(response, 200, data);
    } catch (error) {
      if (error instanceof NoReplyError) throw unknown();
      throw error instanceof LataError ? tryAgain() : error;
    } finally {
      answers -= 1;
    }
  };

  let questions = 0;

  /** Asks lata how sending goes, for the page. hilo doesn't read this either. */
  const passQuestion = async (
    request: IncomingMessage,
    response: ServerResponse,
    id: string,
  ) => {
    if (!approvalId.test(id)) throw new HttpError(404, "Not found.");
    requireType(request, "text/plain");
    const body = await readBody(request, MAX_ANSWER_BYTES);
    const tryAgain = () => new HttpError(503, "Try again in a minute.");
    if (questions >= MAX_QUESTIONS) throw tryAgain();
    questions += 1;
    try {
      const question = body.toString();
      const reply = await lata.request("approval/progress", { id, question });
      const { data } = progressSchema.safeParse(reply);
      if (!data) throw tryAgain();
      sendJson(response, 200, data);
    } catch (error) {
      if (error instanceof RefusedError) {
        throw new HttpError(501, "This needs a newer lata.");
      }
      throw error instanceof LataError ? tryAgain() : error;
    } finally {
      questions -= 1;
    }
  };

  const routes: Record<string, Route> = {
    "/mcp": { handle: serveMcp },
    [metadataPath]: { method: "GET", handle: resourceMetadata },
    [`${metadataPath}/mcp`]: { method: "GET", handle: resourceMetadata },
    "/.well-known/oauth-authorization-server": {
      method: "GET",
      handle: (_, response) => sendJson(response, 200, oauth.serverMetadata),
    },
    "/authorize": {
      method: "GET",
      signIn: "page",
      handle: (_, response, query) => {
        const result = oauth.authorize(new URLSearchParams(query));
        if ("redirect" in result) {
          response.writeHead(302, { location: result.redirect });
          return response.end();
        }
        const enrolled = files.passkeys().length > 0;
        if (!enrolled) return sendPage(response, 200, noPasskeyPage(texts));
        const { label, returnsTo, challenge } = result;
        const name = label ? texts.t(label) : result.name;
        const shown = { name, returnsTo, host, challenge };
        sendPage(response, 200, approvalPage(texts, shown));
      },
    },
    "/approve": {
      method: "POST",
      signIn: "script",
      handle: async (request, response) => {
        const sent = await readJson(request, approveSchema);
        const params = new URLSearchParams(sent.request);
        const { challenge, assertion } = sent;
        const redirect = await oauth.approve(params, challenge, assertion);
        sendJson(response, 200, { redirect });
      },
    },
    "/token": {
      method: "POST",
      handle: async (request, response) => {
        requireType(request, "application/x-www-form-urlencoded");
        const sent = await readBody(request, MAX_SIGN_IN_BYTES);
        const { authorization } = request.headers;
        const params = new URLSearchParams(sent.toString());
        const { status, body } = oauth.token(params, authorization);
        if (status === 401 && authorization) {
          response.setHeader("www-authenticate", 'Basic realm="hilo"');
        }
        sendJson(response, status, body);
      },
    },
    "/enroll": {
      method: "GET",
      signIn: "page",
      handle: (_, response) => sendPage(response, 200, enrollPage(texts)),
    },
    "/enroll/start": {
      method: "POST",
      signIn: "script",
      handle: async (request, response) => {
        const sent = await readJson(request, startSchema);
        sendJson(response, 200, oauth.startEnrolling(sent.code));
      },
    },
    "/enroll/finish": {
      method: "POST",
      signIn: "script",
      handle: async (request, response) => {
        const sent = await readJson(request, finishSchema);
        const { code, challenge, registration } = sent;
        await oauth.finishEnrolling(code, challenge, registration);
        sendJson(response, 200, {});
      },
    },
    "/sign-in.js": {
      method: "GET",
      handle: (_, response) => send(response, "text/javascript", script),
    },
    "/style.css": {
      method: "GET",
      handle: (_, response) => send(response, "text/css", style),
    },
  };

  const findRoute = (path: string, method = "GET"): Route | undefined => {
    if (path.startsWith(APPROVAL_PATH)) {
      const id = path.slice(APPROVAL_PATH.length);
      if (method === "POST" && id.endsWith(PROGRESS_PATH)) {
        const batch = id.slice(0, -PROGRESS_PATH.length);
        return {
          anySite: true,
          handle: (request, response) => passQuestion(request, response, batch),
        };
      }
      if (method === "POST") {
        return {
          anySite: true,
          handle: (request, response) => takeAnswer(request, response, id),
        };
      }
      return {
        method: "GET",
        anySite: true,
        handle: (_, response) => serveApproval(response, id),
      };
    }
    return Object.hasOwn(routes, path) ? routes[path] : undefined;
  };

  return async (request, response) => {
    let signIn: Route["signIn"];
    try {
      response.setHeader("cache-control", "no-store");
      response.setHeader("x-content-type-options", "nosniff");
      response.setHeader("referrer-policy", "no-referrer");
      const sentTo = request.headers.host?.toLowerCase();
      if (sentTo !== host && sentTo !== `${host}:443`) {
        throw new HttpError(421, "Wrong host.");
      }
      const [path = "", ...rest] = (request.url ?? "").split("?");
      const route = findRoute(path, request.method);
      if (!route) throw new HttpError(404, "Not found.");
      signIn = route.signIn;
      if (route.anySite) {
        response.setHeader("access-control-allow-origin", "*");
      }
      if (route.method && request.method !== route.method) {
        throw new HttpError(405, "Wrong method.", { allow: route.method });
      }
      await route.handle(request, response, rest.join("?"));
    } catch (error) {
      // The client left, which strangers can do as often as they like.
      if (request.errored || response.destroyed) return;
      if (response.headersSent) return response.destroy();
      const { status, message, headers } = describe(error);
      if (status === 500) {
        const name = error instanceof Error ? error.name : "unknown error";
        log(`request failed: ${name}`);
      }
      for (const [name, value] of Object.entries(headers)) {
        response.setHeader(name, value);
      }
      // The rest of the request may never have been read.
      response.setHeader("connection", "close");
      const shown = signIn ? translate(error, texts) : message;
      if (signIn === "page") {
        sendPage(response, status, errorPage(texts, shown));
      } else {
        // So that the script can make it look like one.
        const command =
          error instanceof TextError ? error.values.command : undefined;
        sendJson(response, status, { error: shown, command });
      }
    } finally {
      request.resume();
    }
  };
}

function describe(error: unknown) {
  if (error instanceof HttpError) return error;
  const headers: Record<string, string> = {};
  if (error instanceof TextError) {
    return { status: 400, message: error.message, headers };
  }
  return { status: 500, message: "Something went wrong.", headers };
}

/** Only the pages' own errors have a translation. The rest are for programs. */
const translate = (error: unknown, { t }: Texts) =>
  error instanceof TextError ? t(error.key, error.values) : t("app.failed");

function requireType(request: IncomingMessage, type: string): void {
  const sent = request.headers["content-type"]?.split(";")[0]?.trim();
  if (sent?.toLowerCase() !== type) {
    throw new HttpError(415, `Send ${type}.`);
  }
}

async function readBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  // Otherwise stopping early would close the connection before the answer.
  const body = request.iterator({ destroyOnReturn: false });
  for await (const chunk of body as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > maxBytes) throw new HttpError(413, "Too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function send(response: ServerResponse, type: string, body: string): void {
  response.writeHead(200, { "content-type": `${type}; charset=utf-8` });
  response.end(body);
}

function sendPage(response: ServerResponse, status: number, body: string) {
  response.writeHead(status, pageHeaders);
  response.end(body);
}

function sendJson(response: ServerResponse, status: number, body: object) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}
