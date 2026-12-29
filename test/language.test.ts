import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { userLanguages } from "../src/mac/language.ts";
import { HOST } from "./helpers.ts";
import {
  allTranslations,
  challengeIn,
  enroll,
  newRequest,
  ORIGIN,
  type Send,
  signedIn,
  startApp,
} from "./sign-in-helpers.ts";

const { es } = allTranslations;
const translations = allTranslations;
const languages = ["es-MX", "en-US"];
/** What a browser asks for doesn't matter. */
const french = { "accept-language": "fr" };

const post = (send: Send, path: string, body: object, headers = {}) =>
  send(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      ...french,
      ...headers,
    },
    body: JSON.stringify(body),
  });

test("follows LATA_LANGUAGE, or else the Mac's languages, as lata does", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hilo-language-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "preferences.plist");
  const save = (content: string) =>
    writeFileSync(
      path,
      `<?xml version="1.0"?><plist version="1.0"><dict>${content}</dict></plist>`,
    );
  save(
    "<key>AppleLanguages</key><array><string>es-MX</string><string>en-US</string></array>",
  );
  assert.deepEqual(userLanguages("fr", path), ["fr"]);
  assert.deepEqual(userLanguages("", path), ["es-MX", "en-US"]);
  save("<key>Other</key><string>es</string>");
  assert.deepEqual(userLanguages("", path), []);
  assert.deepEqual(userLanguages("", join(dir, "missing.plist")), []);
});

test("the pages are in the user's language, whatever the browser's is", async (t) => {
  const { send, files } = await startApp(t, { languages, translations });
  const authorize = `/authorize?${newRequest().query}`;
  const expectPage = async (path: string, status: number, title?: string) => {
    const page = await send(path, { headers: french });
    assert.equal(page.status, status);
    assert.match(page.text, /<html lang="es">/);
    assert.ok(title && page.text.includes(`<h1>${title}</h1>`), title);
    return page.text;
  };
  await expectPage(authorize, 200, es?.pages?.noPasskeyTitle);
  await expectPage("/enroll", 200, es?.pages?.enrollTitle);
  const bad = `/authorize?${newRequest({ client_id: "x" }).query}`;
  const problem = await expectPage(bad, 400, es?.pages?.errorTitle);
  assert.ok(problem.includes(es?.oauth?.unknownClient ?? "?"));
  await enroll(send, files);
  await expectPage(authorize, 200, "¿Conectar Claude?");
});

test("the pages are in English if a language isn't turned on", async (t) => {
  const { en } = translations;
  const { send } = await startApp(t, { languages, translations: { en } });
  const page = await send("/enroll", { headers: french });
  assert.match(page.text, /<html lang="en">/);
  assert.match(page.text, /Add a passkey/);
});

test("the pages' script gets errors in the same language", async (t) => {
  const { send } = await startApp(t, { languages, translations });
  const code = await post(send, "/enroll/start", { code: "guess" });
  assert.equal(code.status, 400);
  assert.equal(code.json().command, "npm run access -- passkey");
  assert.match(code.json().error, /^El enlace .*npm run access -- passkey/);
  for (const [body, headers, status] of [
    [{}, {}, 400],
    [{ code: "x" }, { origin: "https://evil.example" }, 403],
  ] as const) {
    const answer = await post(send, "/enroll/start", body, headers);
    assert.equal(answer.status, status);
    assert.equal(answer.json().error, es?.app?.failed);
  }
});

test("Claude Code has a translated name only on the page", async (t) => {
  const { send, files, logs } = await startApp(t, {
    claudeCode: true,
    languages,
    translations,
  });
  const passkey = await enroll(send, files);
  const { query } = newRequest({
    client_id: "claude-code",
    redirect_uri: "http://localhost:1234/callback",
  });
  const page = await send(`/authorize?${query}`, { headers: french });
  assert.ok(page.text.includes(es?.oauth?.claudeCodeName ?? "?"));
  const challenge = challengeIn(page.text);
  const assertion = passkey.approve(challenge);
  const sent = { request: query, challenge, assertion };
  const answer = await post(send, "/approve", sent);
  assert.equal(answer.status, 200, answer.text);
  assert.ok(logs.includes("access approved for Claude Code"));
  const again = await post(send, "/approve", sent);
  assert.equal(again.json().error, es?.oauth?.expired);
});

test("agents get English, whatever the user's language is", async (t) => {
  const { send, headers } = await signedIn(t, { languages, translations });
  const repeated = await send("/token", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...french,
    },
    body: "client_id=a&client_id=b",
  });
  assert.equal(repeated.status, 400);
  assert.equal(repeated.json().error, "Repeated parameter.");
  for (const [path, options, error] of [
    ["/mcp", { headers: french }, "Sign in first."],
    [
      "/mcp",
      { headers: { ...headers, ...french, origin: ORIGIN } },
      "Not allowed from a web page.",
    ],
    ["/approval/x", { headers: french }, "Not found."],
    ["/nothing", { headers: french }, "Not found."],
    ["/enroll", { headers: { ...french, host: `x.${HOST}` } }, "Wrong host."],
  ] as const) {
    assert.equal((await send(path, options)).json().error, error);
  }
});
