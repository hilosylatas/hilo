import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/mac/config.ts";

const load = (relay: string, host = "mac.example.test") =>
  loadConfig({ HILO_HOST: host, HILO_RELAY: relay });

test("reads the relay's address", () => {
  assert.deepEqual(load("relay.example.test").relay, {
    host: "relay.example.test",
    port: 8443,
  });
  assert.equal(load("relay.example.test:9000").relay.port, 9000);
});

test("rejects addresses the connector can't use", () => {
  for (const relay of [
    "127.0.0.1:8443",
    "relay.example.test:0",
    "relay.example.test:65536",
    "relay.example.test:x",
    "-.:1",
    "",
  ]) {
    assert.throws(() => load(relay), /HILO_RELAY/, relay);
  }
  assert.throws(() => load("relay.example.test", "127.0.0.1"), /HILO_HOST/);
});
