import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { RequestListener } from "node:http";
import { request } from "node:https";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { connect as connectTls } from "node:tls";
import { Connector } from "../src/connector/connector.ts";
import { createApp } from "../src/front/app.ts";
import { ACME_PROTOCOL, Front } from "../src/front/front.ts";
import { SignInFiles } from "../src/front/sign-in-files.ts";
import { fakeLata } from "./fake-lata.ts";
import {
  challengeCertificate,
  HOST,
  KEY,
  listen,
  selfSigned,
  startRelay,
  until,
} from "./helpers.ts";
import {
  callTool,
  enroll,
  getCode,
  postForm,
  type Send,
} from "./sign-in-helpers.ts";

/** Forwards to `port` and keeps a copy of everything that passes. */
async function tap(t: TestContext, port: number) {
  const seen: Buffer[] = [];
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (from) => {
    const to = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
    for (const socket of [from, to]) {
      sockets.add(socket);
      socket.on("data", (chunk: Buffer) => seen.push(chunk));
      socket.on("error", () => {});
    }
    from.pipe(to).pipe(from);
    from.once("close", () => to.destroy());
    to.once("close", () => from.destroy());
  });
  t.after(() => {
    server.close();
    for (const socket of sockets) socket.destroy();
  });
  return {
    port: await listen(server),
    bytes: () => Buffer.concat(seen),
    drop: () => {
      for (const socket of sockets) socket.destroy();
    },
  };
}

async function start(
  t: TestContext,
  handler: RequestListener = (incoming, response) => {
    incoming.pipe(response);
  },
) {
  const { publicPort, macPort, logs } = await startRelay(t);
  const clientSide = await tap(t, publicPort);
  const macSide = await tap(t, macPort);
  const front = new Front(HOST, handler);
  let ready = 0;
  const connector = new Connector({
    relay: { host: "127.0.0.1", port: macSide.port, plain: true },
    host: HOST,
    key: KEY,
    onStream: (socket) => front.accept(socket),
    onReady: () => {
      ready += 1;
    },
    log: () => {},
    minRetryMs: 10,
  });
  connector.start();
  t.after(() => connector.stop());
  await until(() => ready === 1);
  const post = (body: string, ca: string) =>
    new Promise<string>((resolve, reject) => {
      const outgoing = request(
        {
          host: "127.0.0.1",
          port: clientSide.port,
          servername: HOST,
          ca,
          agent: false,
          method: "POST",
          checkServerIdentity: () => undefined,
        },
        async (response) => {
          let text = "";
          for await (const chunk of response) text += chunk;
          resolve(text);
        },
      );
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  return { front, post, clientSide, macSide, logs, isReady: () => ready };
}

test("the relay carries a request without seeing its content", async (t) => {
  const { front, post, clientSide, macSide, logs } = await start(t);
  const certificate = selfSigned();
  front.useCertificate(certificate);
  const marker = "MARKER-e7c1f0-do-not-leak";
  assert.equal(await post(marker, certificate.cert), marker);
  await until(() => logs.some((log) => log.event === "closed"));

  for (const side of [clientSide, macSide]) {
    assert.ok(side.bytes().length > 1000);
    assert.ok(side.bytes().includes(HOST), "the tap should see the hostname");
    assert.ok(!side.bytes().includes(marker));
  }
  assert.ok(!JSON.stringify(logs).includes(marker));
  assert.ok(!JSON.stringify(logs).includes(KEY));
});

test("large bodies and parallel requests arrive intact", async (t) => {
  const { front, post } = await start(t);
  const certificate = selfSigned();
  front.useCertificate(certificate);
  const bodies = Array.from({ length: 8 }, (_, i) => `${i}`.repeat(500_000));
  const answers = await Promise.all(
    bodies.map((body) => post(body, certificate.cert)),
  );
  assert.deepEqual(answers, bodies);
});

test("the Mac reconnects after losing the relay", async (t) => {
  const { front, post, macSide, isReady } = await start(t);
  const certificate = selfSigned();
  front.useCertificate(certificate);
  macSide.drop();
  await until(() => isReady() === 2);
  assert.equal(await post("again", certificate.cert), "again");
});

test("answers a certificate check before it has a certificate", async (t) => {
  const { front, post, clientSide } = await start(t);
  await assert.rejects(post("too early", ""));

  const handshake = async () => {
    const socket = connectTls({
      port: clientSide.port,
      host: "127.0.0.1",
      servername: HOST,
      ALPNProtocols: [ACME_PROTOCOL],
      rejectUnauthorized: false,
    });
    t.after(() => socket.destroy());
    await once(socket, "secureConnect");
    return {
      protocol: socket.alpnProtocol,
      certificate: socket.getPeerX509Certificate() as X509Certificate,
    };
  };
  await assert.rejects(handshake());

  const challenge = await challengeCertificate();
  const stopAnswering = front.answerChallenge(challenge);
  const { protocol, certificate } = await handshake();
  assert.equal(protocol, ACME_PROTOCOL);
  assert.equal(
    certificate.fingerprint256,
    new X509Certificate(challenge.cert).fingerprint256,
  );

  // Ordinary clients must never be shown the challenge certificate.
  const real = selfSigned();
  front.useCertificate(real);
  assert.equal(await post("both", real.cert), "both");

  stopAnswering();
  await assert.rejects(handshake());
});

test("Claude signs in and calls lata, and the relay sees none of it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hilo-end-to-end-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const files = new SignInFiles(dir, HOST);
  const secret = files.createClientSecret();
  const app = createApp({
    languages: [],
    host: HOST,
    files,
    lata: fakeLata().lata,
    claudeCode: false,
    log: () => {},
  });
  const { front, clientSide, macSide, logs } = await start(t, app);
  const certificate = selfSigned();
  front.useCertificate(certificate);
  const send: Send = (path, { method = "GET", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const outgoing = request(
        {
          host: "127.0.0.1",
          port: clientSide.port,
          servername: HOST,
          ca: certificate.cert,
          agent: false,
          path,
          method,
          headers: { host: HOST, ...headers },
        },
        async (response) => {
          let text = "";
          for await (const chunk of response) text += chunk;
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

  const passkey = await enroll(send, files);
  const body = { ...(await getCode(send, passkey)), client_secret: secret };
  const tokens = (await postForm(send, "/token", body)).json();
  const called = await callTool(send, tokens.access_token, "MARKER-hola");
  assert.match(called.text, /MARKER-hola/);
  await until(() => logs.some((log) => log.event === "closed"));

  const seen = [clientSide.bytes(), macSide.bytes(), JSON.stringify(logs)];
  const { access_token, refresh_token } = tokens;
  for (const value of [
    "MARKER-hola",
    secret,
    body.code,
    access_token,
    refresh_token,
  ]) {
    assert.ok(value.length > 8);
    for (const bytes of seen) assert.ok(!bytes.includes(value));
  }
});
