import assert from "node:assert/strict";
import { once } from "node:events";
import type { Socket } from "node:net";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  clientHello,
  dial,
  HOST,
  KEY,
  startRelay,
  until,
  untilClosed,
} from "./helpers.ts";

// These tests speak the protocol by hand, to try what a real Mac never would.

const send = (socket: Socket, message: object) =>
  socket.write(`${JSON.stringify(message)}\n`);
const hello = { type: "hello", v: 1, host: HOST, key: KEY };

/** Connects as the Mac and collects the IDs of waiting clients. */
async function control(t: TestContext, macPort: number) {
  const socket = dial(t, macPort);
  const messages: { type: string; id?: string; ip?: string }[] = [];
  let text = "";
  socket.on("data", (chunk) => {
    text += chunk;
    const lines = text.split("\n");
    text = lines.pop() ?? "";
    messages.push(...lines.map((line) => JSON.parse(line)));
  });
  send(socket, hello);
  await until(() => messages.length > 0);
  assert.equal(messages[0]?.type, "ready");
  const nextId = async () => {
    await until(() => messages.some(({ type }) => type === "open"));
    const at = messages.findIndex(({ type }) => type === "open");
    return messages.splice(at, 1)[0]?.id as string;
  };
  return { socket, messages, nextId };
}

test("refuses a wrong key, unknown host and unknown version", async (t) => {
  const { macPort } = await startRelay(t);
  const answer = (message: object) => {
    const socket = dial(t, macPort);
    send(socket, message);
    return untilClosed(socket);
  };
  assert.match(await answer({ ...hello, key: "wrong" }), /"unauthorized"/);
  assert.match(await answer({ ...hello, host: "x.test" }), /"unauthorized"/);
  assert.match(await answer({ ...hello, v: 2 }), /"unsupported_version"/);
  assert.equal(await answer({ type: "nonsense" }), "");
  assert.equal(await answer({ type: "stream", v: 1, id: "guess" }), "");
});

test("closes a client when the Mac is offline or the host unknown", async (t) => {
  const { publicPort, logs } = await startRelay(t);
  for (const host of [HOST, "stranger.test"]) {
    const client = dial(t, publicPort);
    client.write(await clientHello(t, host));
    assert.equal(await untilClosed(client), "");
  }
  assert.equal(logs.filter((log) => log.reason === "not_connected").length, 2);
  assert.ok(!JSON.stringify(logs).includes("stranger.test"));
});

test("closes clients that send too little or too much", async (t) => {
  const { publicPort } = await startRelay(t, { startTimeoutMs: 100 });
  assert.equal(await untilClosed(dial(t, publicPort)), "");
  const chatty = dial(t, publicPort);
  chatty.write(Buffer.alloc(100_000, "a"));
  assert.equal(await untilClosed(chatty), "");
});

test("an ID works once and expires", async (t) => {
  const { publicPort, macPort } = await startRelay(t, { openTimeoutMs: 200 });
  const mac = await control(t, macPort);
  const bytes = await clientHello(t, HOST);

  const client = dial(t, publicPort);
  client.write(bytes);
  const id = await mac.nextId();
  const first = dial(t, macPort);
  send(first, { type: "stream", v: 1, id });
  const [received] = (await once(first, "data")) as [Buffer];
  assert.deepEqual(received, bytes);
  const second = dial(t, macPort);
  send(second, { type: "stream", v: 1, id });
  assert.equal(await untilClosed(second), "");

  const ignored = dial(t, publicPort);
  ignored.write(bytes);
  const expired = await mac.nextId();
  await untilClosed(ignored);
  const late = dial(t, macPort);
  send(late, { type: "stream", v: 1, id: expired });
  assert.equal(await untilClosed(late), "");
});

test("bytes sent right after the stream line reach the client", async (t) => {
  const { publicPort, macPort } = await startRelay(t);
  const mac = await control(t, macPort);
  const client = dial(t, publicPort);
  client.write(await clientHello(t, HOST));
  const stream = dial(t, macPort);
  const id = await mac.nextId();
  stream.end(`${JSON.stringify({ type: "stream", v: 1, id })}\nearly`);
  client.end();
  stream.resume();
  assert.equal(await untilClosed(client), "early");
});

test("losing one side closes the other", async (t) => {
  const { publicPort, macPort } = await startRelay(t);
  const mac = await control(t, macPort);
  for (const loser of ["client", "stream"] as const) {
    const client = dial(t, publicPort);
    client.write(await clientHello(t, HOST));
    const stream = dial(t, macPort);
    send(stream, { type: "stream", v: 1, id: await mac.nextId() });
    await once(stream, "data");
    const [lost, other] =
      loser === "client" ? [client, stream] : [stream, client];
    lost.resetAndDestroy();
    await untilClosed(other);
  }
});

test("a slow reader slows the sender instead of filling memory", async (t) => {
  const { publicPort, macPort } = await startRelay(t);
  const mac = await control(t, macPort);
  const client = dial(t, publicPort);
  client.write(await clientHello(t, HOST));
  const stream = dial(t, macPort);
  send(stream, { type: "stream", v: 1, id: await mac.nextId() });
  await once(stream, "data");

  client.pause();
  const total = 64 * 1024 * 1024;
  stream.write(Buffer.alloc(total));
  await sleep(300);
  assert.ok(stream.writableLength > 0, "the sender should still be waiting");
  let received = 0;
  client.on("data", (chunk) => {
    received += chunk.length;
  });
  client.resume();
  await until(() => received === total);
});

test("a newer Mac connection replaces the older one", async (t) => {
  const { publicPort, macPort, logs } = await startRelay(t);
  const older = await control(t, macPort);
  const closed = once(older.socket, "close");
  const newer = await control(t, macPort);
  await closed;
  assert.match(JSON.stringify(older.messages), /"replaced"/);
  dial(t, publicPort).write(await clientHello(t, HOST));
  assert.ok(await newer.nextId());
  assert.ok(!logs.some((log) => log.event === "mac_disconnected"));
});

test("limits connections per IP and gives places back", async (t) => {
  const { publicPort, logs } = await startRelay(t, { maxPerIp: 2 });
  const [first] = [dial(t, publicPort), dial(t, publicPort)];
  await sleep(50);
  assert.equal(await untilClosed(dial(t, publicPort)), "");
  assert.equal(logs[0]?.reason, "ip_limit");
  first?.destroy();
  await sleep(50);
  const allowed = dial(t, publicPort);
  await sleep(50);
  assert.ok(!allowed.closed);
});

test("one deadline covers the PROXY header and the first message", async (t) => {
  const { publicPort, macPort } = await startRelay(t, {
    proxyHeader: true,
    startTimeoutMs: 400,
  });
  for (const port of [publicPort, macPort]) {
    const started = Date.now();
    const socket = dial(t, port);
    const closed = untilClosed(socket);
    await sleep(300);
    socket.write("PROXY TCP4 198.51.100.9 10.0.0.1 1 2\r\n");
    await closed;
    const took = Date.now() - started;
    assert.ok(took < 600, `closed after ${took} ms`);
  }
});

test("a stream with an unknown version is closed without a reply", async (t) => {
  const { macPort } = await startRelay(t);
  const stream = dial(t, macPort);
  send(stream, { type: "stream", v: 2, id: "any" });
  assert.equal(await untilClosed(stream), "");
});

test("one Mac can answer a burst as large as its host's limit", async (t) => {
  const { macPort } = await startRelay(t, { startTimeoutMs: 1_000 });
  await control(t, macPort);
  // These have connected, but their first line hasn't arrived yet.
  const streams = Array.from({ length: 100 }, () => dial(t, macPort));
  for (const stream of streams) stream.resume();
  await sleep(300);
  assert.equal(streams.filter((stream) => stream.closed).length, 0);
});

test("limits all connections, separately for clients and Macs", async (t) => {
  const { publicPort, macPort, logs } = await startRelay(t, {
    maxClients: 2,
    maxMacs: 2,
  });
  const held = [dial(t, publicPort), dial(t, publicPort)];
  await sleep(50);
  assert.equal(await untilClosed(dial(t, publicPort)), "");
  assert.equal(logs.at(-1)?.reason, "full");
  await control(t, macPort);
  assert.ok(held.every((socket) => !socket.closed));
});

test("limits connections per host", async (t) => {
  const { publicPort, macPort, logs } = await startRelay(t, { maxPerHost: 1 });
  const mac = await control(t, macPort);
  const bytes = await clientHello(t, HOST);
  dial(t, publicPort).write(bytes);
  await mac.nextId();
  const second = dial(t, publicPort);
  second.write(bytes);
  await untilClosed(second);
  assert.equal(logs.at(-1)?.reason, "host_limit");
});

test("reports the client's IP from the PROXY header", async (t) => {
  const { publicPort, macPort } = await startRelay(t, { proxyHeader: true });
  const socket = dial(t, macPort);
  socket.write("PROXY TCP4 198.51.100.9 10.0.0.1 1 2\r\n");
  send(socket, hello);
  let text = "";
  socket.on("data", (chunk) => {
    text += chunk;
  });
  await until(() => text.includes("ready"));
  const client = dial(t, publicPort);
  client.write("PROXY TCP4 203.0.113.7 10.0.0.1 1 2\r\n");
  client.write(await clientHello(t, HOST));
  await until(() => text.includes('"ip":"203.0.113.7"'));
});
