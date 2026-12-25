import assert from "node:assert/strict";
import { once } from "node:events";
import type { RequestListener } from "node:http";
import { createServer } from "node:net";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { Front } from "../src/front/front.ts";
import {
  challengeCertificate,
  dial,
  HOST,
  listen,
  selfSigned,
  untilClosed,
} from "./helpers.ts";

const certificate = selfSigned();

async function start(t: TestContext, handler: RequestListener) {
  const front = new Front(HOST, handler, { headersMs: 300, bodyMs: 600 });
  front.useCertificate(certificate);
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => {});
    t.after(() => socket.destroy());
    front.accept(socket);
  });
  t.after(() => server.close());
  const port = await listen(server);
  const connect = async () => {
    const socket = connectTls({
      port,
      host: "127.0.0.1",
      servername: HOST,
      ca: certificate.cert,
    });
    socket.on("error", () => {});
    t.after(() => socket.destroy());
    await once(socket, "secureConnect");
    return socket;
  };
  return { front, port, connect };
}

/** Sends a byte at a time, so the connection never looks idle. */
function drip(t: TestContext, write: () => void): void {
  const timer = setInterval(write, 20);
  t.after(() => clearInterval(timer));
}

async function closesWithin(
  socket: Parameters<typeof untilClosed>[0],
  ms: number,
) {
  const closed = await Promise.race([
    untilClosed(socket).then(() => true),
    sleep(ms, false),
  ]);
  assert.ok(closed, `still open after ${ms} ms`);
}

const writeTo = (socket: TLSSocket, text: string) => () => {
  if (socket.writable) socket.write(text);
};

test("closes a connection that is slow to start TLS", async (t) => {
  const { port } = await start(t, () => {});
  const socket = dial(t, port);
  // One byte of a large handshake record at a time.
  socket.write(Buffer.from([22, 3, 1, 0x40, 0]));
  drip(t, () => socket.writable && socket.write(Buffer.from([1])));
  await closesWithin(socket, 1_500);
});

test("closes a request whose headers or body arrive too slowly", async (t) => {
  const { connect } = await start(t, (request) => request.resume());
  const headers = await connect();
  headers.write(`GET / HTTP/1.1\r\nHost: ${HOST}\r\nX-Slow: `);
  drip(t, writeTo(headers, "a"));
  const body = await connect();
  body.write(
    `POST / HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: 9999\r\n\r\n`,
  );
  drip(t, writeTo(body, "a"));
  await Promise.all([closesWithin(headers, 1_500), closesWithin(body, 1_500)]);
});

test("closes a slow second request on the same connection", async (t) => {
  const { connect } = await start(t, (_, response) => response.end("ok"));
  const socket = await connect();
  socket.write(`GET / HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`);
  await once(socket, "data");
  socket.write("GET / HTTP/1.1\r\nX-Slow: ");
  drip(t, writeTo(socket, "a"));
  await closesWithin(socket, 1_500);
});

test("does not cut off a slow response", async (t) => {
  const { connect } = await start(t, async (_, response) => {
    for (let i = 0; i < 10; i++) {
      response.write(`part${i} `);
      await sleep(100);
    }
    response.end("finished");
  });
  const socket = await connect();
  socket.write(`GET / HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close\r\n\r\n`);
  assert.match(await untilClosed(socket), /part9.*finished/s);
});

test("many connections at once cause no warnings", async (t) => {
  const warnings: Error[] = [];
  const onWarning = (warning: Error) => warnings.push(warning);
  process.on("warning", onWarning);
  t.after(() => process.off("warning", onWarning));
  const { connect } = await start(t, (_, response) => response.end("ok"));
  await Promise.all(Array.from({ length: 30 }, connect));
  await sleep(20);
  assert.deepEqual(warnings, []);
});

test("removing an old challenge leaves a newer one in place", async (t) => {
  const { front, port } = await start(t, () => {});
  const removeOld = front.answerChallenge(await challengeCertificate());
  const removeNew = front.answerChallenge(await challengeCertificate());
  const check = async () => {
    const socket = connectTls({
      port,
      host: "127.0.0.1",
      servername: HOST,
      ALPNProtocols: ["acme-tls/1"],
      rejectUnauthorized: false,
    });
    t.after(() => socket.destroy());
    await once(socket, "secureConnect");
  };
  removeOld();
  await check();
  removeNew();
  await assert.rejects(check());
});
