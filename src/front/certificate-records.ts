import { z } from "zod";
import { CLOCK_SLACK_MS, readSaved, writePrivate } from "./files.ts";

// What hilo found in the certificate logs, and what the user decided about it.
// The front end writes the first and the commands the second, so that they can't
// undo each other's changes. Only a reset replaces the first, if it was lost.

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Authorities often date a certificate some hours back, and may by up to 48
 * hours (section 7.1.2.7 of the CA/Browser Forum's Baseline Requirements).
 */
const BACKDATED_MS = 2 * DAY_MS;
/**
 * A longer time without a check is reported. The shortest certificates last a
 * day, such as Google's, but can be found for less than that: they are backdated,
 * and take a while to appear in the logs. hilo checks every 6 hours.
 */
export const MAX_UNCHECKED_MS = DAY_MS / 2;

const foundSchema = z.object({
  hash: z.string(),
  notBefore: z.number(),
  notAfter: z.number(),
  names: z.array(z.string()),
  issuer: z.string().nullable(),
});
/** A certificate for a key that isn't on this Mac's list. */
export type FoundCertificate = z.infer<typeof foundSchema>;

/**
 * Tells certificates apart, whichever service found them. Two that have the same
 * key and expiry count as one, because whoever has the key has both.
 */
export const identify = ({
  hash,
  notAfter,
}: Pick<FoundCertificate, "hash" | "notAfter">) => `${hash} ${notAfter}`;

const watchSchema = z.object({
  /** The last check that worked. */
  checked: z.number().nullable(),
  failure: z
    .object({
      at: z.number(),
      reason: z.string(),
      isKeyRefused: z.boolean(),
      /** Saved, so that restarting doesn't search again too soon. */
      retryAt: z.number(),
    })
    .nullable(),
  /**
   * Times without a check, in which a certificate could have come and gone. The
   * start is null if the clock was wrong, so that it isn't known.
   */
  gaps: z.array(z.object({ from: z.number().nullable(), to: z.number() })),
  /**
   * When hilo noticed that earlier results were lost, or dropped some because
   * there were too many. Until a reset covers it.
   */
  lost: z.number().nullable(),
  certificates: z.array(foundSchema),
  /** Which ones the user was alerted to, and when. */
  reported: z
    .array(
      foundSchema
        .pick({ hash: true, notAfter: true })
        .extend({ at: z.number() }),
    )
    .optional(),
});
export type Watch = z.infer<typeof watchSchema>;

export const EMPTY_WATCH: Watch = {
  checked: null,
  failure: null,
  gaps: [],
  lost: null,
  certificates: [],
};

const decisionsSchema = z.object({
  /** Each covers certificates for that key, up to that expiry. */
  accepted: z.array(z.object({ hash: z.string(), until: z.number() })),
  /**
   * What the last reset of all access covers. It names each, instead of saying
   * when it was, so that it can't cover what was found later.
   */
  reset: z
    .object({
      certificates: z.array(foundSchema.pick({ hash: true, notAfter: true })),
      /** The same as in the results, if they said that some were lost. */
      lost: z.number().nullable(),
    })
    .nullable(),
});
export type Decisions = z.infer<typeof decisionsSchema>;

export const readWatch = (path: string) => readSaved(path, watchSchema);

export const writeWatch = (path: string, watch: Watch) =>
  writePrivate(path, JSON.stringify(watch, null, 2));

/** A damaged file counts as no decisions, so hilo warns again. */
export function readDecisions(path: string): Decisions {
  const saved = readSaved(path, decisionsSchema);
  return typeof saved === "string" ? { accepted: [], reset: null } : saved;
}

const writeDecisions = (path: string, decisions: Decisions) =>
  writePrivate(path, JSON.stringify(decisions, null, 2));

export function accept(path: string, certificates: FoundCertificate[]): void {
  const decisions = readDecisions(path);
  const added = certificates.map(({ hash, notAfter }) => ({
    hash,
    until: notAfter,
  }));
  writeDecisions(path, {
    ...decisions,
    accepted: [...decisions.accepted, ...added],
  });
}

/**
 * Covers only what has expired. Someone could still use the others to intercept
 * the access that the user grants after this.
 */
export function recordReset(
  path: string,
  watchPath: string,
  now = Date.now(),
): void {
  let watch = readWatch(watchPath);
  if (typeof watch === "string") {
    // hilo would notice only later that they were lost, and this reset wouldn't
    // cover that.
    watch = { ...EMPTY_WATCH, lost: now };
    writeWatch(watchPath, watch);
  }
  const { certificates, lost } = watch;
  const covered = certificates
    .filter(({ notAfter }) => notAfter < now)
    .map(({ hash, notAfter }) => ({ hash, notAfter }));
  const reset = { certificates: covered, lost };
  writeDecisions(path, { ...readDecisions(path), reset });
}

/** Whether the last reset covers it. */
export function coveredBy({ reset }: Decisions) {
  const names = new Set(reset?.certificates.map(identify));
  return (each: FoundCertificate): boolean => names.has(identify(each));
}

/** Whether results were lost, and no reset has covered that. */
export const isLost = ({ lost }: Watch, { reset }: Decisions): boolean =>
  lost !== null && lost !== reset?.lost;

/** "before" is probably hilo's own, from before it kept a list of its keys. */
export type Verdict = "accepted" | "before" | "unexpected";

export function judge(
  { hash, notBefore, notAfter, names }: FoundCertificate,
  host: string,
  since: number,
  { accepted }: Decisions,
): Verdict {
  const isAccepted = accepted.some(
    (each) => each.hash === hash && notAfter <= each.until,
  );
  if (isAccepted) return "accepted";
  // hilo never requests a wildcard or a second name, so others aren't its own.
  const isOnlyForHost = names.length === 1 && names[0] === host;
  return isOnlyForHost && notBefore < since - BACKDATED_MS
    ? "before"
    : "unexpected";
}

/** Otherwise, finding nothing doesn't mean that there is nothing now. */
export const isRecent = ({ checked }: Watch, now = Date.now()): boolean =>
  checked !== null &&
  checked <= now + CLOCK_SLACK_MS &&
  now - checked <= MAX_UNCHECKED_MS;
