import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { z } from "zod";

export function readIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Its message leaves out the content, which could hold anything. */
export function parseFile<T>(content: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(content));
  } catch {
    throw new Error("One of hilo's sign-in files is damaged.");
  }
}

/**
 * Corrections to the Mac's clock can be this large without meaning that a saved
 * time was wrong.
 */
export const CLOCK_SLACK_MS = 5 * 60 * 1000;

/** For files that hilo can do without, or start again. */
export function readSaved<T>(
  path: string,
  schema: z.ZodType<T>,
): T | "missing" | "damaged" {
  const content = readIfExists(path);
  if (content === undefined) return "missing";
  try {
    return schema.parse(JSON.parse(content));
  } catch {
    return "damaged";
  }
}

/**
 * Writes a file only this user can read, without ever leaving half a file. The
 * temporary name can't be guessed or reused, so nobody can plant a link there.
 */
export function writePrivate(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
