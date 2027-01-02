import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { isHostname } from "../relay/client-hello.ts";

// TLS names a server by hostname, so an IP address can't work for either.
const hostname = z
  .string()
  .toLowerCase()
  .refine((name) => isHostname(name) && !isIP(name), "must be a hostname");

const relayAddress = z
  .string()
  .regex(/^[^:]+(:\d{1,5})?$/, "must be a hostname, or hostname:port")
  .transform((value) => {
    const [host, port = "8443"] = value.split(":");
    return { host, port: Number(port) };
  })
  .pipe(z.object({ host: hostname, port: z.number().min(1).max(65535) }));

const schema = z.object({
  HILO_HOST: hostname,
  HILO_RELAY: relayAddress,
  HILO_ACME: z.enum(["staging", "production"]).default("staging"),
  HILO_CLAUDE_CODE: z.enum(["on", "off"]).default("off"),
  HILO_LATA: z.string().default(""),
  /** From start.ts, not from the user, who sets LATA_LANGUAGE. */
  HILO_LANGUAGES: z.string().default(""),
  HILO_DIR: z
    .string()
    .min(1)
    .default(join(homedir(), "Library", "Application Support", "hilo"))
    // Also drops a final slash, which would hide that the folder is a link.
    .transform((dir) => resolve(dir)),
});

/** For the programs: explains a mistake without a stack trace. */
export function orExit<T>(action: () => T): T {
  try {
    return action();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

export const loadConfigOrExit = () => orExit(() => loadConfig());

/**
 * Creates the data folder if needed, and returns its path without symbolic
 * links, because the sandbox compares real paths.
 */
export function realDataFolder(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) {
    throw new Error("HILO_DIR must be a folder, not a link to one.");
  }
  return realpathSync(dir);
}

/**
 * Finds a program in a clone of lata. Without a name, the one that serves lata's
 * tools to hilo.
 */
export function lataProgram(folder: string, name = "remote.ts"): string {
  if (!folder) throw new Error("Set HILO_LATA to your clone of lata.");
  const program = resolve(folder, "src", name);
  if (!existsSync(program)) {
    throw new Error(`HILO_LATA must be a clone of lata that has src/${name}.`);
  }
  return program;
}

/**
 * The settings for one program. Others, such as NODE_OPTIONS, could change how it
 * runs.
 */
export const settingsFor = (prefix: string) =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => name === "HOME" || name.startsWith(prefix),
    ),
  );

function certificatePaths(dir: string, environment: string, host: string) {
  const path = (end: string) => join(dir, environment, `${host}${end}`);
  return {
    certificate: path(".json"),
    keys: path(".keys.json"),
    /** What the front end found in the logs. The commands only read it. */
    watch: path(".watch.json"),
    /** What the user decided about it. Only the commands write it. */
    accepted: path(".accepted.json"),
  };
}

export type CertificatePaths = ReturnType<typeof certificatePaths>;

export function loadConfig(env = process.env) {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new Error(`Invalid settings:\n${z.prettifyError(result.error)}`);
  }
  const parsed = result.data;
  const dir = parsed.HILO_DIR;
  return {
    host: parsed.HILO_HOST,
    relay: parsed.HILO_RELAY,
    environment: parsed.HILO_ACME,
    dir,
    lata: parsed.HILO_LATA,
    languages: parsed.HILO_LANGUAGES.split(","),
    claudeCode: parsed.HILO_CLAUDE_CODE === "on",
    keyPath: join(dir, "relay-key"),
    certificatePaths: certificatePaths(dir, parsed.HILO_ACME, parsed.HILO_HOST),
    /** Only production certificates are in the public logs. */
    productionPaths: certificatePaths(dir, "production", parsed.HILO_HOST),
    stagingPaths: certificatePaths(dir, "staging", parsed.HILO_HOST),
    sslmateKeyPath: join(dir, "sslmate-key"),
  };
}
