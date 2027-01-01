import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type SearchError,
  searchCertificateLog,
} from "../src/front/certificate-log.ts";
import { HOST } from "./helpers.ts";

const HASH = "a".repeat(64);
const issuance = (id: string, more: object = {}) => ({
  id,
  pubkey_sha256: HASH,
  not_before: "2027-01-01T00:00:00Z",
  not_after: "2027-04-01T00:00:00Z",
  dns_names: [HOST],
  issuer: { friendly_name: "Let's Encrypt" },
  ...more,
});

type Call = { url: URL; init: RequestInit };

/** Answers each request with the next of these, then with empty pages. */
function setUp(...answers: (Response | object)[]) {
  const calls: Call[] = [];
  const request = async (url: URL, init: RequestInit) => {
    calls.push({ url: new URL(url), init });
    const answer = answers.shift() ?? [];
    return answer instanceof Response ? answer : Response.json(answer);
  };
  const search = (key?: string) =>
    searchCertificateLog({
      host: HOST,
      key,
      signal: new AbortController().signal,
      request,
    });
  return { calls, search };
}

test("finds every page, including wildcards", async () => {
  const { calls, search } = setUp(
    [issuance("1"), issuance("2", { issuer: { friendly_name: "B" } })],
    [issuance("x/3", { issuer: { friendly_name: "C" } })],
  );
  const found = await search();
  assert.deepEqual(
    found.map(({ issuer }) => issuer),
    ["Let's Encrypt", "B", "C"],
  );
  assert.deepEqual(found[0], {
    hash: HASH,
    notBefore: Date.parse("2027-01-01T00:00:00Z"),
    notAfter: Date.parse("2027-04-01T00:00:00Z"),
    names: [HOST],
    issuer: "Let's Encrypt",
  });
  assert.deepEqual(
    calls.map(({ url }) => url.searchParams.get("after")),
    [null, "2", "x/3"],
  );
  for (const { url, init } of calls) {
    assert.equal(url.origin, "https://api.certspotter.com");
    assert.equal(url.searchParams.get("domain"), HOST);
    assert.equal(url.searchParams.get("match_wildcards"), "true");
    assert.deepEqual(init.headers, {});
  }
});

test("needs only what it compares", async () => {
  const { search } = setUp([
    issuance("1", {
      cert_sha256: null,
      tbs_sha256: null,
      issuer: undefined,
      dns_names: undefined,
      pubkey_sha256: HASH.toUpperCase(),
      something_new: {},
    }),
    issuance("2", { issuer: null }),
  ]);
  const found = await search();
  assert.deepEqual(
    found.map(({ hash, issuer }) => [hash, issuer]),
    [
      [HASH, null],
      [HASH, null],
    ],
  );
});

test("removes what could change a terminal", async () => {
  const { search } = setUp([
    issuance("1", {
      issuer: { friendly_name: "\u001b[2JEvil\u202e\n" },
      dns_names: ["a\u0007", ...Array(50).fill("x".repeat(1000))],
    }),
  ]);
  const [found] = await search();
  assert.equal(found?.issuer, "[2JEvil");
  assert.equal(found?.names[0], "a");
  assert.equal(found?.names.length, 5);
  assert.equal(found?.names[1]?.length, 253);
});

test("an answer it can't use is never an empty result", async () => {
  const bad = [
    {},
    { certificates: [] },
    [issuance("1", { pubkey_sha256: undefined })],
    [issuance("1", { pubkey_sha256: "abc" })],
    [issuance("1", { not_before: "yesterday" })],
    [issuance("1", { not_after: null })],
    [issuance("")],
    new Response("<html>"),
    new Response(""),
    new Response(`[${" ".repeat(5 * 1024 * 1024)}]`),
  ];
  for (const answer of bad) {
    await assert.rejects(setUp(answer).search(), /made no sense/);
  }
  const good = [issuance("1")];
  await assert.rejects(setUp(good, {}).search(), /made no sense/);
  const endless = setUp(...Array(100).fill(good));
  await assert.rejects(endless.search(), /too many/);
  assert.equal(endless.calls.length, 20);
  const large = Array(600).fill(issuance("1"));
  const flood = setUp(large, large, large);
  await assert.rejects(flood.search(), /too many/);
  assert.equal(flood.calls.length, 2);
});

test("a failed search keeps what it found", async () => {
  const limited = Response.json({ code: "rate_limited" }, { status: 429 });
  const bad = issuance("2", { not_after: null });
  const named = (name: string) =>
    issuance("1", { issuer: { friendly_name: name } });
  for (const [answers, expected] of [
    [[[named("A")], limited], ["A"]],
    [[[named("A")], {}], ["A"]],
    [[[named("A"), bad, named("B")]], ["A", "B"]],
    [[[named("A"), bad]], ["A"]],
    [[limited], []],
  ] as const) {
    await assert.rejects(
      setUp(...answers).search(),
      ({ partial }: SearchError) => {
        assert.deepEqual(
          partial.map(({ issuer }) => issuer),
          expected,
        );
        return true;
      },
    );
  }
  const large = Array(600).fill(issuance("1"));
  await assert.rejects(
    setUp(large, large).search(),
    ({ partial }: SearchError) => partial.length === 1000,
  );
});

test("sends the key only to the service, and never repeats without it", async () => {
  const refused = Response.json(
    { code: "bad_credentials", message: "secret-key is bad" },
    { status: 403 },
  );
  const { calls, search } = setUp(refused);
  await assert.rejects(search("secret-key"), (error: SearchError) => {
    assert.equal(error.isKeyRefused, true);
    assert.match(error.message, /refused the API key \(403, bad_credentials\)/);
    assert.ok(!error.message.includes("secret-key"));
    return true;
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.init.headers, {
    authorization: "Bearer secret-key",
  });
  assert.equal(calls[0]?.init.redirect, "error");
});

test("passes on how long to wait, and quotes no unknown code", async () => {
  const limited = Response.json(
    { code: "rate_limited" },
    { status: 429, headers: { "retry-after": "3600" } },
  );
  await assert.rejects(setUp(limited).search(), (error: SearchError) => {
    assert.equal(error.retryMs, 3_600_000);
    assert.equal(error.isKeyRefused, false);
    return /429, rate_limited/.test(error.message);
  });
  const odd = Response.json({ code: "\u001b[2J" }, { status: 500 });
  await assert.rejects(setUp(odd).search(), {
    message: "SSLMate refused the search (500)",
  });
});

test("stops when hilo does", async () => {
  const stopping = new AbortController();
  const search = searchCertificateLog({
    host: HOST,
    signal: stopping.signal,
    request: (_url, { signal }) =>
      new Promise((_, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason)),
      ),
  });
  stopping.abort();
  await assert.rejects(search, /could not reach/);
});
