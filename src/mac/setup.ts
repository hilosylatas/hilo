import { createHash, randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { registerAccount } from "../front/acme.ts";
import { readIfExists, writePrivate } from "../front/files.ts";
import { CLIENT_ID } from "../front/oauth.ts";
import { SignInFiles } from "../front/sign-in-files.ts";
import { loadConfigOrExit, orExit, realDataFolder } from "./config.ts";

// Safe to run again: it keeps an existing key, client secret and account.
const { values } = parseArgs({
  options: {
    "agree-tos": { type: "boolean" },
    "new-secret": { type: "boolean" },
  },
});
const { host, environment, dir, keyPath } = loadConfigOrExit();
orExit(() => realDataFolder(dir));

let key = readIfExists(keyPath)?.trim();
if (!key) {
  key = randomBytes(32).toString("base64url");
  writePrivate(keyPath, `${key}\n`);
}
const hash = createHash("sha256").update(key).digest("hex");
console.log(`Relay setting (safe to share; it contains only a hash):

  HILO_ROUTES=${host}=${hash}
`);

const files = new SignInFiles(dir, host);
if (values["new-secret"] || !files.hasClientSecret()) {
  console.log(`To connect Claude, add a custom connector with your own OAuth client. Save the
secret now: it isn't shown again, and only a hash is kept.

  URL            https://${host}/mcp
  Client ID      ${CLIENT_ID}
  Client secret  ${files.createClientSecret()}
`);
}

if (values["agree-tos"]) {
  const account = await registerAccount(dir, environment);
  console.log(`DNS records that let only this Mac's ${environment} account get certificates:

  ${host}. CAA 0 issue "letsencrypt.org;accounturi=${account};validationmethods=tls-alpn-01"
  ${host}. CAA 0 issuewild ";"
`);
} else {
  console.log(`Next, read the Let's Encrypt subscriber agreement (https://letsencrypt.org/repository/).
If you agree to it, run this again with: npm run setup -- --agree-tos`);
}
