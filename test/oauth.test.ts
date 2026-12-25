import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { HOST } from "./helpers.ts";
import {
  approve,
  CALLBACK,
  callTool,
  challengeIn,
  enroll,
  getCode,
  newRequest,
  ORIGIN,
  postForm,
  postJson,
  RESOURCE,
  type Send,
  startApp,
} from "./sign-in-helpers.ts";
import { virtualPasskey } from "./virtual-passkey.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LOOPBACK = {
  client_id: "claude-code",
  redirect_uri: "http://localhost:3118/callback",
};

const refresh = (send: Send, secret: string, token: string) =>
  postForm(send, "/token", {
    grant_type: "refresh_token",
    refresh_token: token,
    client_id: "claude",
    client_secret: secret,
  });

test("signs in with a passkey and calls a tool", async (t) => {
  const { send, files, secret, logs } = await startApp(t);
  const passkey = await enroll(send, files);
  const { verifier, query } = newRequest();
  const redirect = await approve(send, passkey, query);
  assert.equal(redirect.origin + redirect.pathname, CALLBACK);
  assert.equal(redirect.searchParams.get("state"), "a state & more");
  assert.equal(redirect.searchParams.get("iss"), ORIGIN);
  const code = redirect.searchParams.get("code") ?? "";
  const answer = await postForm(send, "/token", {
    grant_type: "authorization_code",
    code,
    redirect_uri: CALLBACK,
    code_verifier: verifier,
    client_id: "claude",
    client_secret: secret,
    resource: RESOURCE,
  });
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.headers["cache-control"], "no-store");
  const tokens = answer.json();
  assert.equal(tokens.token_type, "Bearer");
  const called = await callTool(send, tokens.access_token, "hola");
  assert.equal(called.status, 200, called.text);
  assert.match(called.text, /hola/);

  const secrets = [code, verifier, secret, ...Object.values(tokens), "hola"];
  for (const value of secrets.filter((item) => typeof item === "string")) {
    if (value !== "Bearer") assert.ok(!logs.join("\n").includes(value));
  }
});

test("metadata describes only what is supported", async (t) => {
  const { send, run } = await startApp(t);
  const resource = await send("/.well-known/oauth-protected-resource/mcp");
  assert.equal(resource.json().resource, RESOURCE);
  assert.deepEqual(resource.json().authorization_servers, [ORIGIN]);
  const path = "/.well-known/oauth-authorization-server";
  const server = (await send(path)).json();
  assert.equal(server.issuer, ORIGIN);
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
  const methods = "token_endpoint_auth_methods_supported";
  assert.ok(!server[methods].includes("none"));
  const withClaudeCode = await run({ claudeCode: true });
  assert.ok((await withClaudeCode(path)).json()[methods].includes("none"));
});

test("never redirects for an unknown client or callback", async (t) => {
  const { send, files, run } = await startApp(t);
  await enroll(send, files);
  const claudeCode = await run({ claudeCode: true });
  const cases: [Send, Record<string, string>][] = [
    [send, { client_id: "other" }],
    [send, LOOPBACK],
    [send, { redirect_uri: "https://evil.example/callback" }],
    [send, { redirect_uri: `${CALLBACK}/` }],
    [send, { redirect_uri: `${CALLBACK}?x=1` }],
    [send, { redirect_uri: "http://localhost:3118/callback" }],
    [claudeCode, { client_id: "claude-code" }],
    ...[
      "http://localhost.evil.example:1/callback",
      "http://localhost:3118/callback/",
      "http://localhost:3118/other",
      "http://localhost:99999/callback",
      "http://a@localhost:3118/callback",
      "https://localhost:3118/callback",
      "http://localhost:3118/callback\n",
    ].map((redirect_uri): [Send, Record<string, string>] => [
      claudeCode,
      { client_id: "claude-code", redirect_uri },
    ]),
  ];
  for (const [to, changes] of cases) {
    const answer = await to(`/authorize?${newRequest(changes).query}`);
    assert.equal(answer.status, 400, JSON.stringify(changes));
    assert.equal(answer.headers.location, undefined);
  }
});

test("reports other mistakes to the client", async (t) => {
  const { send } = await startApp(t);
  const cases: [Record<string, string>, string][] = [
    [{ code_challenge_method: "plain" }, "invalid_request"],
    [{ code_challenge: "short" }, "invalid_request"],
    [{ response_type: "token" }, "invalid_request"],
    [{ resource: "https://other.example/mcp" }, "invalid_target"],
    [{ resource: ORIGIN }, "invalid_target"],
  ];
  for (const [changes, error] of cases) {
    const answer = await send(`/authorize?${newRequest(changes).query}`);
    assert.equal(answer.status, 302);
    const to = new URL(String(answer.headers.location));
    assert.equal(to.origin + to.pathname, CALLBACK);
    assert.equal(to.searchParams.get("error"), error);
    assert.equal(to.searchParams.get("iss"), ORIGIN);
  }
  const repeated = await send(`/authorize?${newRequest().query}&state=2`);
  assert.equal(repeated.status, 400);
});

test("an approval works once, for its own request, for five minutes", async (t) => {
  const { send, files, clock } = await startApp(t);
  const passkey = await enroll(send, files);
  const { query } = newRequest();
  const newChallenge = async () =>
    challengeIn((await send(`/authorize?${query}`)).text);
  const finish = (challenge: string, request = query, key = passkey) =>
    postJson(send, "/approve", {
      request,
      challenge,
      assertion: key.approve(challenge),
    });
  const challenge = await newChallenge();
  assert.equal((await finish(challenge, newRequest().query)).status, 400);
  const stranger = virtualPasskey(HOST);
  assert.equal((await finish(challenge, query, stranger)).status, 400);
  const forged = Buffer.from(challenge, "base64url");
  forged.writeUInt8(forged.readUInt8(0) ^ 1, 0);
  assert.equal((await finish(forged.toString("base64url"))).status, 400);
  assert.equal((await finish(challenge)).status, 200);
  assert.equal((await finish(challenge)).status, 400);
  const late = await newChallenge();
  clock.now += 5 * MINUTE;
  assert.equal((await finish(late)).status, 400);
});

test("two copies of an approval at the same moment give one code", async (t) => {
  const { send, files } = await startApp(t);
  const passkey = await enroll(send, files);
  const { query } = newRequest();
  const challenge = challengeIn((await send(`/authorize?${query}`)).text);
  const body = {
    request: query,
    challenge,
    assertion: passkey.approve(challenge),
  };
  const answers = await Promise.all(
    Array.from({ length: 8 }, () => postJson(send, "/approve", body)),
  );
  const statuses = answers.map(({ status }) => status).sort();
  assert.deepEqual(statuses, [200, ...Array(7).fill(400)]);
});

test("an enrollment link adds one passkey, even if used twice at once", async (t) => {
  const { send, files } = await startApp(t);
  const code = files.createEnrollCode();
  const { challenge } = (
    await postJson(send, "/enroll/start", { code })
  ).json();
  const answers = await Promise.all(
    Array.from({ length: 8 }, () =>
      postJson(send, "/enroll/finish", {
        code,
        challenge,
        registration: virtualPasskey(HOST).register(challenge),
      }),
    ),
  );
  assert.equal(answers.filter(({ status }) => status === 200).length, 1);
  assert.equal(files.passkeys().length, 1);
});

test("approvals are accepted only from hilo's own page", async (t) => {
  const { send, files } = await startApp(t);
  const passkey = await enroll(send, files);
  const { query } = newRequest();
  const challenge = challengeIn((await send(`/authorize?${query}`)).text);
  const body = JSON.stringify({
    request: query,
    challenge,
    assertion: passkey.approve(challenge),
  });
  const json = { "content-type": "application/json" };
  for (const [headers, status] of [
    [{ ...json, origin: "https://evil.example" }, 403],
    [json, 403],
    [{ "content-type": "text/plain", origin: ORIGIN }, 415],
  ] as const) {
    const sent = await send("/approve", { method: "POST", headers, body });
    assert.equal(sent.status, status);
  }
});

test("an enrollment link works once, for ten minutes", async (t) => {
  const { send, files, clock } = await startApp(t);
  assert.match(
    (await send(`/authorize?${newRequest().query}`)).text,
    /Add a passkey first/,
  );
  const start = (code: string) => postJson(send, "/enroll/start", { code });
  assert.equal((await start("guess")).status, 400);
  const code = files.createEnrollCode();
  const { challenge } = (await start(code)).json();
  const finish = () =>
    postJson(send, "/enroll/finish", {
      code,
      challenge,
      registration: virtualPasskey(HOST).register(challenge),
    });
  assert.equal((await finish()).status, 200);
  assert.equal((await finish()).status, 400);
  assert.equal(files.passkeys().length, 1);
  const late = files.createEnrollCode();
  clock.now += 10 * MINUTE;
  assert.equal((await start(late)).status, 400);
});

test("a code needs the secret, the verifier and the same callback", async (t) => {
  const { send, files, secret, clock } = await startApp(t);
  const passkey = await enroll(send, files);
  const attempt = async (changes: Record<string, string>, headers = {}) => {
    const body = { ...(await getCode(send, passkey)), client_secret: secret };
    return postForm(send, "/token", { ...body, ...changes }, headers);
  };
  const expectError = async (
    changes: Record<string, string>,
    status: number,
    error: string,
  ) => {
    const answer = await attempt(changes);
    assert.equal(answer.status, status);
    assert.equal(answer.json().error, error);
  };
  await expectError({ client_secret: "" }, 401, "invalid_client");
  await expectError({ client_secret: "wrong" }, 401, "invalid_client");
  await expectError({ client_id: "other" }, 401, "invalid_client");
  await expectError({ client_id: "claude-code" }, 401, "invalid_client");
  await expectError({ code_verifier: "a".repeat(43) }, 400, "invalid_grant");
  await expectError({ code_verifier: "" }, 400, "invalid_grant");
  await expectError({ redirect_uri: ORIGIN }, 400, "invalid_grant");
  await expectError({ code: "wrong" }, 400, "invalid_grant");
  await expectError({ resource: ORIGIN }, 400, "invalid_target");
  await expectError({ grant_type: "password" }, 400, "unsupported_grant_type");
  assert.equal((await attempt({})).status, 200);

  const body = await getCode(send, passkey);
  clock.now += MINUTE;
  const late = await postForm(send, "/token", {
    ...body,
    client_secret: secret,
  });
  assert.equal(late.json().error, "invalid_grant");
});

test("accepts the secret in a Basic header", async (t) => {
  const { send, files, secret } = await startApp(t);
  const passkey = await enroll(send, files);
  const basic = (text: string) => ({
    authorization: `Basic ${Buffer.from(text).toString("base64")}`,
  });
  const attempt = async (headers: object, extra = {}) =>
    postForm(
      send,
      "/token",
      { ...(await getCode(send, passkey)), ...extra },
      headers,
    );
  assert.equal((await attempt(basic(`claude:${secret}`))).status, 200);
  const wrong = await attempt(basic("claude:wrong"));
  assert.equal(wrong.status, 401);
  assert.match(String(wrong.headers["www-authenticate"]), /^Basic/);
  assert.equal((await attempt(basic(secret))).status, 401);
  const both = await attempt(basic(`claude:${secret}`), {
    client_secret: secret,
  });
  assert.equal(both.status, 401);
});

test("using a code twice ends the access it gave", async (t) => {
  const { send, files, secret } = await startApp(t);
  const passkey = await enroll(send, files);
  const body = { ...(await getCode(send, passkey)), client_secret: secret };
  const { access_token } = (await postForm(send, "/token", body)).json();
  assert.equal((await callTool(send, access_token)).status, 200);
  assert.equal((await postForm(send, "/token", body)).status, 400);
  assert.equal((await callTool(send, access_token)).status, 401);
});

test("refresh tokens rotate, allow a retry, and detect reuse", async (t) => {
  const { send, run, files, secret, clock } = await startApp(t);
  const passkey = await enroll(send, files);
  const body = { ...(await getCode(send, passkey)), client_secret: secret };
  const first = (await postForm(send, "/token", body)).json();
  clock.now += HOUR;
  assert.equal((await callTool(send, first.access_token)).status, 401);

  const second = (await refresh(send, secret, first.refresh_token)).json();
  assert.notEqual(second.refresh_token, first.refresh_token);
  // The answer got lost, and hilo restarted before Claude tried again.
  const restarted = await run({ claudeCode: false });
  const retry = (await refresh(restarted, secret, first.refresh_token)).json();
  assert.equal(retry.refresh_token, second.refresh_token);
  for (const { access_token } of [second, retry]) {
    assert.equal((await callTool(restarted, access_token)).status, 200);
  }

  clock.now += MINUTE;
  const reused = await refresh(send, secret, first.refresh_token);
  assert.equal(reused.json().error, "invalid_grant");
  assert.equal((await callTool(send, retry.access_token)).status, 401);
  assert.equal((await refresh(send, secret, second.refresh_token)).status, 400);
});

test("access ends when unused for 30 days, or when revoked", async (t) => {
  const { send, files, secret, clock } = await startApp(t);
  const passkey = await enroll(send, files);
  const signIn = async () => {
    const body = { ...(await getCode(send, passkey)), client_secret: secret };
    return (await postForm(send, "/token", body)).json();
  };
  let tokens = await signIn();
  for (let i = 0; i < 3; i++) {
    clock.now += 29 * DAY;
    const answer = await refresh(send, secret, tokens.refresh_token);
    assert.equal(answer.status, 200);
    tokens = answer.json();
  }
  clock.now += 30 * DAY;
  assert.equal((await refresh(send, secret, tokens.refresh_token)).status, 400);

  tokens = await signIn();
  assert.equal((await callTool(send, tokens.access_token)).status, 200);
  files.revokeGrants();
  assert.equal((await callTool(send, tokens.access_token)).status, 401);
  assert.equal((await refresh(send, secret, tokens.refresh_token)).status, 400);
});

test("ending access also covers an approval not used yet", async (t) => {
  const { send, files, secret, clock } = await startApp(t);
  const passkey = await enroll(send, files);
  const body = { ...(await getCode(send, passkey)), client_secret: secret };
  clock.now += 1;
  files.revokeGrants();
  const answer = await postForm(send, "/token", body);
  assert.equal(answer.json().error, "invalid_grant");
});

test("saving at the same moment can't undo ending access", async (t) => {
  const { send, files, secret } = await startApp(t);
  const passkey = await enroll(send, files);
  const body = { ...(await getCode(send, passkey)), client_secret: secret };
  const { access_token } = (await postForm(send, "/token", body)).json();
  const saved = readFileSync(files.grantsPath, "utf8");
  files.revokeGrants();
  files.forgetPasskeys();
  writeFileSync(files.grantsPath, saved);
  assert.equal((await callTool(send, access_token)).status, 401);
  assert.deepEqual(files.passkeys(), []);
});

test("an error page doesn't repeat what a link says", async (t) => {
  const { send } = await startApp(t);
  const extra = "&Call+555+0100=1&Call+555+0100=2";
  const page = await send(`/authorize?${newRequest().query}${extra}`);
  assert.equal(page.status, 400);
  assert.ok(!page.text.includes("555"));
});

test("another agent signs in with its own secret and callback", async (t) => {
  const { send, files, secret } = await startApp(t);
  const passkey = await enroll(send, files);
  const callback = "https://agent.example/callback?from=hilo";
  const mine = files.addAgent("My agent", callback);
  const other = files.addAgent("Other", "https://other.example/callback");
  const changes = { client_id: mine.id, redirect_uri: callback };

  const page = await send(`/authorize?${newRequest(changes).query}`);
  assert.match(page.text, /Connect My agent\?/);
  assert.match(page.text, /agent\.example/);
  for (const redirect_uri of [CALLBACK, "https://agent.example/callback"]) {
    const { query } = newRequest({ ...changes, redirect_uri });
    assert.equal((await send(`/authorize?${query}`)).status, 400);
  }

  const exchange = async (client_secret: string) =>
    postForm(send, "/token", {
      ...(await getCode(send, passkey, changes)),
      client_secret,
    });
  for (const wrong of [secret, other.secret, ""]) {
    assert.equal((await exchange(wrong)).status, 401);
  }
  const { access_token, refresh_token } = (await exchange(mine.secret)).json();
  assert.equal((await callTool(send, access_token)).status, 200);
  // Agents can't use each other's tokens.
  assert.equal((await refresh(send, secret, refresh_token)).status, 400);

  assert.ok(files.removeAgent(mine.id));
  assert.equal((await callTool(send, access_token)).status, 401);
  const removed = await postForm(send, "/token", {
    grant_type: "refresh_token",
    refresh_token,
    client_id: mine.id,
    client_secret: mine.secret,
  });
  assert.equal(removed.status, 401);
  assert.equal(files.agents().length, 1);
});

test("removing an agent also covers an approval not used yet", async (t) => {
  const { send, files } = await startApp(t);
  const passkey = await enroll(send, files);
  const redirect_uri = "https://agent.example/callback";
  const { id, secret } = files.addAgent("My agent", redirect_uri);
  const body = await getCode(send, passkey, { client_id: id, redirect_uri });
  files.removeAgent(id);
  const sent = { ...body, client_secret: secret };
  assert.equal((await postForm(send, "/token", sent)).status, 401);
});

test("refuses agents with an unsafe name or callback", async (t) => {
  const { files } = await startApp(t);
  const good = "https://agent.example/callback";
  files.addAgent("L'agent (n. 1)", good);
  files.addAgent("Local", "http://localhost:8080/callback");
  for (const callback of [
    "",
    "agent.example/callback",
    "http://agent.example/callback",
    "javascript:alert(1)",
    "myapp://callback",
    "https://agent.example/callback#part",
    "https://agent.example/callback#",
    "https://user@agent.example/callback",
    "https://agent.example/a/../callback",
    "HTTPS://agent.example/callback",
    " https://agent.example/callback",
    "http://localhost.evil.example/callback",
  ]) {
    assert.throws(() => files.addAgent("Agent", callback), callback);
  }
  for (const name of [
    "",
    " ",
    "<b>Agent</b>",
    "a\nb",
    "a".repeat(61),
    "claude",
    "Claude Code, on this computer",
    // A Cyrillic letter, then an invisible one.
    "Cl\u{430}ude",
    "\u{3164}",
    "local",
  ]) {
    assert.throws(() => files.addAgent(name, good), name);
  }
  assert.equal(files.agents().length, 2);
});

test("damaged files refuse access and don't repeat what they hold", async (t) => {
  const { dir, send, files, secret } = await startApp(t);
  const passkey = await enroll(send, files);
  const body = { ...(await getCode(send, passkey)), client_secret: secret };
  const { access_token } = (await postForm(send, "/token", body)).json();
  const folder = join(dir, "sign-in", HOST);
  // An empty record of what has ended must not mean that nothing has.
  writeFileSync(join(folder, "periods.json"), "");
  assert.equal((await callTool(send, access_token)).status, 500);
  const agent = { id: "\x1b[2J", name: "Agent", callback: CALLBACK };
  for (const content of ["\x1b[2J", JSON.stringify([agent])]) {
    writeFileSync(join(folder, "agents.json"), content);
    assert.throws(() => files.agents(), {
      message: "One of hilo's sign-in files is damaged.",
    });
  }
});

test("a wrong clock can't stop a reset or what comes after it", async (t) => {
  const { send, files, secret, clock } = await startApp(t);
  const signIn = async () => {
    const body = await getCode(send, await enroll(send, files));
    const sent = { ...body, client_secret: secret };
    return (await postForm(send, "/token", sent)).json().access_token;
  };
  const before = await signIn();
  // The clock was an hour fast during the reset, and is then put right.
  clock.now += HOUR;
  files.revokeGrants();
  files.forgetPasskeys();
  clock.now -= HOUR;
  assert.equal((await callTool(send, before)).status, 401);
  assert.equal((await callTool(send, await signIn())).status, 200);
  // The other way around: a slow clock still ends everything.
  clock.now -= HOUR;
  const { grants } = files.periods();
  files.revokeGrants();
  files.forgetPasskeys();
  assert.notEqual(files.periods().grants, grants);
  assert.equal(files.passkeys().length, 0);
});

test("passkeys and access from before periods still count", async (t) => {
  const { dir, send, files, secret } = await startApp(t);
  const passkey = await enroll(send, files);
  const body = { ...(await getCode(send, passkey)), client_secret: secret };
  const { access_token } = (await postForm(send, "/token", body)).json();
  for (const name of ["passkeys.json", "grants.json"]) {
    const path = join(dir, "sign-in", HOST, name);
    const items = JSON.parse(readFileSync(path, "utf8"));
    for (const item of items) delete item.period;
    writeFileSync(path, JSON.stringify(items));
  }
  assert.equal(files.passkeys().length, 1);
  assert.equal((await callTool(send, access_token)).status, 200);
  files.revokeGrants();
  assert.equal((await callTool(send, access_token)).status, 401);
});

test("Claude Code works only while it is turned on", async (t) => {
  const { dir, send, run, files, secret } = await startApp(t, {
    claudeCode: true,
  });
  const passkey = await enroll(send, files);
  const body = await getCode(send, passkey, LOOPBACK);
  const { access_token, refresh_token } = (
    await postForm(send, "/token", body)
  ).json();
  assert.equal((await callTool(send, access_token)).status, 200);
  // One client can't use another's token.
  assert.equal((await refresh(send, secret, refresh_token)).status, 400);

  // Even if another file can't be read when it is turned off.
  const agentsPath = join(dir, "sign-in", HOST, "agents.json");
  writeFileSync(agentsPath, "damaged");
  const turnedOff = await run({ claudeCode: false });
  rmSync(agentsPath);
  assert.equal((await callTool(turnedOff, access_token)).status, 401);
  const refused = await postForm(turnedOff, "/token", {
    grant_type: "refresh_token",
    refresh_token,
    client_id: "claude-code",
  });
  assert.equal(refused.json().error, "invalid_client");

  // Turning it on again doesn't bring back the old access.
  const turnedOn = await run({ claudeCode: true });
  assert.equal((await callTool(turnedOn, access_token)).status, 401);
});
