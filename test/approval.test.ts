import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { type IncomingMessage, request } from "node:http";
import { connect } from "node:net";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { HOST, until } from "./helpers.ts";
import {
  type Answer,
  callTool,
  signedIn,
  startApp,
} from "./sign-in-helpers.ts";

/** Stands in for an encrypted batch, which looks random to hilo. */
function newBatch(size = 300_000) {
  const sealed = randomBytes(size);
  const id = createHash("sha256").update(sealed).digest("base64url");
  return { sealed, id };
}

const { id: ID } = newBatch(100);

const openToAnySite = ({ headers }: Answer) =>
  headers["access-control-allow-origin"] === "*";

type App = Awaited<ReturnType<typeof startApp>>;
const lookupsSeen = ({ seen }: App) =>
  seen.filter(({ method }) => method === "approval/get").length;

test("passes on an encrypted batch unchanged, without a sign-in", async (t) => {
  const { port, send, approval, logs } = await startApp(t);
  const { sealed, id } = newBatch();
  approval.get = (asked) => ({
    sealed: asked === id ? sealed.toString("base64") : null,
  });
  // The other tests read answers as text, which would change these bytes.
  const answer = await new Promise<IncomingMessage>((resolve, reject) => {
    const path = `/approval/${id}`;
    request({ port, host: "127.0.0.1", path, headers: { host: HOST } })
      .on("response", resolve)
      .on("error", reject)
      .end();
  });
  assert.equal(answer.statusCode, 200);
  assert.ok(sealed.equals(await buffer(answer)));
  const { headers } = answer;
  assert.equal(headers["content-type"], "application/octet-stream");
  assert.equal(headers["access-control-allow-origin"], "*");
  assert.equal(headers["cache-control"], "no-store");
  assert.equal((await send(`/approval/${ID}`)).status, 404);
  assert.deepEqual(logs, []);
});

test("a malformed ID never reaches lata", async (t) => {
  const app = await startApp(t);
  for (const id of [
    "",
    ID.slice(1),
    `${ID}A`,
    `${ID.slice(1)}.`,
    `${ID.slice(3)}%41`,
    `${ID}/`,
    `${ID}%0A`,
  ]) {
    const answer = await app.send(`/approval/${id}`);
    assert.equal(answer.status, 404, id);
    assert.ok(openToAnySite(answer));
  }
  assert.equal(lookupsSeen(app), 0);
});

test("a problem with lata never looks like a missing batch", async (t) => {
  const { send, approval, far, logs } = await startApp(t);
  const isTryAgain = async () => {
    const answer = await send(`/approval/${ID}`);
    assert.equal(answer.status, 503);
    assert.ok(openToAnySite(answer));
  };
  for (const result of [
    { sealed: null, try_again: true },
    // An error, which is also how an older lata answers.
    undefined,
    {},
    { sealed: 1 },
    { sealed: "not base64!" },
  ]) {
    approval.get = () => result;
    await isTryAgain();
  }
  far.destroy();
  await isTryAgain();
  assert.deepEqual(logs, []);
});

test("lookups can't use up the places that agents need", async (t) => {
  const app = await signedIn(t);
  const { send, port, approval, access } = app;
  const held = Promise.withResolvers<object>();
  approval.get = () => held.promise;
  const waiting = Array.from({ length: 3 }, () => send(`/approval/${ID}`));
  const leaving = connect(port, "127.0.0.1");
  leaving.write(`GET /approval/${ID} HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`);
  await until(() => lookupsSeen(app) === 4);
  // Otherwise strangers could get more places by leaving.
  leaving.destroy();
  await sleep(50);
  const refused = await send(`/approval/${ID}`);
  assert.equal(refused.status, 503);
  assert.ok(openToAnySite(refused));
  assert.equal(lookupsSeen(app), 4);
  assert.match((await callTool(send, access, "hola")).text, /hola/);

  held.resolve({ sealed: null });
  for (const { status } of await Promise.all(waiting)) {
    assert.equal(status, 404);
  }
  assert.equal((await send(`/approval/${ID}`)).status, 404);
  assert.equal(lookupsSeen(app), 5);
});

test("clients that stop reading can't pile up batches in memory", async (t) => {
  const app = await startApp(t);
  const { approval, logs } = app;
  // Far more than the system's own buffers take in.
  const { sealed, id } = newBatch(10_000_000);
  approval.get = (asked) => ({
    sealed: asked === id ? sealed.toString("base64") : null,
  });
  const send = await app.run({ claudeCode: false, deliveryMs: 1_000 });
  const stalled = Array.from({ length: 4 }, () => {
    const socket = connect(app.lastPort(), "127.0.0.1").pause();
    socket.on("error", () => {});
    t.after(() => socket.destroy());
    socket.write(`GET /approval/${id} HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`);
    return socket;
  });
  await until(() => lookupsSeen(app) === stalled.length);
  await sleep(300);
  assert.equal((await send(`/approval/${id}`)).status, 503);
  assert.equal(lookupsSeen(app), stalled.length);
  // Once their time is up, others can use their places.
  await sleep(1_500);
  assert.equal((await send(`/approval/${ID}`)).status, 404);
  for (const socket of stalled) {
    let received = 0;
    socket.on("data", (chunk) => {
      received += chunk.length;
    });
    socket.resume();
    await until(() => socket.closed);
    assert.ok(received < sealed.length);
  }
  assert.deepEqual(logs, []);
});

/** Like the page, which is on another site. */
const post = (body: string, type = "text/plain;charset=UTF-8") => ({
  method: "POST",
  headers: { "content-type": type, origin: "https://page.example.com" },
  body,
});

const PROGRESS = {
  sent: 1,
  failed: 0,
  unclear: 0,
  waiting: 1,
  is_paused: false,
};

test("passes on the user's answer unread, and says what lata did", async (t) => {
  const app = await startApp(t);
  const { send, approval, logs } = app;
  const received: string[][] = [];
  let result: object | undefined;
  approval.answer = (...sent) => {
    received.push(sent);
    return result;
  };
  const text = 'anything "at all" 👋';
  for (const [answer, status, body] of [
    [
      { result: "approved", count: 2, proof: "abc", more: 1 },
      200,
      { result: "approved", count: 2, proof: "abc" },
    ],
    [{ result: "cancelled", count: 1 }, 200, { result: "cancelled", count: 1 }],
    [{ result: "waiting" }, 200, { result: "waiting" }],
    [{ result: "refused" }, 403, null],
    [{ result: "gone" }, 404, null],
    [{ result: "try_again" }, 503, null],
    [{ result: "new" }, 504, null],
    [{}, 504, null],
    // An error, which is also how an older lata answers.
    [undefined, 503, null],
  ] as const) {
    result = answer;
    const sent = await send(`/approval/${ID}`, post(text));
    assert.equal(sent.status, status);
    assert.ok(openToAnySite(sent));
    if (body) assert.deepEqual(JSON.parse(sent.text), body);
  }
  assert.ok(received.every(([id, answer]) => id === ID && answer === text));
  app.far.destroy();
  assert.equal((await send(`/approval/${ID}`, post(text))).status, 503);
  assert.deepEqual(logs, []);
});

test("says so if an answer may have gone through", async (t) => {
  const { send, approval, seen, far } = await startApp(t);
  // lata gets it, but stops before it replies.
  approval.answer = () => {
    far.destroy();
    return new Promise(() => {});
  };
  const lost = await send(`/approval/${ID}`, post("x"));
  assert.equal(lost.status, 504);
  assert.ok(openToAnySite(lost));
  assert.equal(seen.length, 1);
  // This one certainly never left.
  assert.equal((await send(`/approval/${ID}`, post("x"))).status, 503);
  assert.equal(seen.length, 1);
});

test("passes on questions about sending, and lata's reply", async (t) => {
  const { send, approval, far } = await startApp(t);
  const path = `/approval/${ID}/progress`;
  const progress = { ...PROGRESS, more: 1 };
  let result: object | undefined;
  approval.progress = (id, question) => {
    assert.equal(id, ID);
    assert.equal(question, "anything");
    return result;
  };
  const reply = { result: "progress", progress: PROGRESS, proof: "abc" };
  for (const [lata, status, body] of [
    [{ ...reply, progress }, 200, reply],
    [{ result: "gone" }, 200, { result: "gone" }],
    [{ result: "refused" }, 503, null],
    [{ result: "try_again" }, 503, null],
    [{ result: "progress" }, 503, null],
    // An error, which is how a lata without this answers.
    [undefined, 501, null],
  ] as const) {
    result = lata;
    const sent = await send(path, post("anything"));
    assert.equal(sent.status, status);
    assert.ok(openToAnySite(sent));
    if (body) assert.deepEqual(JSON.parse(sent.text), body);
  }
  assert.equal((await send(path)).status, 404);
  assert.equal((await send("/approval/short/progress", post("x"))).status, 404);
  far.destroy();
  assert.equal((await send(path, post("anything"))).status, 503);
});

test("questions left behind don't keep the user's answer out", async (t) => {
  const { send, approval, seen } = await startApp(t);
  const held = Promise.withResolvers<object>();
  approval.progress = () => held.promise;
  approval.answer = () => ({ result: "approved", count: 1 });
  const path = `/approval/${ID}/progress`;
  const waiting = [1, 2].map(() => send(path, post("x")));
  await until(() => seen.length === 2);
  assert.equal((await send(path, post("x"))).status, 503);
  assert.equal((await send(`/approval/${ID}`, post("x"))).status, 200);
  held.resolve({ result: "gone" });
  await Promise.all(waiting);
});

test("refuses answers that can't be real before they reach lata", async (t) => {
  const { send, seen } = await startApp(t);
  const path = `/approval/${ID}`;
  assert.equal((await send("/approval/short", post("x"))).status, 404);
  assert.equal((await send(path, post("{}", "application/json"))).status, 415);
  const large = await send(path, post("x".repeat(16 * 1024 + 1)));
  assert.equal(large.status, 413);
  assert.deepEqual(seen, []);
});

test("neither lookups nor slow strangers keep the user's answer out", async (t) => {
  const app = await startApp(t);
  const { send, port, approval, seen } = app;
  const held = Promise.withResolvers<object>();
  approval.get = () => held.promise;
  const lookups = Array.from({ length: 4 }, () => send(`/approval/${ID}`));
  await until(() => lookupsSeen(app) === 4);
  for (let i = 0; i < 5; i++) {
    const slow = connect(port, "127.0.0.1");
    slow.on("error", () => {});
    t.after(() => slow.destroy());
    slow.write(
      `POST /approval/${ID} HTTP/1.1\r\nHost: ${HOST}\r\nContent-Type: text/plain\r\nContent-Length: 100\r\n\r\nx`,
    );
  }
  await sleep(50);
  approval.answer = () => ({ result: "approved", count: 1 });
  assert.equal((await send(`/approval/${ID}`, post("x"))).status, 200);

  const answered = Promise.withResolvers<object>();
  approval.answer = () => answered.promise;
  const waiting = [1, 2].map(() => send(`/approval/${ID}`, post("x")));
  const sent = () =>
    seen.filter(({ method }) => method === "approval/answer").length;
  await until(() => sent() === 3);
  assert.equal((await send(`/approval/${ID}`, post("x"))).status, 503);
  assert.equal(sent(), 3);
  held.resolve({ sealed: null });
  answered.resolve({ result: "gone" });
  await Promise.all([...lookups, ...waiting]);
});

test("other sites can read only this answer", async (t) => {
  const { send } = await startApp(t);
  const put = await send(`/approval/${ID}`, { method: "PUT" });
  assert.equal(put.status, 405);
  assert.ok(openToAnySite(put));
  for (const path of ["/", "/approval", "/approve", "/mcp", "/enroll"]) {
    const { headers } = await send(path);
    assert.equal(headers["access-control-allow-origin"], undefined, path);
  }
});

test("agents can't look up a batch, or answer for the user", async (t) => {
  const app = await signedIn(t);
  const call = (method: string, params: object) =>
    app.send("/mcp", {
      method: "POST",
      headers: { ...app.headers, "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  assert.match((await call("approval/get", { id: ID })).text, /"error"/);
  const answer = { id: ID, answer: "x" };
  assert.match((await call("approval/answer", answer)).text, /"error"/);
  assert.deepEqual(app.seen, []);
  // To lata, this is only a tool that doesn't exist.
  await call("tools/call", { name: "approval/get", arguments: { id: ID } });
  assert.deepEqual(
    app.seen.map(({ method }) => method),
    ["tools/call"],
  );
});
