import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { connect } from "node:net";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { NoReplyError } from "../src/front/lata.ts";
import { HOST, until, untilClosed } from "./helpers.ts";
import { callTool, newRequest, signedIn } from "./sign-in-helpers.ts";

test("without a valid token, says where to sign in", async (t) => {
  const { send, access } = await signedIn(t);
  const missing = await send("/mcp", { method: "POST", body: "{}" });
  assert.equal(missing.status, 401);
  assert.equal(
    missing.headers["www-authenticate"],
    `Bearer resource_metadata="https://${HOST}/.well-known/oauth-protected-resource/mcp"`,
  );
  for (const token of ["wrong", `${access}x`, access.split(".")[0] ?? ""]) {
    const answer = await callTool(send, token);
    assert.equal(answer.status, 401);
    assert.match(String(answer.headers["www-authenticate"]), /invalid_token/);
  }
});

test("serves clients on the older protocol", async (t) => {
  const { send, headers } = await signedIn(t);
  const answer = await send("/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    }),
  });
  assert.equal(answer.status, 200, answer.text);
  assert.match(answer.text, /"protocolVersion":"2025-11-25"/);
  assert.equal((await send("/mcp", { headers })).status, 405);
});

test("serves clients on the 2026-07-28 protocol", async (t) => {
  const { send, headers } = await signedIn(t);
  const answer = await send("/mcp", {
    method: "POST",
    headers: {
      ...headers,
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": "echo",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "echo",
        arguments: { text: "hola" },
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
          [CLIENT_INFO_META_KEY]: { name: "test", version: "1" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  });
  assert.equal(answer.status, 200, answer.text);
  assert.match(answer.text, /hola/);
});

test("tells the agent, not only its client, when lata doesn't answer", async (t) => {
  const { send, access, lata } = await signedIn(t);
  t.mock.method(lata, "request", async () => {
    throw new NoReplyError("Use the same request_id.");
  });
  const answer = await callTool(send, access);
  assert.equal(answer.status, 200);
  const data = /^data: (.*)$/m.exec(answer.text)?.[1] ?? answer.text;
  assert.deepEqual(JSON.parse(data).result, {
    isError: true,
    content: [{ type: "text", text: "Use the same request_id." }],
  });
});

test("slow calls by agents leave room for the user's phone", async (t) => {
  const { send, access, approval, far, seen } = await signedIn(t);
  const slow = Array.from({ length: 20 }, () =>
    callTool(send, access, "never"),
  );
  let refused = 0;
  for (const call of slow) {
    void call.then(({ text }) => {
      if (text.includes("Too many calls at once")) refused += 1;
    });
  }
  await until(() => refused === 8);
  assert.equal(seen.filter(({ method }) => method === "tools/call").length, 12);
  // As many as app.ts lets the phone make at once, all waiting together.
  const all = Promise.withResolvers<void>();
  let waiting = 0;
  const answerWith = (result: object) => async () => {
    waiting += 1;
    if (waiting === 8) all.resolve();
    await all.promise;
    return result;
  };
  approval.get = answerWith({ sealed: "aGk=" });
  approval.answer = answerWith({ result: "cancelled", count: 1, proof: "x" });
  approval.progress = answerWith({ result: "gone" });
  const path = `/approval/${"A".repeat(43)}`;
  const post = (to: string) =>
    send(to, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
  const answers = await Promise.all([
    ...Array.from({ length: 4 }, () => send(path)),
    ...Array.from({ length: 2 }, () => post(path)),
    ...Array.from({ length: 2 }, () => post(`${path}/progress`)),
  ]);
  for (const { status, text } of answers) assert.notEqual(status, 503, text);
  assert.equal(answers[4]?.status, 200, answers[4]?.text);
  // The places are free again once lata has answered, or stopped.
  far.destroy();
  await Promise.all(slow);
  assert.match((await callTool(send, access)).text, /lata has stopped/);
});

test("refuses web pages, other hosts, and large or unknown requests", async (t) => {
  const { send, headers, logs } = await signedIn(t);
  const status = async (...sent: Parameters<typeof send>) =>
    (await send(...sent)).status;
  const post = { method: "POST", headers };
  const origin = `https://${HOST}`;
  assert.equal(
    await status("/mcp", { ...post, headers: { ...headers, origin } }),
    403,
  );
  assert.equal(
    await status("/enroll", { headers: { host: "other.example" } }),
    421,
  );
  assert.equal(
    await status("/mcp", { ...post, body: "x".repeat(65_537) }),
    413,
  );
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const large = { method: "POST", headers: form, body: "x".repeat(16_385) };
  assert.equal(await status("/token", large), 413);
  assert.equal(await status("/"), 404);
  assert.equal(await status("/constructor"), 404);
  assert.equal(await status("/token"), 405);
  assert.equal(await status("/mcp", { ...post, body: "not json" }), 400);
  assert.ok(!logs.join().includes("not json"));
});

test("answers a much larger request instead of dropping it", async (t) => {
  const { send, headers } = await signedIn(t);
  const body = "x".repeat(300_000);
  const answer = await send("/mcp", { method: "POST", headers, body });
  assert.equal(answer.status, 413);
});

test("a request whose body arrives after access ends is refused", async (t) => {
  const { port, files, headers } = await signedIn(t);
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "echo", arguments: { text: "too late" } },
  });
  const socket = connect(port, "127.0.0.1");
  const lines = Object.entries(headers).map(
    ([name, value]) => `${name}: ${value}`,
  );
  socket.write(
    [
      "POST /mcp HTTP/1.1",
      `Host: ${HOST}`,
      ...lines,
      `Content-Length: ${body.length}`,
      "",
      "",
    ].join("\r\n"),
  );
  await sleep(100);
  files.revokeGrants();
  socket.write(body);
  const answer = await untilClosed(socket);
  assert.match(answer, /^HTTP\/1.1 401/);
  assert.ok(!answer.includes("too late"));
});

test("an open response ends when access does", async (t) => {
  const { files, headers, run } = await signedIn(t);
  const send = await run({ claudeCode: false, recheckMs: 20 });
  let ended = false;
  const stream = send("/mcp", {
    method: "POST",
    headers: {
      ...headers,
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "subscriptions/listen",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "subscriptions/listen",
      params: {
        notifications: { toolsListChanged: true },
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
          [CLIENT_INFO_META_KEY]: { name: "test", version: "1" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  }).finally(() => {
    ended = true;
  });
  stream.catch(() => {});
  await sleep(200);
  assert.ok(!ended, "the stream should stay open while access lasts");
  files.revokeGrants();
  await assert.rejects(stream);
});

test("an unreadable sign-in file refuses access without a crash", async (t) => {
  const { send, files, access, logs } = await signedIn(t);
  writeFileSync(files.grantsPath, "damaged");
  assert.equal((await callTool(send, access)).status, 500);
  assert.ok(!logs.join().includes("damaged"));
  assert.equal((await send("/enroll")).status, 200);
});

test("clients that disconnect don't fill the log", async (t) => {
  const { port, logs } = await signedIn(t);
  const socket = connect(port, "127.0.0.1");
  socket.write(
    `POST /token HTTP/1.1\r\nHost: ${HOST}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 99\r\n\r\nx`,
  );
  await sleep(50);
  socket.destroy();
  await sleep(50);
  assert.deepEqual(logs, []);
});

test("pages can't be framed or run anything from elsewhere", async (t) => {
  const { send } = await signedIn(t);
  const bad = newRequest({ client_id: "<script>" }).query;
  for (const path of ["/enroll", `/authorize?${bad}`]) {
    const { headers, text } = await send(path);
    const policy = String(headers["content-security-policy"]);
    assert.match(policy, /default-src 'none'/);
    assert.match(policy, /frame-ancestors 'none'/);
    assert.equal(headers["referrer-policy"], "no-referrer");
    assert.ok(!text.includes("<script>"));
  }
  assert.equal((await send("/sign-in.js")).status, 200);
  assert.equal((await send("/style.css")).status, 200);
});
