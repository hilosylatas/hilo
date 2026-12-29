import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const PREFERENCES = join(
  homedir(),
  "Library",
  "Preferences",
  ".GlobalPreferences.plist",
);

/**
 * The user's languages, the preferred one first: the one in LATA_LANGUAGE, or
 * else the Mac's. lata does the same, so that the sign-in pages and what it
 * asks the user are in one language. Empty if they can't be read.
 */
export function userLanguages(
  setting = process.env.LATA_LANGUAGE,
  path = PREFERENCES,
): string[] {
  if (setting) return [setting];
  try {
    const json = execFileSync(
      "/usr/bin/plutil",
      ["-extract", "AppleLanguages", "json", "-o", "-", path],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 },
    );
    const languages: unknown = JSON.parse(json);
    return Array.isArray(languages)
      ? languages.filter((each) => typeof each === "string")
      : [];
  } catch {
    return [];
  }
}
