import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { TestContext } from "node:test";
import { createApp } from "../src/front/app.ts";
import { Grants } from "../src/front/grants.ts";
import type { Translations } from "../src/front/i18n.ts";
import en from "../src/front/locales/en.json" with { type: "json" };
import { SignInFiles } from "../src/front/sign-in-files.ts";
import { fakeLata } from "./fake-lata.ts";
import { HOST, listen } from "./helpers.ts";
import { virtualPasskey } from "./virtual-passkey.ts";

export const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
export const RESOURCE = `https://${HOST}/mcp`;
export const ORIGIN = `https://${HOST}`;

/** Every translation, also one that isn't used yet. */
export const allTranslations: Translations = { en };
for (const path of globSync("src/front/locales/*.json")) {
  const name = basename(path, ".json");
  if (name === "notes" || name === "en") continue;
  allTranslations[name] = JSON.parse(readFileSync(path, "utf8"));
}

export type Answer = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  // biome-ignore lint/suspicious/noExplicitAny: tests look at many shapes.
  json: () => any;
};
export type Send = (
  path: string,
  options?: { method?: string; headers?: object; body?: string },
) => Promise<Answer>;

/** The app on a plain local server, with a clock the test controls. */
export async function startApp(
  t: TestContext,
  options: {
    claudeCode?: boolean;
    languages?: string[];
    translations?: Translations;
  } = {},
) {
  const { claudeCode = false, languages = [], translations } = options;
  const dir = mkdtempSync(join(tmpdir(), "hilo-sign-in-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const clock = { now: Date.now() };
  const now = () => clock.now;
  const files = new SignInFiles(dir, HOST, now);
  const secret = files.createClientSecret();
  const logs: string[] = [];
  const { lata, ...fake } = fakeLata();
  let port = 0;
  let lastPort = 0;
  const run = async (options: {
    claudeCode: boolean;
    recheckMs?: number;
    deliveryMs?: number;
  }): Promise<Send> => {
    const log = (message: string) => logs.push(message);
    const server = createServer(
      createApp({
        host: HOST,
        files,
        lata,
        log,
        now,
        languages,
        ...(translations && { translations }),
        ...options,
      }),
    );
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const listening = await listen(server);
    port ||= listening;
    lastPort = listening;
    return (path, { method = "GET", headers = {}, body } = {}) =>
      new Promise((resolve, reject) => {
        const outgoing = request(
          {
            port: listening,
            host: "127.0.0.1",
            path,
            method,
            agent: false,
            headers: { host: HOST, ...headers },
          },
          async (response) => {
            let text = "";
            try {
              for await (const chunk of response) text += chunk;
            } catch (error) {
              return reject(error);
            }
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
              text,
              json: () => JSON.parse(text),
            });
          },
        );
        outgoing.on("error", reject);
        outgoing.end(body);
      });
  };
  const send = await run({ claudeCode });
  return {
    dir,
    files,
    clock,
    secret,
    logs,
    lata,
    ...fake,
    run,
    send,
    port,
    lastPort: () => lastPort,
  };
}

/** The app, with an agent that already has access. */
export async function signedIn(
  t: TestContext,
  options?: Parameters<typeof startApp>[1],
) {
  const app = await startApp(t, options);
  const grants = new Grants(app.files);
  const { access } = grants.create("claude", {
    created: Date.now(),
    period: app.files.periods().grants,
  }).tokens;
  const headers = {
    authorization: `Bearer ${access}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  return { ...app, access, headers };
}

export const postJson = (send: Send, path: string, body: object) =>
  send(path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify(body),
  });

export const postForm = (
  send: Send,
  path: string,
  body: Record<string, string>,
  headers = {},
) =>
  send(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: new URLSearchParams(body).toString(),
  });

export async function enroll(send: Send, files: SignInFiles) {
  const passkey = virtualPasskey(HOST);
  const code = files.createEnrollCode();
  const started = await postJson(send, "/enroll/start", { code });
  assert.equal(started.status, 200);
  const { challenge } = started.json();
  const registration = passkey.register(challenge);
  const finished = await postJson(send, "/enroll/finish", {
    code,
    challenge,
    registration,
  });
  assert.equal(finished.status, 200, finished.text);
  return passkey;
}

export function newRequest(changes: Record<string, string> = {}) {
  const verifier = randomBytes(32).toString("base64url");
  const params = new URLSearchParams({
    response_type: "code",
    client_id: "claude",
    redirect_uri: CALLBACK,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: RESOURCE,
    state: "a state & more",
    ...changes,
  });
  return { verifier, query: params.toString() };
}

export const challengeIn = (page: string) =>
  /data-challenge="([\w-]+)"/.exec(page)?.[1] ?? "";

/** Approves a request as the page would, and returns the redirect. */
export async function approve(
  send: Send,
  passkey: ReturnType<typeof virtualPasskey>,
  query: string,
): Promise<URL> {
  const page = await send(`/authorize?${query}`);
  assert.equal(page.status, 200, page.text);
  const challenge = challengeIn(page.text);
  const answer = await postJson(send, "/approve", {
    request: query,
    challenge,
    assertion: passkey.approve(challenge),
  });
  assert.equal(answer.status, 200, answer.text);
  return new URL(answer.json().redirect);
}

export async function getCode(
  send: Send,
  passkey: ReturnType<typeof virtualPasskey>,
  changes: Record<string, string> = {},
) {
  const { verifier, query } = newRequest(changes);
  const redirect = await approve(send, passkey, query);
  return {
    grant_type: "authorization_code",
    code: redirect.searchParams.get("code") ?? "",
    redirect_uri: changes.redirect_uri ?? CALLBACK,
    code_verifier: verifier,
    client_id: changes.client_id ?? "claude",
    resource: RESOURCE,
  };
}

export const callTool = (send: Send, token: string, text = "hello") =>
  send("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "echo", arguments: { text } },
    }),
  });
