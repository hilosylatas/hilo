import { createInterface } from "node:readline/promises";
import { readKeyFile } from "../front/certificate-keys.ts";
import {
  judge,
  readDecisions,
  readWatch,
} from "../front/certificate-records.ts";
import { readGrants } from "../front/grants.ts";
import { CLAUDE_CODE_ID, CLIENT_ID } from "../front/oauth.ts";
import { SignInFiles } from "../front/sign-in-files.ts";
import { loadConfigOrExit } from "./config.ts";
import { attempt, resetAccess, saveReset } from "./reset.ts";
import { resume } from "./resume.ts";

const USAGE = `Usage: npm run access -- <command>

  passkey  Print a link for adding a passkey. It works once, for 10 minutes
  list     Show passkeys, agents, and the access you granted
  add-agent <name> <callback address>
           Let an agent other than Claude ask for access, and print its secret
  remove-agent <client ID>
           Remove an agent, and revoke its access
  revoke   Revoke the access of every agent
  reset    Do that, and forget all passkeys too, for example after losing a device
  resume   Turn on the access of agents to lata, after pausing it or the first
           time. If someone may have intercepted hilo, this first pauses it
           and does a reset`;

// A damaged file, for example.
process.on("uncaughtException", (error) => {
  console.error(error.message);
  process.exit(1);
});

const config = loadConfigOrExit();
const { host, dir, productionPaths } = config;
const files = new SignInFiles(dir, host);
const date = (time: number) => new Date(time).toLocaleString();

function list(): void {
  const passkeys = files.passkeys();
  const agents = files.agents();
  const names = new Map([
    [CLIENT_ID, "Claude"],
    [CLAUDE_CODE_ID, "Claude Code"],
    ...agents.map(({ id, name }): [string, string] => [id, name]),
  ]);
  console.log(`Passkeys: ${passkeys.length || "none"}`);
  for (const { created } of passkeys) console.log(`  added ${date(created)}`);
  console.log(`Agents added: ${agents.length || "none"}`);
  for (const { id, name, callback } of agents) {
    console.log(`  ${name}, client ID ${id}, returns to ${callback}`);
  }
  // Removing an agent leaves its grants in the file, but they no longer work.
  const grants = readGrants(files).filter(({ client }) => names.has(client));
  console.log(`Access granted: ${grants.length || "none"}`);
  for (const { client, created, refreshed } of grants) {
    console.log(
      `  ${names.get(client)}, approved ${date(created)}, last renewed ${date(refreshed)}`,
    );
  }
}

function addAgent(name = "", callback = ""): void {
  try {
    const { id, secret } = files.addAgent(name, callback);
    console.log(`Added. Save the secret now: it isn't shown again, and only a hash is kept.

  URL            https://${host}/mcp
  Client ID      ${id}
  Client secret  ${secret}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

function removeAgent(id = ""): void {
  if (files.removeAgent(id)) {
    console.log(`Removed. Its access is revoked. ${QUEUED}`);
    return;
  }
  console.error("No agent has that client ID. See npm run access -- list.");
  process.exitCode = 1;
}

/** A reset doesn't help for long if someone can still intercept hilo. */
function warnOfCertificates(): void {
  const keys = readKeyFile(productionPaths.keys);
  const watch = readWatch(productionPaths.watch);
  if (typeof watch === "string") return;
  const since = typeof keys === "string" ? 0 : keys.since;
  const decisions = readDecisions(productionPaths.accepted);
  const isOpen = watch.certificates.some(
    (each) =>
      each.notAfter >= Date.now() &&
      judge(each, host, since, decisions) === "unexpected",
  );
  if (!isOpen) return;
  console.log(`
hilo found a certificate that this Mac didn't request, and it is still valid.
Someone may be able to intercept new access too. Before you connect agents
again, run npm run certificates.`);
}

/** A program could answer for the user. This only makes it less easy. */
async function confirm(): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.log("Run this yourself, in a terminal.");
    return false;
  }
  const input = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const answer = await input.question("Type yes to go on: ");
  input.close();
  return answer.trim().toLowerCase() === "yes";
}

/** lata doesn't know which agent asked for a text, or that its access was revoked. */
const QUEUED =
  "Texts that agents already asked to send can still go out. To cancel all that haven't, run this in the lata folder: npm run outbox -- stop";

const [command, ...args] = process.argv.slice(2);
switch (command) {
  case "passkey":
    console.log(`Open this link on a device that should approve connections. It works once, for 10 minutes:

  https://${host}/enroll#${files.createEnrollCode()}`);
    break;
  case "list":
    list();
    break;
  case "add-agent":
    addAgent(...args);
    break;
  case "remove-agent":
    removeAgent(args[0]);
    break;
  case "revoke":
    files.revokeGrants();
    console.log(
      `All access revoked. Each agent must ask for it again. ${QUEUED}`,
    );
    break;
  case "reset":
    resetAccess(files);
    // First, because what follows can fail, and this is what matters most.
    console.log(`All access revoked, and all passkeys forgotten. ${QUEUED}`);
    saveReset(productionPaths);
    attempt(
      warnOfCertificates,
      "Access is reset, but hilo couldn't read its certificate records. Someone may be able to intercept new access too. Before you connect agents again, run npm run certificates.",
    );
    break;
  case "resume":
    if (!(await resume({ ...config, files, print: console.log, confirm }))) {
      process.exitCode = 1;
    }
    break;
  default:
    console.error(USAGE);
    process.exitCode = 1;
}
