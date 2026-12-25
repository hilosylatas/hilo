import { rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseFile, readIfExists, writePrivate } from "./files.ts";
import { type Passkey, passkeySchema } from "./passkey.ts";
import { hashSecret, matchesHash, newSecret } from "./secrets.ts";

const ENROLL_MS = 10 * 60 * 1000;
const MAX_PASSKEYS = 10;
const MAX_AGENTS = 20;

const codeSchema = z.object({ hash: z.string(), expires: z.number() });
const passkeysSchema = z.array(passkeySchema);
const periodsSchema = z.object({ grants: z.string(), passkeys: z.string() });

/** Where an agent's sign-in returns to. Compared exactly, so only one spelling. */
function isCallback(text: string): boolean {
  const url = URL.parse(text);
  if (!url || url.href !== text || text.includes("#")) return false;
  if (url.username || url.password) return false;
  const local = ["localhost", "127.0.0.1"].includes(url.hostname);
  return url.protocol === "https:" || (url.protocol === "http:" && local);
}

const newAgentSchema = z.object({
  name: z
    .string()
    .trim()
    // One alphabet, so that a name can't look like another but differ.
    .regex(
      /^[\p{Script=Latin}\d][\p{Script=Latin}\d .,_()'-]{0,59}$/u,
      "must be up to 60 Latin letters, digits, spaces or simple punctuation",
    ),
  callback: z
    .string()
    .max(500)
    .refine(
      isCallback,
      "must be a complete https:// address, or http:// on localhost",
    ),
});
const agentSchema = newAgentSchema.extend({
  id: z.string().regex(/^agent-[\w-]{12}$/),
  secret: z.string(),
  created: z.number(),
});
/** An agent, other than Claude, that the user lets ask for access. */
export type Agent = z.infer<typeof agentSchema>;

/**
 * What the front end and the commands on the Mac share. Files are read each
 * time, so a command takes effect without a restart. Secrets are stored only
 * as hashes.
 */
export class SignInFiles {
  readonly grantsPath: string;
  readonly #secretPath: string;
  readonly #codePath: string;
  readonly #passkeysPath: string;
  readonly #periodsPath: string;
  readonly #agentsPath: string;
  readonly #now: () => number;

  /** Passkeys work for one hostname only, so each hostname has a folder. */
  constructor(dir: string, host: string, now = Date.now) {
    const folder = join(dir, "sign-in", host);
    this.grantsPath = join(folder, "grants.json");
    this.#secretPath = join(folder, "client-secret-hash");
    this.#codePath = join(folder, "enroll-code.json");
    this.#passkeysPath = join(folder, "passkeys.json");
    this.#periodsPath = join(folder, "periods.json");
    this.#agentsPath = join(folder, "agents.json");
    this.#now = now;
  }

  hasClientSecret(): boolean {
    return readIfExists(this.#secretPath) !== undefined;
  }

  createClientSecret(): string {
    const secret = newSecret();
    writePrivate(this.#secretPath, `${hashSecret(secret)}\n`);
    return secret;
  }

  isClientSecret(secret: string): boolean {
    const hash = readIfExists(this.#secretPath)?.trim();
    return hash !== undefined && matchesHash(secret, hash);
  }

  agents(): Agent[] {
    const saved = readIfExists(this.#agentsPath);
    return saved !== undefined ? parseFile(saved, z.array(agentSchema)) : [];
  }

  /** Only the commands change agents, so they can't clash with the front end. */
  addAgent(name: string, callback: string): { id: string; secret: string } {
    const parsed = newAgentSchema.safeParse({ name, callback });
    if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
    const agents = this.agents();
    const wanted = parsed.data.name.toLowerCase();
    if (wanted.startsWith("claude")) {
      throw new Error("Names starting with Claude are reserved.");
    }
    if (agents.some((agent) => agent.name.toLowerCase() === wanted)) {
      throw new Error("Another agent already has that name.");
    }
    if (agents.length >= MAX_AGENTS) throw new Error("Too many agents.");
    // Never reused, so an agent's old access can't come back.
    const id = `agent-${newSecret(9)}`;
    const secret = newSecret();
    const created = this.#now();
    this.#saveAgents([
      ...agents,
      { ...parsed.data, id, secret: hashSecret(secret), created },
    ]);
    return { id, secret };
  }

  /** Ends its access too, because the front end knows only listed agents. */
  removeAgent(id: string): boolean {
    const agents = this.agents();
    const others = agents.filter((agent) => agent.id !== id);
    if (others.length < agents.length) this.#saveAgents(others);
    return others.length < agents.length;
  }

  #saveAgents(agents: Agent[]): void {
    writePrivate(this.#agentsPath, JSON.stringify(agents, null, 2));
  }

  /** Allows one new passkey. Replaces an unused earlier code. */
  createEnrollCode(): string {
    const code = newSecret(16);
    const expires = this.#now() + ENROLL_MS;
    const content = JSON.stringify({ hash: hashSecret(code), expires });
    writePrivate(this.#codePath, content);
    return code;
  }

  isEnrollCode(code: string): boolean {
    const saved = readIfExists(this.#codePath);
    if (saved === undefined) return false;
    const { hash, expires } = parseFile(saved, codeSchema);
    return this.#now() < expires && matchesHash(code, hash);
  }

  passkeys(): Passkey[] {
    const saved = readIfExists(this.#passkeysPath);
    const passkeys =
      saved !== undefined ? parseFile(saved, passkeysSchema) : [];
    const current = this.periods().passkeys;
    return passkeys.filter(({ period }) => period === current);
  }

  /** Uses up the code first, so that a failure can't leave it working. */
  enroll(passkey: { id: string; publicKey: string }): void {
    // Read before the code goes, so that a reset at this moment still counts.
    const period = this.periods().passkeys;
    rmSync(this.#codePath);
    const others = this.passkeys().filter(({ id }) => id !== passkey.id);
    const all = [...others, { ...passkey, created: this.#now(), period }];
    writePrivate(
      this.#passkeysPath,
      JSON.stringify(all.slice(-MAX_PASSKEYS), null, 2),
    );
  }

  /**
   * Random names for the current periods. Access and passkeys count only in the
   * period they were made in, so starting a new one ends them all, whatever the
   * clock says. Only the commands write this, so the front end can't undo it by
   * saving at the same moment. It also covers approvals that only the front
   * end's memory knows about.
   */
  periods(): z.infer<typeof periodsSchema> {
    const saved = readIfExists(this.#periodsPath);
    return saved !== undefined
      ? parseFile(saved, periodsSchema)
      : { grants: "", passkeys: "" };
  }

  #startPeriod(what: "grants" | "passkeys"): void {
    const periods = { ...this.periods(), [what]: newSecret(9) };
    writePrivate(this.#periodsPath, JSON.stringify(periods));
  }

  forgetPasskeys(): void {
    rmSync(this.#codePath, { force: true });
    this.#startPeriod("passkeys");
    rmSync(this.#passkeysPath, { force: true });
  }

  /** Ends all access. */
  revokeGrants(): void {
    this.#startPeriod("grants");
    rmSync(this.grantsPath, { force: true });
  }
}
