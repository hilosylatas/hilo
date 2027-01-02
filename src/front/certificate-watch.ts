import type { CertificateKeys } from "./certificate-keys.ts";
import { type LoggedCertificate, SearchError } from "./certificate-log.ts";
import {
  coveredBy,
  EMPTY_WATCH,
  type FoundCertificate,
  identify,
  isLost,
  judge,
  MAX_UNCHECKED_MS,
  readDecisions,
  readWatch,
  type Watch,
  writeWatch,
} from "./certificate-records.ts";
import { CLOCK_SLACK_MS } from "./files.ts";
import { RefusedError } from "./lata.ts";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const CHECK_INTERVAL_MS = 6 * HOUR_MS;
const FIRST_RETRY_MS = 15 * MINUTE_MS;
/** Also limits how long the service can make hilo wait. */
const MAX_WAIT_MS = DAY_MS;
/** How often to look at the clock, which goes on while the Mac sleeps. */
const TICK_MS = MINUTE_MS;
const MAX_GAPS = 20;
/** How often the user is alerted to the same certificate. */
const REMIND_MS = DAY_MS;
/** Expired ones stay until the user deals with them, so this needs a limit. */
const MAX_KEPT = 2000;

export type CertificateWatchOptions = {
  host: string;
  watchPath: string;
  acceptedPath: string;
  keys: Pick<CertificateKeys, "read" | "markChecked">;
  search: (signal: AbortSignal) => Promise<LoggedCertificate[]>;
  /** Alerts the user, and returns whether that worked. */
  alert: () => Promise<boolean>;
  log: (message: string) => void;
  now?: () => number;
};

const day = (time: number) => new Date(time).toISOString().slice(0, 10);

/** Looks in the public logs for certificates that this Mac didn't request. */
export class CertificateWatch {
  readonly #options: CertificateWatchOptions;
  readonly #now: () => number;
  readonly #stopping = new AbortController();
  readonly #logged = new Set<string>();
  #timer: NodeJS.Timeout | undefined;
  #isChecking = false;
  /** Results that couldn't be saved, so that the next check knows them. */
  #unsaved: Watch | null = null;
  /**
   * Whether to alert the user without waiting for the next check: at the start, in
   * case hilo stopped before it could, and after an alert didn't reach lata.
   */
  #mustAlert = true;
  #isAlertFailing = false;
  #retryMs = FIRST_RETRY_MS;
  /**
   * When to check next, and how long that was to wait. Null until the first look
   * at the last check.
   */
  #next: { due: number; wait: number } | null = null;

  constructor(options: CertificateWatchOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  start(): void {
    this.#timer = setInterval(() => this.tick(), TICK_MS);
    void this.tick();
  }

  stop(): void {
    this.#stopping.abort();
    clearInterval(this.#timer);
  }

  /** Checks if it is time to. Never throws. */
  async tick(): Promise<void> {
    if (this.#isChecking || this.#stopping.signal.aborted) return;
    this.#isChecking = true;
    try {
      this.#next ??= this.#first();
      const left = this.#next.due - this.#now();
      // More than the whole wait means that the clock was set back.
      if (left > 0 && left <= this.#next.wait + CLOCK_SLACK_MS) {
        if (this.#mustAlert) await this.#alert(this.#read());
        return;
      }
      await this.#check();
      this.#retryMs = FIRST_RETRY_MS;
      this.#next = {
        due: this.#now() + CHECK_INTERVAL_MS,
        wait: CHECK_INTERVAL_MS,
      };
    } catch (error) {
      if (this.#stopping.signal.aborted) return;
      await this.#fail(error).catch(() => {});
    } finally {
      this.#isChecking = false;
    }
  }

  /** So that restarting hilo often doesn't use up the allowed searches. */
  #first(): { due: number; wait: number } {
    const saved = readWatch(this.#options.watchPath);
    if (typeof saved === "string") return { due: 0, wait: 0 };
    const { failure, checked } = saved;
    if (failure) {
      const wait = Math.min(failure.retryAt - failure.at, MAX_WAIT_MS);
      return { due: failure.at + wait, wait };
    }
    if (checked === null) return { due: 0, wait: 0 };
    return { due: checked + CHECK_INTERVAL_MS, wait: CHECK_INTERVAL_MS };
  }

  async #check(): Promise<void> {
    const { keys, search } = this.#options;
    const logged = await search(this.#stopping.signal);
    const { now, since, watch } = this.#examine(logged);
    const { checked, gaps, lost } = watch;
    // Before the first check, since hilo has kept its keys. If that isn't known,
    // or results were lost, the user hears of that instead.
    const from = checked ?? (since > 0 && lost === null ? since : null);
    await this.#finish({
      ...watch,
      checked: now,
      failure: null,
      gaps: [...gaps, ...this.#gap(from, now)].slice(-MAX_GAPS),
    });
    keys.markChecked();
  }

  /**
   * Saves first, because waiting for lata takes time, and the commands must not
   * miss what was found. Alerts also if saving fails, and then throws.
   */
  async #finish(watch: Watch): Promise<void> {
    let problem: unknown;
    try {
      this.#save(watch);
    } catch (error) {
      problem = error;
    }
    await this.#alert(watch);
    if (problem) throw problem;
  }

  #save(watch: Watch): void {
    this.#unsaved = watch;
    writeWatch(this.#options.watchPath, watch);
    this.#unsaved = null;
  }

  /** How to tell what was found apart, by what hilo and the user know. */
  #rules() {
    const { host, keys, acceptedPath } = this.#options;
    const { since, keys: own } = keys.read();
    const decisions = readDecisions(acceptedPath);
    const isCovered = coveredBy(decisions);
    const isUnexpected = (each: FoundCertificate) =>
      judge(each, host, since, decisions) === "unexpected";
    return {
      since,
      decisions,
      own: new Set(own.map(({ hash }) => hash)),
      isUnexpected,
      /** The user hasn't dealt with it. */
      isOpen: (each: FoundCertificate) =>
        isUnexpected(each) && !isCovered(each),
    };
  }

  /**
   * Logs any certificate that this Mac didn't request, and returns the results to
   * save. Saving can fail, so it must come after this.
   */
  #examine(logged: LoggedCertificate[]) {
    const { log } = this.#options;
    // After the search, because hilo may have requested one of them during it.
    const { since, decisions, own, isUnexpected, isOpen } = this.#rules();
    const now = this.#now();
    const watch = this.#read();

    // An answer without names counts as unexpected, but only until a later search
    // has them. Otherwise, one bad answer would cause a lasting false alarm.
    const named = new Set(
      logged
        .filter(({ names }) => names.length > 0)
        .map((each) => `${identify(each)} ${each.notBefore}`),
    );
    const saved = watch.certificates.filter(
      (each) =>
        each.names.length > 0 ||
        !named.has(`${identify(each)} ${each.notBefore}`),
    );
    // The latest first, which a limit would keep.
    const found = new Map<string, FoundCertificate>();
    for (const each of [...logged, ...saved]) {
      const name = identify(each);
      const other = found.get(name);
      // One that looks like hilo's own must not hide one that doesn't.
      if (!other || (isUnexpected(each) && !isUnexpected(other))) {
        found.set(name, each);
      }
    }
    const isKept = (each: FoundCertificate) => {
      if (own.has(each.hash)) return false;
      if (now <= each.notAfter) return true;
      // Waiting until it expires must not make it look as if all was well.
      return isOpen(each);
    };
    const kept = [...found.values()].filter(isKept);
    const certificates = kept.slice(0, MAX_KEPT);

    for (const each of certificates) {
      if (!isUnexpected(each)) continue;
      const name = identify(each);
      if (this.#logged.has(name)) continue;
      this.#logged.add(name);
      log(
        `found a certificate that this Mac didn't request: issued by ${each.issuer ?? "an unknown issuer"}, valid from ${day(each.notBefore)} to ${day(each.notAfter)}, key ${each.hash}. Run npm run certificates`,
      );
    }
    let lost = isLost(watch, decisions) ? watch.lost : null;
    if (kept.length > MAX_KEPT) {
      // Someone could have many issued, to hide the one that they used.
      lost = now;
      log(
        `found too many certificates to keep, so ${kept.length - MAX_KEPT} earlier ones were dropped`,
      );
    }
    return { now, since, watch: { ...watch, lost, certificates } };
  }

  /**
   * Alerts the user to any that they haven't heard of, and once a day while one
   * can still be used. One alert covers them all. Saves which ones, if it can.
   */
  async #alert(watch: Watch): Promise<void> {
    const { alert, log } = this.#options;
    const now = this.#now();
    const open = watch.certificates.filter(this.#rules().isOpen);
    const names = new Set(open.map(identify));
    const before = watch.reported ?? [];
    let reported = before.filter((each) => names.has(identify(each)));
    const times = new Map(reported.map((each) => [identify(each), each.at]));
    const isDue = (each: FoundCertificate) => {
      const at = times.get(identify(each));
      if (at === undefined) return true;
      // A time in the future means that the clock was wrong.
      const isOld = now - at >= REMIND_MS || at > now + CLOCK_SLACK_MS;
      return isOld && now <= each.notAfter;
    };
    this.#mustAlert = false;
    if (open.some(isDue)) {
      try {
        const isAlerted = await alert();
        this.#isAlertFailing = false;
        if (isAlerted) {
          reported = open.map(({ hash, notAfter }) => ({
            hash,
            notAfter,
            at: now,
          }));
        } else {
          log(
            "lata didn't alert the user, so hilo tries again after its next check",
          );
        }
      } catch (error) {
        if (error instanceof RefusedError) {
          log(
            "could not alert the user, because this version of lata can't. Update lata",
          );
        } else {
          // Such as if too many requests are waiting for lata.
          this.#mustAlert = true;
          const reason =
            error instanceof Error ? error.message : "unknown error";
          if (!this.#isAlertFailing) {
            log(
              `could not alert the user, so hilo keeps trying every minute: ${reason}`,
            );
          }
          this.#isAlertFailing = true;
        }
      }
    }
    if (JSON.stringify(reported) === JSON.stringify(before)) return;
    try {
      this.#save({ ...watch, reported });
    } catch {
      log("could not save that the user was alerted");
    }
  }

  /** The time since the last check, if it was too long or can't be known. */
  #gap(from: number | null, to: number): Watch["gaps"] {
    if (from === null) return [];
    if (from > to + CLOCK_SLACK_MS) return [{ from: null, to }];
    return to - from > MAX_UNCHECKED_MS ? [{ from, to }] : [];
  }

  #read(): Watch {
    const { watchPath, acceptedPath, keys, log } = this.#options;
    const saved = readWatch(watchPath);
    const unsaved = this.#unsaved;
    if (unsaved) {
      if (typeof saved === "string" || saved.lost === null) return unsaved;
      // A reset may have replaced lost results since, and covers that.
      const isReset =
        !isLost(saved, readDecisions(acceptedPath)) &&
        saved.lost >= (unsaved.lost ?? 0);
      return isReset ? { ...unsaved, lost: saved.lost } : unsaved;
    }
    if (typeof saved !== "string") return saved;
    const isFirst =
      saved === "missing" && keys.read().first_checked === undefined;
    if (isFirst) return EMPTY_WATCH;
    log("the results of earlier checks of the certificate logs were lost");
    return { ...EMPTY_WATCH, lost: this.#now() };
  }

  async #fail(error: unknown): Promise<void> {
    const { log } = this.#options;
    const reason = error instanceof Error ? error.message : "unknown error";
    const { retryMs, isKeyRefused, partial } =
      error instanceof SearchError
        ? error
        : { retryMs: undefined, isKeyRefused: false, partial: [] };
    const wait = Math.min(Math.max(this.#retryMs, retryMs ?? 0), MAX_WAIT_MS);
    this.#retryMs = Math.min(this.#retryMs * 2, CHECK_INTERVAL_MS);
    const now = this.#now();
    this.#next = { due: now + wait, wait };
    log(`could not check the certificate logs: ${reason}`);
    try {
      const failure = { at: now, reason, isKeyRefused, retryAt: now + wait };
      const { watch } = this.#examine(partial);
      await this.#finish({ ...watch, failure });
    } catch {
      log("could not save that the check failed");
    }
  }
}
