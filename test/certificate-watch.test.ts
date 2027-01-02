import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { CertificateKeys } from "../src/front/certificate-keys.ts";
import {
  type LoggedCertificate,
  SearchError,
} from "../src/front/certificate-log.ts";
import {
  accept,
  judge,
  readDecisions,
  readWatch,
  recordReset,
  type Watch,
} from "../src/front/certificate-records.ts";
import { CertificateWatch } from "../src/front/certificate-watch.ts";
import { LataError, RefusedError } from "../src/front/lata.ts";
import { HOST } from "./helpers.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.parse("2027-01-01T00:00:00Z");
const [OURS, THEIRS] = ["a".repeat(64), "b".repeat(64)] as const;

/** `issuer` only tells them apart here. */
const certificate = (
  issuer: string,
  hash: string,
  from = NOW + HOUR_MS,
): LoggedCertificate => ({
  hash,
  notBefore: from,
  notAfter: from + 90 * DAY_MS,
  names: [HOST],
  issuer,
});

function setUp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hilo-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const folder = join(dir, "production");
  mkdirSync(folder);
  const path = (end: string) => join(folder, `${HOST}${end}`);
  const watchPath = path(".watch.json");
  const acceptedPath = path(".accepted.json");
  const keysPath = path(".keys.json");
  const clock = { now: NOW };
  const now = () => clock.now;
  const logs: string[] = [];
  const log = (message: string) => logs.push(message);
  const keys = new CertificateKeys({
    path: keysPath,
    certificatePath: path(".json"),
    watchPath,
    log,
    now,
  });
  keys.add(OURS);
  logs.length = 0;
  const service = {
    searches: 0,
    answer: async (): Promise<LoggedCertificate[]> => [],
  };
  const lata = { alerts: 0, answer: async () => true };
  const create = () =>
    new CertificateWatch({
      alert: () => {
        lata.alerts += 1;
        return lata.answer();
      },
      host: HOST,
      watchPath,
      acceptedPath,
      keys,
      search: () => {
        service.searches += 1;
        return service.answer();
      },
      log,
      now,
    });
  const saved = () => readWatch(watchPath) as Watch;
  const verdicts = () =>
    saved().certificates.map((each) => [
      each.issuer,
      judge(each, HOST, keys.read().since, readDecisions(acceptedPath)),
    ]);
  /** As if run in a terminal, with only the settings that it always needs. */
  const command = (name: string, args: string[] = [], env: object = {}) =>
    spawnSync(
      process.execPath,
      [join(import.meta.dirname, `../src/mac/${name}.ts`), ...args],
      {
        encoding: "utf8",
        env: {
          HILO_HOST: HOST,
          HILO_RELAY: "relay.example.test",
          HILO_DIR: dir,
          ...env,
        },
      },
    );
  return {
    dir,
    keys,
    keysPath,
    watchPath,
    acceptedPath,
    clock,
    logs,
    service,
    lata,
    create,
    watch: create(),
    saved,
    verdicts,
    command,
  };
}

test("warns only about a key that this Mac didn't use", async (t) => {
  const { watch, service, logs, verdicts, clock } = setUp(t);
  service.answer = async () => [
    certificate("1", OURS),
    certificate("2", THEIRS),
    certificate("3", THEIRS, NOW - 3 * DAY_MS),
  ];
  await watch.tick();
  assert.deepEqual(verdicts(), [
    ["2", "unexpected"],
    ["3", "before"],
  ]);
  assert.equal(logs.length, 1);
  assert.match(logs[0] ?? "", new RegExp(`didn't request.*${THEIRS}`));
  clock.now += 7 * HOUR_MS;
  await watch.tick();
  assert.equal(service.searches, 2);
  assert.equal(logs.length, 1);
});

test("a certificate that may be backdated isn't taken for an earlier one", async (t) => {
  const { watch, service, verdicts } = setUp(t);
  service.answer = async () => [
    certificate("1", THEIRS, NOW - 2 * DAY_MS),
    certificate("2", THEIRS, NOW - 2 * DAY_MS - 1),
  ];
  await watch.tick();
  assert.deepEqual(verdicts(), [
    ["1", "unexpected"],
    ["2", "before"],
  ]);
});

test("an earlier certificate is hilo's own only if it is for exactly its hostname", async (t) => {
  const { watch, service, clock, verdicts, logs, command } = setUp(t);
  // The commands go by the real time.
  clock.now = Date.now();
  const earlier = (issuer: string, hash: string, names: string[]) => ({
    ...certificate(issuer, hash.repeat(64), NOW - 3 * DAY_MS),
    notAfter: clock.now + DAY_MS,
    names,
  });
  const exact = earlier("exact", "1", [HOST]);
  const others = [
    earlier("wildcard", "2", ["*.example.test"]),
    earlier("extra name", "3", [HOST, "example.test"]),
    earlier("other name", "4", ["other.example.test"]),
    earlier("no names", "5", []),
  ];
  service.answer = async () => [exact, ...others];
  await watch.tick();
  assert.deepEqual(verdicts(), [
    ["exact", "before"],
    ...others.map(({ issuer }) => [issuer, "unexpected"]),
  ]);
  assert.equal(logs.length, others.length);
  for (const { hash } of others) {
    assert.ok(logs.some((line) => line.includes(hash)));
  }

  const { stdout } = command("certificates");
  assert.match(stdout, /NOT REQUESTED BY THIS MAC: 4\n/);
  assert.match(stdout, /From before hilo kept a list of its keys: 1\n/);
  assert.match(command("access", ["reset"]).stdout, /still valid/);
  for (const { hash } of others) command("certificates", ["accept", hash]);
  assert.match(command("certificates").stdout, /No unexpected certificates/);
  assert.doesNotMatch(command("access", ["reset"]).stdout, /still valid/);
});

test("a key that is added during the search counts", async (t) => {
  const { watch, service, keys, logs, saved } = setUp(t);
  service.answer = async () => {
    keys.add(THEIRS);
    return [certificate("1", THEIRS)];
  };
  await watch.tick();
  assert.deepEqual(saved().certificates, []);
  assert.deepEqual(logs, []);
});

test("checks every six hours, also across restarts and after sleep", async (t) => {
  const { watch, create, service, clock } = setUp(t);
  await watch.tick();
  await watch.tick();
  await create().tick();
  assert.equal(service.searches, 1);
  clock.now += 6 * HOUR_MS;
  await create().tick();
  assert.equal(service.searches, 2);
  clock.now += 3 * DAY_MS;
  await watch.tick();
  assert.equal(service.searches, 3);
  // The clock was set back.
  clock.now -= 30 * DAY_MS;
  await watch.tick();
  await create().tick();
  assert.equal(service.searches, 4);
});

test("waits longer after each failure, and as long as it is told", async (t) => {
  const { watch, service, clock, logs, saved } = setUp(t);
  await watch.tick();
  clock.now += 6 * HOUR_MS;
  service.answer = async () => {
    throw new SearchError("refused", { isKeyRefused: true });
  };
  await watch.tick();
  clock.now += 14 * 60_000;
  await watch.tick();
  assert.equal(service.searches, 2);
  clock.now += 60_000;
  await watch.tick();
  clock.now += 29 * 60_000;
  await watch.tick();
  assert.equal(service.searches, 3);
  assert.match(logs.at(-1) ?? "", /could not check.*refused/);
  assert.equal(saved().checked, NOW);
  assert.equal(saved().failure?.isKeyRefused, true);

  service.answer = async () => {
    throw new SearchError("limited", { retryMs: 5 * HOUR_MS });
  };
  clock.now += 60_000;
  await watch.tick();
  clock.now += 5 * HOUR_MS - 1;
  await watch.tick();
  assert.equal(service.searches, 4);
  service.answer = async () => [];
  clock.now += 1;
  await watch.tick();
  assert.equal(saved().failure, null);
});

test("reports a long time without a check", async (t) => {
  const { watch, clock, saved } = setUp(t);
  await watch.tick();
  clock.now += 12 * HOUR_MS;
  await watch.tick();
  assert.deepEqual(saved().gaps, []);
  const from = clock.now;
  clock.now += 12 * HOUR_MS + 1;
  await watch.tick();
  assert.deepEqual(saved().gaps, [{ from, to: clock.now }]);
});

test("reports the time before the first check that worked", async (t) => {
  const { watch, service, clock, saved } = setUp(t);
  service.answer = async () => {
    throw new SearchError("limited");
  };
  await watch.tick();
  clock.now += 10 * DAY_MS;
  service.answer = async () => [];
  await watch.tick();
  assert.deepEqual(saved().gaps, [{ from: NOW, to: clock.now }]);
});

test("doesn't make up a gap when it can't know", async (t) => {
  const { watch, clock, saved, keysPath, watchPath } = setUp(t);
  writeFileSync(keysPath, "damaged");
  clock.now += 10 * DAY_MS;
  await watch.tick();
  assert.deepEqual(saved().gaps, []);
  rmSync(watchPath);
  clock.now += 10 * DAY_MS;
  await watch.tick();
  assert.deepEqual(saved().gaps, []);
  assert.notEqual(saved().lost, null);
});

test("a restart waits as long as the last failure asked", async (t) => {
  const { create, service, clock, saved } = setUp(t);
  const fail = (retryMs?: number) => async () => {
    throw new SearchError("limited", { retryMs });
  };
  service.answer = fail(HOUR_MS);
  for (let minute = 0; minute < 60; minute++) {
    await create().tick();
    clock.now += 60_000;
  }
  assert.equal(service.searches, 1);
  service.answer = fail();
  await create().tick();
  await create().tick();
  assert.equal(service.searches, 2);
  assert.equal(saved().failure?.retryAt, clock.now + 15 * 60_000);
  // Never more than a day, whatever the service says.
  clock.now += 15 * 60_000;
  service.answer = fail(1000 * DAY_MS);
  await create().tick();
  clock.now += DAY_MS;
  service.answer = async () => [];
  await create().tick();
  assert.equal(service.searches, 4);
  assert.equal(saved().failure, null);
  // The clock was set far back, so the saved time means nothing.
  service.answer = fail();
  clock.now += 6 * HOUR_MS;
  await create().tick();
  clock.now -= 30 * DAY_MS;
  await create().tick();
  assert.equal(service.searches, 6);
});

test("keeps an unexpected certificate until it is dealt with", async (t) => {
  const { watch, service, clock, verdicts, acceptedPath, watchPath, saved } =
    setUp(t);
  service.answer = async () => [
    certificate("1", THEIRS),
    certificate("2", THEIRS, NOW - 3 * DAY_MS),
  ];
  await watch.tick();
  service.answer = async () => [];
  clock.now += DAY_MS;
  await watch.tick();
  assert.equal(saved().certificates.length, 2);
  clock.now += 100 * DAY_MS;
  await watch.tick();
  assert.deepEqual(verdicts(), [["1", "unexpected"]]);
  recordReset(acceptedPath, watchPath, clock.now);
  clock.now += DAY_MS;
  await watch.tick();
  assert.deepEqual(verdicts(), []);
});

test("a reset doesn't hide a certificate that is still valid", async (t) => {
  const { watch, service, clock, verdicts, acceptedPath, watchPath } = setUp(t);
  service.answer = async () => [certificate("1", THEIRS)];
  await watch.tick();
  clock.now += DAY_MS;
  recordReset(acceptedPath, watchPath, clock.now);
  await watch.tick();
  assert.deepEqual(verdicts(), [["1", "unexpected"]]);
});

test("a reset doesn't cover what is still valid, or found later", async (t) => {
  const { watch, service, clock, verdicts, acceptedPath, watchPath } = setUp(t);
  service.answer = async () => [
    certificate("1", THEIRS),
    certificate("2", THEIRS, NOW + 50 * DAY_MS),
  ];
  await watch.tick();
  clock.now += 100 * DAY_MS;
  recordReset(acceptedPath, watchPath, clock.now);
  service.answer = async () => [certificate("3", THEIRS, NOW + 60 * DAY_MS)];
  await watch.tick();
  service.answer = async () => [];
  clock.now += 100 * DAY_MS;
  await watch.tick();
  assert.deepEqual(verdicts(), [
    ["3", "unexpected"],
    ["2", "unexpected"],
  ]);
  // Now they have expired, so another reset covers them.
  recordReset(acceptedPath, watchPath, clock.now);
  clock.now += DAY_MS;
  await watch.tick();
  assert.deepEqual(verdicts(), []);
});

test("warns of what a failed search found", async (t) => {
  const { watch, service, logs, saved, verdicts } = setUp(t);
  service.answer = async () => {
    const error = new SearchError("limited");
    error.partial = [certificate("1", THEIRS), certificate("2", OURS)];
    throw error;
  };
  await watch.tick();
  assert.deepEqual(verdicts(), [["1", "unexpected"]]);
  assert.ok(logs.some((line) => line.includes(THEIRS)));
  assert.equal(saved().checked, null);
  assert.equal(saved().failure?.reason, "limited");
});

test("warns even if it can't save", async (t) => {
  const { watch, service, clock, logs, watchPath, verdicts } = setUp(t);
  service.answer = async () => [certificate("1", THEIRS)];
  const warnings = () => logs.filter((line) => line.includes(THEIRS)).length;
  const folder = dirname(watchPath);
  chmodSync(folder, 0o500);
  try {
    await watch.tick();
  } finally {
    chmodSync(folder, 0o700);
  }
  assert.equal(readWatch(watchPath), "missing");
  assert.equal(warnings(), 1);
  // It tries again, without repeating itself.
  clock.now += HOUR_MS;
  await watch.tick();
  assert.deepEqual(verdicts(), [["1", "unexpected"]]);
  assert.equal(warnings(), 1);
});

test("a clock that ran ahead leaves a gap of unknown length", async (t) => {
  const { watch, create, clock, saved, service } = setUp(t);
  for (const [ahead, later] of [
    [20 * HOUR_MS, watch],
    [30 * DAY_MS, create()],
  ] as const) {
    clock.now += ahead;
    await later.tick();
    clock.now -= ahead;
    const searches = service.searches;
    await later.tick();
    assert.equal(service.searches, searches + 1);
    assert.deepEqual(saved().gaps.at(-1), { from: null, to: clock.now });
    clock.now += 6 * HOUR_MS;
  }
});

test("ignores a small correction of the clock", async (t) => {
  const { watch, create, clock, saved, service } = setUp(t);
  await watch.tick();
  clock.now -= 60_000;
  await watch.tick();
  await create().tick();
  assert.equal(service.searches, 1);
  assert.deepEqual(saved().gaps, []);
});

test("says so when there are too many certificates to keep", async (t) => {
  const { watch, service, clock, saved, logs } = setUp(t);
  const many = (from: number) =>
    Array.from({ length: 1000 }, (_, index) =>
      certificate("1", index.toString(16).padStart(64, "0"), from),
    );
  const dropped = () =>
    logs.filter((line) => line.includes("1000 earlier ones were dropped"));
  for (let round = 0; round < 3; round++) {
    assert.equal(round === 0 || saved().lost === null, true);
    assert.equal(dropped().length, 0);
    service.answer = async () => many(NOW + (round + 1) * DAY_MS);
    await watch.tick();
    clock.now += DAY_MS;
  }
  assert.equal(saved().lost, clock.now - DAY_MS);
  assert.equal(dropped().length, 1);
  const { certificates } = saved();
  assert.equal(certificates.length, 2000);
  assert.equal(certificates[0]?.notBefore, NOW + 3 * DAY_MS);
});

test("results that went missing with a damaged list were lost", async (t) => {
  const { watch, saved, keysPath } = setUp(t);
  writeFileSync(keysPath, "damaged");
  await watch.tick();
  assert.equal(saved().lost, NOW);
});

test("without the record of a reset, nothing is covered", async (t) => {
  const { watch, service, clock, verdicts, acceptedPath, watchPath } = setUp(t);
  service.answer = async () => [certificate("1", THEIRS)];
  await watch.tick();
  service.answer = async () => [];
  clock.now += 100 * DAY_MS;
  recordReset(acceptedPath, watchPath, clock.now);
  writeFileSync(acceptedPath, "damaged");
  await watch.tick();
  assert.deepEqual(verdicts(), [["1", "unexpected"]]);
});

test("the same key and expiry are one certificate, with the latest details", async (t) => {
  const { watch, service, clock, verdicts, logs } = setUp(t);
  service.answer = async () => [certificate("1", THEIRS)];
  await watch.tick();
  service.answer = async () => [
    certificate("2", THEIRS),
    certificate("3", THEIRS, NOW + DAY_MS),
  ];
  clock.now += DAY_MS;
  await watch.tick();
  assert.deepEqual(verdicts(), [
    ["2", "unexpected"],
    ["3", "unexpected"],
  ]);
  assert.equal(logs.length, 2);
});

test("one that looks like hilo's own doesn't hide another with the same key and expiry", async (t) => {
  const own = certificate("own", THEIRS, NOW - 3 * DAY_MS);
  const wildcard = { ...own, issuer: "wildcard", names: ["*.example.test"] };
  const later = { ...own, issuer: "later", notBefore: NOW };
  for (const other of [wildcard, later]) {
    // Found together in either order, or by one check after the other.
    for (const checks of [
      [[own, other]],
      [[other, own]],
      [[own], [other]],
      [[other], [own]],
    ]) {
      const { watch, service, clock, verdicts, logs } = setUp(t);
      for (const found of checks) {
        service.answer = async () => found;
        await watch.tick();
        clock.now += DAY_MS;
      }
      assert.deepEqual(verdicts(), [[other.issuer, "unexpected"]]);
      assert.equal(logs.length, 1);
    }
  }
});

test("names that were missing once don't cause a lasting false alarm", async (t) => {
  const earlier = certificate("1", THEIRS, NOW - 3 * DAY_MS);
  const recent = certificate("1", THEIRS, NOW);
  const nameless = { ...earlier, names: [] };
  const wildcard = { ...earlier, names: ["*.example.test"] };
  const otherStart = { ...earlier, notBefore: NOW - 4 * DAY_MS };
  for (const [first, next, verdict, names] of [
    [nameless, [earlier], "before", [HOST]],
    [nameless, [wildcard], "unexpected", wildcard.names],
    [{ ...recent, names: [] }, [recent], "unexpected", [HOST]],
    // These don't say what the names were.
    [nameless, [], "unexpected", []],
    [nameless, [otherStart], "unexpected", []],
    [nameless, [earlier, nameless], "unexpected", []],
  ] as const) {
    const { watch, service, clock, verdicts, saved } = setUp(t);
    service.answer = async () => [{ ...first, names: [...first.names] }];
    await watch.tick();
    assert.deepEqual(verdicts(), [["1", "unexpected"]]);
    service.answer = async () =>
      next.map((each) => ({ ...each, names: [...each.names] }));
    clock.now += DAY_MS;
    await watch.tick();
    assert.deepEqual(verdicts(), [["1", verdict]]);
    assert.deepEqual(saved().certificates[0]?.names, names);
  }
});

test("accepting covers that certificate, not a later one", async (t) => {
  const { watch, service, clock, verdicts, acceptedPath, saved } = setUp(t);
  service.answer = async () => [certificate("1", THEIRS)];
  await watch.tick();
  accept(acceptedPath, saved().certificates);
  assert.deepEqual(verdicts(), [["1", "accepted"]]);
  service.answer = async () => [certificate("2", THEIRS, NOW + 60 * DAY_MS)];
  clock.now += 60 * DAY_MS;
  await watch.tick();
  assert.deepEqual(verdicts(), [
    ["2", "unexpected"],
    ["1", "accepted"],
  ]);
  // Without the decisions, it warns again.
  writeFileSync(acceptedPath, "damaged");
  assert.deepEqual(verdicts(), [
    ["2", "unexpected"],
    ["1", "unexpected"],
  ]);
});

test("says when earlier results were lost, until a reset", async (t) => {
  const { watch, clock, logs, saved, watchPath, acceptedPath } = setUp(t);
  await watch.tick();
  assert.equal(saved().lost, null);
  for (const lose of [
    () => rmSync(watchPath),
    () => writeFileSync(watchPath, "damaged"),
  ]) {
    lose();
    clock.now += DAY_MS;
    await watch.tick();
    assert.equal(saved().lost, clock.now);
    assert.match(logs.at(-1) ?? "", /were lost/);
  }
  clock.now += DAY_MS;
  await watch.tick();
  assert.notEqual(saved().lost, null);
  recordReset(acceptedPath, watchPath, clock.now);
  clock.now += DAY_MS;
  await watch.tick();
  assert.equal(saved().lost, null);
});

test("results that couldn't be saved don't undo a reset", async (t) => {
  const { watch, clock, saved, watchPath, acceptedPath } = setUp(t);
  await watch.tick();
  const fail = async () => {
    writeFileSync(watchPath, "damaged");
    clock.now += DAY_MS;
    chmodSync(dirname(watchPath), 0o500);
    try {
      await watch.tick();
    } finally {
      chmodSync(dirname(watchPath), 0o700);
    }
  };
  await fail();
  clock.now += HOUR_MS;
  recordReset(acceptedPath, watchPath, clock.now);
  clock.now += DAY_MS;
  await watch.tick();
  assert.equal(saved().lost, null);
  // Without a reset, it stays known.
  await fail();
  const lost = clock.now;
  clock.now += DAY_MS;
  await watch.tick();
  assert.equal(saved().lost, lost);
});

test("after losing the list of keys, an earlier certificate is unexpected", async (t) => {
  const { watch, service, clock, verdicts, keysPath } = setUp(t);
  service.answer = async () => [certificate("1", THEIRS, NOW - 3 * DAY_MS)];
  await watch.tick();
  assert.deepEqual(verdicts(), [["1", "before"]]);
  rmSync(keysPath);
  clock.now += DAY_MS;
  await watch.tick();
  assert.deepEqual(verdicts(), [["1", "unexpected"]]);
});

test("alerts once to what it finds, and then once a day while it is valid", async (t) => {
  const { watch, create, service, lata, clock, acceptedPath, saved } = setUp(t);
  service.answer = async () => [certificate("own", OURS)];
  await watch.tick();
  assert.equal(lata.alerts, 0);
  const next = async (alerts: number, by = watch) => {
    lata.alerts = 0;
    clock.now += 6 * HOUR_MS;
    await by.tick();
    assert.equal(lata.alerts, alerts);
  };
  const first = certificate("1", THEIRS);
  const second = certificate("2", "c".repeat(64));
  const third = certificate("3", "d".repeat(64));
  service.answer = async () => [first, second];
  await next(1);
  await next(0);
  await next(0, create());
  // One that is new doesn't wait, also after the others were accepted.
  accept(acceptedPath, [first, second]);
  service.answer = async () => [first, second, third];
  await next(1);
  for (const alerts of [0, 0, 0, 1, 0]) await next(alerts);
  // Expired, but not dealt with.
  service.answer = async () => [];
  clock.now += 100 * DAY_MS;
  await next(0);
  assert.equal(saved().certificates.length, 1);
});

test("tries an alert again if it didn't go out", async (t) => {
  const { watch, service, lata, clock, logs, saved } = setUp(t);
  service.answer = async () => [certificate("1", THEIRS)];
  const answers = [
    async () => false,
    async () => {
      throw new RefusedError("lata refused the request.");
    },
    async () => true,
    async () => true,
  ];
  for (const answer of answers) {
    lata.answer = answer;
    await watch.tick();
    clock.now += 6 * HOUR_MS;
  }
  assert.equal(lata.alerts, 3);
  assert.ok(logs.some((line) => /could not alert.*Update lata/.test(line)));
  assert.equal(saved().failure, null);
});

test("alerts even if the search failed or nothing can be saved", async (t) => {
  const { watch, service, lata, clock, watchPath, saved } = setUp(t);
  service.answer = async () => {
    const error = new SearchError("limited");
    error.partial = [certificate("1", THEIRS)];
    throw error;
  };
  const folder = dirname(watchPath);
  chmodSync(folder, 0o500);
  try {
    await watch.tick();
  } finally {
    chmodSync(folder, 0o700);
  }
  assert.equal(lata.alerts, 1);
  // hilo still knows that, though it couldn't save it.
  clock.now += HOUR_MS;
  await watch.tick();
  clock.now += HOUR_MS;
  await watch.tick();
  assert.equal(lata.alerts, 1);
  assert.equal(saved().reported?.length, 1);
});

test("saves what it found before it waits for lata", async (t) => {
  const { watch, create, service, lata, clock, saved } = setUp(t);
  service.answer = async () => [certificate("1", THEIRS)];
  lata.answer = async () => {
    assert.equal(saved().certificates.length, 1);
    // As if hilo stopped now.
    return new Promise(() => {});
  };
  void watch.tick();
  await new Promise(setImmediate);
  assert.equal(lata.alerts, 1);
  // It is alerted as soon as hilo starts again, without another search.
  lata.answer = async () => true;
  clock.now += 60_000;
  await create().tick();
  await create().tick();
  assert.equal(lata.alerts, 2);
  assert.equal(service.searches, 1);
});

test("an alert that didn't reach lata is tried again within minutes", async (t) => {
  const { watch, service, lata, clock, logs, acceptedPath } = setUp(t);
  service.answer = async () => [certificate("1", THEIRS)];
  const next = async () => {
    clock.now += 60_000;
    await watch.tick();
    return lata.alerts;
  };
  lata.answer = async () => {
    throw new LataError("lata is busy. Try again.");
  };
  await watch.tick();
  assert.equal(await next(), 2);
  assert.equal(await next(), 3);
  assert.equal(logs.filter((line) => /could not alert/.test(line)).length, 1);
  lata.answer = async () => true;
  assert.equal(await next(), 4);
  assert.equal(await next(), 4);
  assert.equal(service.searches, 1);
  // Not one that the user has dealt with by then.
  const other = certificate("2", "c".repeat(64));
  service.answer = async () => [other];
  lata.answer = async () => {
    throw new LataError("lata is busy. Try again.");
  };
  clock.now += 6 * HOUR_MS;
  await watch.tick();
  assert.equal(lata.alerts, 5);
  accept(acceptedPath, [other]);
  assert.equal(await next(), 5);
});

test("reads results from before alerts were saved", async (t) => {
  const { watch, service, lata, clock, saved, watchPath, logs } = setUp(t);
  service.answer = async () => [certificate("1", THEIRS)];
  await watch.tick();
  const { reported: _, ...older } = saved();
  writeFileSync(watchPath, JSON.stringify(older));
  clock.now += 6 * HOUR_MS;
  await watch.tick();
  assert.equal(lata.alerts, 2);
  assert.equal(saved().lost, null);
  assert.ok(!logs.some((line) => line.includes("lost")));
});

test("stopping leaves nothing scheduled or saved", async (t) => {
  const { watch, service, watchPath, logs } = setUp(t);
  const timers = () =>
    process.getActiveResourcesInfo().filter((name) => name === "Timeout");
  const before = timers().length;
  let finish = (_error: Error) => {};
  service.answer = () =>
    new Promise((_, reject) => {
      finish = reject;
    });
  watch.start();
  watch.stop();
  finish(new Error("stopped"));
  await new Promise(setImmediate);
  assert.equal(timers().length, before);
  assert.equal(readWatch(watchPath), "missing");
  assert.deepEqual(logs, []);
});

test("the command shows, accepts and forgets", async (t) => {
  const { watch, service, command, verdicts, clock } = setUp(t);
  clock.now = Date.now();
  service.answer = async () => [certificate("1", THEIRS)];
  await watch.tick();
  // HILO_ACME isn't set, which means staging for the service.
  const listed = command("certificates");
  assert.match(listed.stdout, /NOT REQUESTED BY THIS MAC: 1/);
  assert.match(listed.stdout, new RegExp(THEIRS));
  assert.match(listed.stdout, /keys are on record since/);
  const wrong = command("certificates", ["accept", OURS]);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /no certificate with that key hash/);
  assert.equal(command("certificates", ["accept", THEIRS]).status, 0);
  assert.deepEqual(verdicts(), [["1", "accepted"]]);
  const after = command("certificates").stdout;
  assert.match(after, /No unexpected certificates/);
  assert.match(after, /Accepted by you: 1/);
});

test("the command tells expired from valid, and hides what a reset covers", async (t) => {
  const { watch, service, command, clock } = setUp(t);
  const start = Date.now();
  const expired = {
    ...certificate("Old CA", THEIRS, NOW + HOUR_MS),
    notAfter: start - HOUR_MS,
  };
  const valid = certificate("New CA", THEIRS, start);
  clock.now = start - 2 * HOUR_MS;
  service.answer = async () => [expired, valid];
  await watch.tick();
  const both = command("certificates").stdout;
  assert.match(both, /NOT REQUESTED BY THIS MAC: 1\n/);
  assert.match(both, /but expired: 1\n/);

  // The valid one has the same key, and must stay.
  assert.match(
    command("certificates", ["dismiss", THEIRS]).stdout,
    /Dismissed.*Old CA/s,
  );
  const dismissed = command("certificates").stdout;
  assert.match(dismissed, /NOT REQUESTED BY THIS MAC: 1\n/);
  assert.doesNotMatch(dismissed, /but expired/);
});

test("the command doesn't dismiss a valid one, or show what a reset covers", async (t) => {
  const { watch, service, command, clock, watchPath } = setUp(t);
  const start = Date.now();
  clock.now = start;
  service.answer = async () => [certificate("1", THEIRS, start)];
  await watch.tick();
  const refused = command("certificates", ["dismiss", THEIRS]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /hasn't expired/);
  // As if time had passed, with results lost too.
  const results = readWatch(watchPath) as Watch;
  const [found] = results.certificates;
  assert.ok(found);
  found.notAfter = start - 1;
  writeFileSync(watchPath, JSON.stringify({ ...results, lost: start }));
  assert.match(command("certificates").stdout, /but expired: 1/);
  assert.match(command("certificates").stdout, /results were lost/);
  command("access", ["reset"]);
  const { stdout } = command("certificates");
  assert.match(stdout, /No unexpected certificates/);
  assert.doesNotMatch(stdout, /but expired|were lost/);
});

test("the command doesn't take old results for good news", async (t) => {
  const { watch, command, clock } = setUp(t);
  for (const age of [13 * HOUR_MS, -HOUR_MS]) {
    clock.now = Date.now() - age;
    await watch.tick();
    const result = command("certificates");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /hasn't checked in the last 12 hours/);
    assert.doesNotMatch(result.stdout, /No unexpected/);
  }
});

test("the command doesn't take missing records for good news", (t) => {
  const { command, keysPath } = setUp(t);
  const elsewhere = command("certificates", [], {
    HILO_HOST: "other.example.test",
  });
  assert.equal(elsewhere.status, 1);
  assert.match(elsewhere.stderr, /Check HILO_HOST and HILO_DIR/);
  const unchecked = command("certificates");
  assert.equal(unchecked.status, 1);
  assert.match(unchecked.stderr, /hasn't checked/);
  for (const { stdout } of [elsewhere, unchecked]) {
    assert.doesNotMatch(stdout, /No unexpected/);
  }
  assert.equal(statSync(keysPath).mode & 0o777, 0o600);
});

test("the command doesn't take an API key outside a terminal", (t) => {
  const { command, dir } = setUp(t);
  for (const args of [["key"], ["key", "some-api-key"]]) {
    const result = command("certificates", args);
    assert.equal(result.status, 1);
  }
  const path = join(dir, "sslmate-key");
  writeFileSync(path, "some-api-key\n");
  const { stdout } = command("certificates", ["key", "remove"]);
  assert.match(stdout, /Removed/);
  assert.throws(() => readFileSync(path), /ENOENT/);
});

test("resetting access warns of a certificate that is still valid", async (t) => {
  const { watch, service, command, clock } = setUp(t);
  clock.now = Date.now();
  await watch.tick();
  assert.doesNotMatch(command("access", ["reset"]).stdout, /still valid/);
  service.answer = async () => [certificate("1", THEIRS, Date.now())];
  clock.now += DAY_MS;
  await watch.tick();
  assert.match(command("access", ["reset"]).stdout, /still valid/);
});

test("resetting access says so even if the certificate records fail", (t) => {
  const { command, acceptedPath, watchPath } = setUp(t);
  // Folders in their place can't be read or replaced.
  for (const path of [acceptedPath, watchPath])
    mkdirSync(join(path, "x"), { recursive: true });
  const { status, stdout, stderr } = command("access", ["reset"]);
  assert.equal(status, 1);
  assert.match(stdout, /All access revoked.*outbox -- stop/s);
  assert.match(stderr, /couldn't save that/);
  assert.match(stderr, /couldn't read.*Before you connect agents again/s);
});

test("resetting access is recorded only where hilo has checked", async (t) => {
  const { command, acceptedPath, keysPath, watch, watchPath } = setUp(t);
  assert.equal(command("access", ["reset"]).status, 0);
  assert.equal(readDecisions(acceptedPath).reset, null);
  await watch.tick();
  assert.equal(command("access", ["reset"]).status, 0);
  assert.notEqual(readDecisions(acceptedPath).reset, null);
  rmSync(acceptedPath);
  rmSync(keysPath);
  rmSync(watchPath);
  assert.equal(command("access", ["reset"]).status, 0);
  assert.throws(() => execFileSync("cat", [acceptedPath], { stdio: "ignore" }));
});
