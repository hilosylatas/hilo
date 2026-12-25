import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_CLIENT_HELLO_BYTES,
  serverNameParser,
} from "../src/relay/client-hello.ts";
import { parseRoutes } from "../src/relay/config.ts";
import { ConnectionLimit, ipKey } from "../src/relay/limits.ts";
import { parseProxyHeader } from "../src/relay/proxy-header.ts";
import { clientHello, HOST } from "./helpers.ts";

const parseServerName = (bytes: Buffer) => serverNameParser()(bytes);

/** The same handshake message, cut into records of at most `size` bytes. */
function splitRecords(hello: Buffer, size: number): Buffer {
  const message = hello.subarray(5);
  const records: Buffer[] = [];
  for (let at = 0; at < message.length; at += size) {
    const part = message.subarray(at, at + size);
    records.push(Buffer.from([22, 3, 1, part.length >> 8, part.length & 255]));
    records.push(part);
  }
  return Buffer.concat(records);
}

test("finds the hostname in a real ClientHello", async (t) => {
  const hello = await clientHello(t, "Mac.Example.TEST");
  assert.deepEqual(parseServerName(hello), { value: HOST, consumed: 0 });
});

test("waits for more at every possible split", async (t) => {
  const hello = await clientHello(t, HOST);
  for (let length = 0; length < hello.length; length++) {
    assert.equal(parseServerName(hello.subarray(0, length)), null);
  }
});

test("joins a ClientHello that spans records", async (t) => {
  const hello = splitRecords(await clientHello(t, HOST), 3);
  assert.equal(parseServerName(hello)?.value, HOST);
});

test("a ClientHello in tiny pieces takes little work", async (t) => {
  const hello = splitRecords(await clientHello(t, HOST), 1);
  const parse = serverNameParser();
  for (let length = 1; length < hello.length; length++) {
    assert.equal(parse(hello.subarray(0, length)), null);
  }
  assert.equal(parse(hello)?.value, HOST);

  // As many records as fit, for a message that never finishes. Reading them
  // all again for each piece took over 25 seconds.
  const start = Buffer.concat([
    Buffer.from([1, 0, 64, 0]),
    Buffer.alloc(2_700),
  ]);
  const endless = splitRecords(Buffer.concat([Buffer.alloc(5), start]), 1);
  const parseEndless = serverNameParser();
  const started = performance.now();
  for (let length = 6; length <= endless.length; length += 6) {
    assert.equal(parseEndless(endless.subarray(0, length)), null);
  }
  assert.ok(performance.now() - started < 1_000);
});

test("rejects handshakes it can't route", async (t) => {
  const noName = await clientHello(t);
  assert.throws(() => parseServerName(noName), /no hostname/);
  assert.throws(() => parseServerName(Buffer.from("GET / HTTP/1.1\r\n")));
  assert.throws(() => parseServerName(Buffer.from([22, 3, 1, 0, 0])), /empty/);
  const huge = Buffer.from([22, 3, 1, 0, 4, 1, 1, 0, 0]);
  assert.ok(0x010000 > MAX_CLIENT_HELLO_BYTES);
  assert.throws(() => parseServerName(huge), /too large/);
});

test("survives corrupted handshakes", async (t) => {
  const hello = await clientHello(t, HOST);
  for (let at = 0; at < hello.length; at++) {
    for (const value of [0, 1, 127, 255]) {
      const corrupted = Buffer.from(hello);
      corrupted[at] = value;
      try {
        const name = parseServerName(corrupted)?.value;
        if (name !== undefined) assert.match(name, /^[a-z0-9.-]+$/);
      } catch (error) {
        assert.ok(error instanceof Error && error.name === "Error");
      }
    }
  }
});

test("reads a PROXY header", () => {
  const header = "PROXY TCP4 203.0.113.7 198.51.100.1 5000 443\r\n";
  assert.deepEqual(parseProxyHeader(Buffer.from(`${header}rest`)), {
    value: "203.0.113.7",
    consumed: header.length,
  });
  assert.equal(parseProxyHeader(Buffer.from("PROXY TCP4 203.")), null);
  assert.throws(() => parseProxyHeader(Buffer.from("PROXY UNKNOWN\r\n")));
  assert.throws(() => parseProxyHeader(Buffer.from("PROXY TCP4 evil\r\n")));
  assert.throws(() => parseProxyHeader(Buffer.alloc(200, "a")), /too long/);
});

test("groups IPv6 addresses by /64", () => {
  assert.equal(ipKey("2001:db8:0:1::5"), ipKey("2001:db8::1:9:8:7:6"));
  assert.notEqual(ipKey("2001:db8:0:1::5"), ipKey("2001:db8:0:2::5"));
  assert.equal(ipKey("::ffff:203.0.113.7"), "203.0.113.7");
});

test("frees a place only once", () => {
  const limit = new ConnectionLimit(2);
  const leave = limit.enter("a");
  assert.ok(leave && limit.enter("a"));
  assert.equal(limit.enter("a"), null);
  leave();
  leave();
  assert.ok(limit.enter("a"));
  assert.equal(limit.enter("a"), null);
});

test("rejects invalid routes", () => {
  const hash = "a".repeat(64);
  assert.equal(parseRoutes(`a.test=${hash}, b.test=${hash}`).size, 2);
  for (const bad of [
    "",
    "a.test",
    "a.test=xyz",
    `a.test=${hash},a.test=${hash}`,
  ]) {
    assert.throws(() => parseRoutes(bad));
  }
});
