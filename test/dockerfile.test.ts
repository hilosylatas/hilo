import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("the relay starts with only what its image has", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hilo-image-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const [, image = ""] = readFileSync("Dockerfile", "utf8")
    .split(/^FROM .*$/m)
    .slice(-2);
  const copies = [
    ...image.matchAll(/^COPY (?:--from=install \/app\/)?(\S+) (\S+)$/gm),
  ];
  assert.equal(copies.length, image.match(/^COPY /gm)?.length);
  for (const [, from = "", to = ""] of copies) {
    cpSync(from, to === "./" ? join(dir, from) : join(dir, to), {
      recursive: true,
    });
  }
  const { status, stderr } = spawnSync(
    process.execPath,
    [join(dir, "src", "relay", "main.ts")],
    { cwd: dir, env: {}, encoding: "utf8", timeout: 10_000 },
  );
  // It loaded everything, and stopped only because it has no settings.
  assert.equal(status, 1);
  assert.match(stderr, /HILO_ROUTES/);
});
