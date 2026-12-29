import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { writePrivate } from "../src/front/files.ts";
import { loadConfig, realDataFolder } from "../src/mac/config.ts";
import { librariesFolder } from "../src/mac/sandbox.ts";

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

test("finds the data folder's real path, and refuses a link", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hilo-config-")));
  t.after(() => rmSync(dir, { recursive: true }));
  const folder = (HILO_DIR: string) =>
    realDataFolder(
      loadConfig({
        HILO_HOST: "mac.example.test",
        HILO_RELAY: "relay.example.test",
        HILO_DIR,
      }).dir,
    );
  mkdirSync(join(dir, "real"));
  symlinkSync(join(dir, "real"), join(dir, "link"));
  assert.equal(folder(join(dir, "link", "data")), join(dir, "real", "data"));
  for (const end of ["", "/", "//", "/."]) {
    assert.throws(() => folder(join(dir, "link") + end), /not a link/, end);
  }
  assert.throws(() => folder(""), /HILO_DIR/);
  const { dir: relative } = loadConfig({
    HILO_HOST: "mac.example.test",
    HILO_RELAY: "relay.example.test",
    HILO_DIR: "./data",
  });
  assert.equal(relative, resolve("data"));
});

test("reads the languages that start.ts found", () => {
  const { languages } = loadConfig({
    HILO_HOST: "mac.example.test",
    HILO_RELAY: "relay.example.test",
    HILO_LANGUAGES: "es-MX,en-US",
  });
  assert.deepEqual(languages, ["es-MX", "en-US"]);
});

test("a failed save leaves nothing behind", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hilo-save-"));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, "key"));
  assert.throws(() => writePrivate(join(dir, "key"), "secret"));
  assert.deepEqual(readdirSync(dir), ["key"]);
});

test("finds Homebrew's folder on both kinds of Mac", () => {
  for (const [node, folder] of [
    ["/opt/homebrew/Cellar/node/26.1.0/bin/node", "/opt/homebrew"],
    ["/usr/local/Cellar/node/26.1.0/bin/node", "/usr/local"],
    ["/Users/me/.nvm/v26.1.0/bin/node", "/Users/me/.nvm/v26.1.0"],
  ] as const) {
    assert.equal(librariesFolder(node), folder);
  }
});
