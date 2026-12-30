import { readGrants } from "../front/grants.ts";
import { CLAUDE_CODE_ID, CLIENT_ID } from "../front/oauth.ts";
import { SignInFiles } from "../front/sign-in-files.ts";
import { loadConfigOrExit } from "./config.ts";

const USAGE = `Usage: npm run access -- <command>

  passkey  Print a link for adding a passkey. It works once, for 10 minutes
  list     Show passkeys, agents, and the access you granted
  add-agent <name> <callback address>
           Let an agent other than Claude ask for access, and print its secret
  remove-agent <client ID>
           Remove an agent, and revoke its access
  revoke   Revoke the access of every agent
  reset    Do that, and forget all passkeys too, for example after losing a device`;

// A damaged file, for example.
process.on("uncaughtException", (error) => {
  console.error(error.message);
  process.exit(1);
});

const { host, dir } = loadConfigOrExit();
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
    files.forgetPasskeys();
    files.revokeGrants();
    console.log(`All access revoked, and all passkeys forgotten. ${QUEUED}`);
    break;
  default:
    console.error(USAGE);
    process.exitCode = 1;
}
