import assert from "node:assert/strict";
import { test } from "node:test";
import { LataError, NoReplyError } from "../src/front/lata.ts";
import { fakeLata, pair } from "./fake-lata.ts";
import { until } from "./helpers.ts";

const line = (message: object) => `${JSON.stringify(message)}\n`;

test("introduces itself, then matches answers to requests", async () => {
  const { lata, seen } = fakeLata();
  await lata.start();
  const call = (text: string) =>
    lata.request("tools/call", { name: "echo", arguments: { text } });
  const answers = await Promise.all(["uno", "dos"].map(call));
  assert.match(JSON.stringify(answers[0]), /uno/);
  assert.match(JSON.stringify(answers[1]), /dos/);
  assert.deepEqual(
    seen.map(({ method }) => method),
    ["initialize", "notifications/initialized", "tools/call", "tools/call"],
  );
});

test("reads answers that arrive in pieces, out of order or with others", async () => {
  const { lata, far } = pair();
  const both = Promise.all([lata.request("a"), lata.request("b")]);
  const bytes = Buffer.from(
    line({ method: "notifications/anything" }) +
      line({ id: 2, result: { text: "ñ2" } }) +
      line({ id: 1, result: { text: "ñ1" } }),
  );
  for (const byte of bytes) far.write(Buffer.from([byte]));
  assert.deepEqual(await both, [{ text: "ñ1" }, { text: "ñ2" }]);
});

test("gives up on a slow answer, and ignores it if it comes later", async () => {
  const { lata, far } = pair({ timeoutMs: 20 });
  await assert.rejects(lata.request("slow"), /didn't answer/);
  far.write(line({ id: 1, result: { late: true } }));
  const next = lata.request("next");
  far.write(line({ id: 2, result: { late: false } }));
  assert.deepEqual(await next, { late: false });
});

test("a call without an answer isn't simply to be tried again", async () => {
  const { lata } = pair({ timeoutMs: 20 });
  await assert.rejects(
    lata.request("tools/call"),
    /may have gone through.*same request_id/,
  );
});

test("an error from lata reaches agents without its details", async () => {
  const { lata, far } = pair();
  const asked = lata.request("a");
  far.write(line({ id: 1, error: { code: -1, message: "MARKER" } }));
  await assert.rejects(asked, (error) => {
    assert.ok(error instanceof LataError);
    // lata did reply, so nothing about it is unknown.
    assert.ok(!(error instanceof NoReplyError));
    return !error.message.includes("MARKER");
  });
});

test("tells a lost reply from a request that was never sent", async () => {
  const slow = pair({ timeoutMs: 20 });
  await assert.rejects(slow.lata.request("a"), NoReplyError);
  const { lata, far } = pair();
  const asked = lata.request("a");
  far.destroy();
  await assert.rejects(asked, NoReplyError);
  await assert.rejects(lata.request("a"), (error) => {
    assert.ok(error instanceof LataError);
    return !(error instanceof NoReplyError);
  });
});

test("limits how many requests wait at once", async () => {
  const { lata, far } = pair();
  const waiting = Array.from({ length: 21 }, () => lata.request("a"));
  await assert.rejects(lata.request("a"), /busy/);
  far.write(line({ id: 1, result: {} }));
  await waiting[0];
  const another = lata.request("a");
  far.destroy();
  await Promise.all(
    [...waiting.slice(1), another].map((item) => assert.rejects(item)),
  );
});

test("refuses a request that grows too large, and carries on", async () => {
  const { lata, seen } = fakeLata();
  await lata.start();
  // Under hilo's limit for a request's body, but five times longer in full.
  const body = `{"text":"ok","n":[${Array(12_900).fill("1e20").join()}]}`;
  assert.ok(body.length < 65_536);
  const call = (args: object) =>
    lata.request("tools/call", { name: "echo", arguments: args });
  await assert.rejects(call(JSON.parse(body)), (error) => {
    assert.ok(error instanceof LataError);
    return /too large/.test(error.message);
  });
  // The limit is in bytes, not characters.
  await assert.rejects(call({ text: "ñ".repeat(70_000) }), /too large/);
  assert.match(JSON.stringify(await call({ text: "hola" })), /hola/);
  assert.equal(seen.filter(({ method }) => method === "tools/call").length, 1);
});

test("closes on anything unexpected, and refuses what was waiting", async () => {
  const cases: (string | Buffer)[] = [
    "not json\n",
    "null\n",
    line({ id: "1", result: {} }),
    line({ id: 1, result: "text" }),
    Buffer.alloc(16 * 1024 * 1024 + 1, "x"),
  ];
  for (const sent of cases) {
    let closed = false;
    const { lata, far } = pair({
      onClose: () => {
        closed = true;
      },
    });
    const asked = assert.rejects(lata.request("a"), LataError);
    far.write(sent);
    await asked;
    await until(() => closed);
    await assert.rejects(lata.request("a"), /has stopped/);
  }
});
