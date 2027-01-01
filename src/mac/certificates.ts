import { rmSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { readKeyFile } from "../front/certificate-keys.ts";
import {
  accept,
  coveredBy,
  type FoundCertificate,
  isLost,
  isRecent,
  judge,
  readDecisions,
  readWatch,
  type Verdict,
} from "../front/certificate-records.ts";
import { readIfExists, writePrivate } from "../front/files.ts";
import { loadConfigOrExit } from "./config.ts";

const USAGE = `Usage: npm run certificates -- <command>

  list               Show what hilo found in the public certificate logs (default)
  accept <key hash>  Stop warning about a certificate that you recognize
  dismiss <key hash> Stop listing one that has expired, once you have dealt with it
  key                Save an API key for SSLMate's Certificate Search API (optional)
  key remove         Delete it`;

// A full disk, for example.
process.on("uncaughtException", (error) => {
  console.error(error.message);
  process.exit(1);
});

// Always the production files, whatever HILO_ACME says. Only those certificates
// are checked, and the setting is easy to forget here.
const { host, dir, productionPaths, sslmateKeyPath } = loadConfigOrExit();
const date = (time: number) => new Date(time).toLocaleString();
/** Some of this came from the internet, and could change what a terminal shows. */
const print = (text: string) =>
  console.log(text.replace(/[^\P{C}\n]|[\p{Zl}\p{Zp}]/gu, ""));

function fail(message: string): void {
  console.error(message);
  process.exitCode = 1;
}

const isExpired = ({ notAfter }: FoundCertificate) => notAfter < Date.now();

function describe({
  hash,
  notBefore,
  notAfter,
  names,
  issuer,
}: FoundCertificate): string {
  return `  Key hash   ${hash}
  Issued by  ${issuer ?? "unknown"}
  Names      ${names.join(", ") || "unknown"}
  Valid      ${date(notBefore)} to ${date(notAfter)}
`;
}

function list(): void {
  print(`Hostname: ${host}\nFolder:   ${dir}\n`);
  const keys = readKeyFile(productionPaths.keys);
  const watch = readWatch(productionPaths.watch);
  if (keys === "missing" && watch === "missing") {
    fail(
      "hilo has no records for this hostname in this folder, so this says nothing about your certificates. Check HILO_HOST and HILO_DIR. If they are right, start hilo with HILO_ACME=production first.",
    );
    return;
  }
  if (typeof keys === "string") {
    print(
      `The list of this Mac's keys is ${keys}. hilo starts a new one when it next checks.`,
    );
  } else if (keys.since === 0) {
    print(
      "hilo doesn't know since when it has this Mac's keys, so it may warn about its own earlier certificates.",
    );
  } else {
    print(`This Mac's keys are on record since ${date(keys.since)}.`);
  }
  print(
    readIfExists(sslmateKeyPath) === undefined
      ? "SSLMate API key: none (optional)"
      : "SSLMate API key: saved",
  );
  if (typeof watch === "string") {
    fail(
      watch === "missing"
        ? "hilo hasn't checked the certificate logs yet. It does when it runs with HILO_ACME=production."
        : "The results of the checks are damaged. hilo starts again when it next checks.",
    );
    return;
  }

  const { checked, failure, gaps, lost, certificates } = watch;
  const decisions = readDecisions(productionPaths.accepted);
  print(`Last successful check: ${checked === null ? "none" : date(checked)}`);
  if (failure) {
    print(`The latest check failed, ${date(failure.at)}: ${failure.reason}`);
    if (failure.isKeyRefused) {
      print(
        "To replace the key, run npm run certificates -- key. To check without one, run npm run certificates -- key remove.",
      );
    }
  }
  if (lost !== null && isLost(watch, decisions)) {
    print(
      `Some earlier results were lost, noticed ${date(lost)}. They may have included certificates that have expired since.`,
    );
  }
  for (const { from, to } of gaps) {
    print(
      `Not checked from ${from === null ? "an unknown time (the clock was wrong)" : date(from)} to ${date(to)}. A certificate that expired in that time wouldn't show here.`,
    );
  }

  const since = typeof keys === "string" ? 0 : keys.since;
  const isCovered = coveredBy(decisions);
  const withVerdict = (verdict: Verdict, isValid = true) =>
    certificates.filter(
      (each) =>
        judge(each, host, since, decisions) === verdict &&
        isExpired(each) !== isValid,
    );
  const unexpected = withVerdict("unexpected");
  const expired = withVerdict("unexpected", false).filter(
    (each) => !isCovered(each),
  );
  const before = withVerdict("before");
  const accepted = withVerdict("accepted");

  if (unexpected.length > 0) {
    print(`
NOT REQUESTED BY THIS MAC: ${unexpected.length}
`);
    for (const each of unexpected) print(describe(each));
    print(`Someone may be able to intercept hilo. If you recognize one, for example because
your DNS provider issued it, run npm run certificates -- accept <key hash>.
If not, see "If you find a certificate you don't recognize" in
docs/privacy-and-security.md.`);
  }
  if (expired.length > 0) {
    print(`
Not requested by this Mac, but expired: ${expired.length}
`);
    for (const each of expired) print(describe(each));
    print(`Nobody can use these any more, but someone may have intercepted hilo before they
expired. If you don't recognize one, and haven't dealt with it, see "If you find a
certificate you don't recognize" in docs/privacy-and-security.md. If you have, run
npm run certificates -- dismiss <key hash>.`);
  }
  if (unexpected.length + expired.length === 0 && isRecent(watch)) {
    print("\nNo unexpected certificates found.");
  }
  if (!isRecent(watch)) {
    console.log();
    fail(
      "hilo hasn't checked in the last 12 hours, so there may be certificates that this doesn't show. Check that it is running with HILO_ACME=production, and look for errors in its log.",
    );
  }
  if (before.length > 0) {
    print(`
From before hilo kept a list of its keys: ${before.length}
Probably this Mac's own. hilo doesn't warn about these, so check that you
recognize the dates and issuer.
`);
    for (const each of before) print(describe(each));
  }
  if (accepted.length > 0) {
    print(`\nAccepted by you: ${accepted.length}\n`);
    for (const each of accepted) print(describe(each));
  }
}

const NOT_FOUND = `hilo found no certificate with that key hash for ${host}, in ${dir}. See npm run certificates.`;

function withKey(hash: string): FoundCertificate[] {
  const watch = readWatch(productionPaths.watch);
  if (typeof watch === "string") return [];
  return watch.certificates.filter((each) => each.hash === hash.toLowerCase());
}

/** Only expired ones, because others for the same key can still be used. */
function dismiss(hash = ""): void {
  const found = withKey(hash);
  const expired = found.filter(isExpired);
  if (expired.length === 0) {
    fail(
      found.length > 0
        ? "That certificate hasn't expired, so someone could still use it. Nothing changed."
        : NOT_FOUND,
    );
    return;
  }
  accept(productionPaths.accepted, expired);
  console.log("Dismissed:\n");
  for (const each of expired) print(describe(each));
}

function acceptKey(hash = ""): void {
  const found = withKey(hash);
  if (found.length === 0) {
    fail(NOT_FOUND);
    return;
  }
  accept(productionPaths.accepted, found);
  console.log("Accepted. hilo won't warn about it any more:\n");
  for (const each of found) print(describe(each));
}

async function saveKey(): Promise<void> {
  // An argument or a pipe could leave the key in the shell's history.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    fail("Run this yourself, in a terminal.");
    return;
  }
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const input = createInterface({
    input: process.stdin,
    output: silent,
    terminal: true,
    historySize: 0,
  });
  input.once("SIGINT", () => {
    console.log("\nNothing changed.");
    process.exit(1);
  });
  process.stdout.write("SSLMate API key (it won't show as you type): ");
  const key = (await input.question("")).trim();
  input.close();
  console.log();
  if (!/^[\x21-\x7e]{8,200}$/.test(key)) {
    fail("That doesn't look like an API key. Nothing changed.");
    return;
  }
  writePrivate(sslmateKeyPath, `${key}\n`);
  console.log(
    "Saved. hilo uses it from the next check on, and npm run certificates shows if SSLMate refuses it.",
  );
}

function removeKey(): void {
  const hadKey = readIfExists(sslmateKeyPath) !== undefined;
  rmSync(sslmateKeyPath, { force: true });
  console.log(hadKey ? "Removed." : "There was none.");
}

const [command = "list", argument, ...rest] = process.argv.slice(2);
if (command === "list" && argument === undefined) list();
else if (command === "accept" && rest.length === 0) acceptKey(argument);
else if (command === "dismiss" && rest.length === 0) dismiss(argument);
else if (command === "key" && argument === undefined) await saveKey();
else if (command === "key" && argument === "remove") removeKey();
else fail(USAGE);
