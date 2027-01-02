import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readKeyFile } from "../front/certificate-keys.ts";
import {
  coveredBy,
  isLost,
  isRecent,
  judge,
  readDecisions,
  readWatch,
  type Watch,
} from "../front/certificate-records.ts";
import { CLOCK_SLACK_MS } from "../front/files.ts";
import type { SignInFiles } from "../front/sign-in-files.ts";
import { type CertificatePaths, lataProgram, settingsFor } from "./config.ts";
import { resetAccess, saveReset } from "./reset.ts";

/**
 * What hilo's records say about turning access on:
 * - "elsewhere": hilo never ran with these settings
 * - "unchecked": there is no recent check, and nothing known that is unexpected.
 *   Also with only staging certificates: agents don't trust those, and hilo could
 *   go on to production without this check
 * - "unreachable": the same, although hilo is running, because the check fails
 * - "unexpected": someone may have intercepted access, or may still be able to
 * - "unknown": the records that would show that are damaged or lost
 * - "clean": nothing unexpected, or nothing that the user hasn't dealt with
 */
export type Finding =
  | "elsewhere"
  | "unchecked"
  | "unreachable"
  | "unexpected"
  | "unknown"
  | "clean";

/**
 * Goes by the files, not by HILO_ACME. That is easy to forget in a terminal, and
 * must not make this skip the check.
 */
export function findOut(
  host: string,
  staging: CertificatePaths,
  production: CertificatePaths,
): Finding {
  const isUsed = (paths: CertificatePaths) =>
    Object.values(paths).some((path) => existsSync(path));
  if (!isUsed(production)) return isUsed(staging) ? "unchecked" : "elsewhere";

  const keys = readKeyFile(production.keys);
  const watch = readWatch(production.watch);
  if (keys === "damaged" || watch === "damaged") return "unknown";
  if (watch === "missing") {
    const wasChecked = keys !== "missing" && keys.first_checked !== undefined;
    return wasChecked ? "unknown" : "unchecked";
  }
  if (keys === "missing") return "unknown";
  const decisions = readDecisions(production.accepted);
  const isCovered = coveredBy(decisions);
  const isOpen = watch.certificates.some(
    (each) =>
      judge(each, host, keys.since, decisions) === "unexpected" &&
      !isCovered(each),
  );
  if (isOpen) return "unexpected";
  if (isLost(watch, decisions)) return "unknown";
  if (isRecent(watch)) return "clean";
  return isFailing(watch) ? "unreachable" : "unchecked";
}

/** hilo tries again a minute after it is due, and a search can take a while. */
const LATE_MS = 15 * 60 * 1000;

/** Otherwise, hilo would have tried again by now, so it isn't running. */
function isFailing({ failure }: Watch, now = Date.now()): boolean {
  if (!failure) return false;
  const isPast = failure.at <= now + CLOCK_SLACK_MS;
  return isPast && now <= failure.retryAt + LATE_MS;
}

const REASONS = {
  unexpected: `hilo found a certificate that this Mac didn't request, and you haven't accepted
it. Someone may have intercepted hilo, and stolen your agents' access. To see it,
run npm run certificates. If you recognize it, accept it there, and then run this
again. Your agents keep their access then.`,
  unknown: `hilo's certificate records are damaged or were lost, so it can't tell whether
someone may have intercepted hilo, and stolen your agents' access.`,
  unreachable: `hilo can't check for certificates that this Mac didn't request, so it can't tell
whether someone may have intercepted it, and stolen your agents' access. To see
why, run npm run certificates. You can wait until a check works, and then run
this again.`,
};

const NOTHING_CHANGED = "Nothing changed.";
/** hilo doesn't know whether it is on. */
const STILL_ON =
  "If remote access was on, it still is. To pause it, run npm run remote -- pause in the lata folder.";

export type ResumeOptions = {
  host: string;
  dir: string;
  /** The clone of lata. */
  lata: string;
  stagingPaths: CertificatePaths;
  productionPaths: CertificatePaths;
  files: SignInFiles;
  print: (text: string) => void;
  /** Whether the user typed yes. */
  confirm: () => Promise<boolean>;
};

/**
 * Turns on the access of agents to lata, once it is safe as far as hilo can tell.
 * lata keeps whether it is on. Returns whether it worked.
 */
export async function resume(options: ResumeOptions): Promise<boolean> {
  const { host, dir, files, print, productionPaths } = options;
  // First, because it may turn out that there is nothing to do.
  lataProgram(options.lata);
  let program: string;
  let pauseProgram: string;
  try {
    program = lataProgram(options.lata, "resume-remote.ts");
    pauseProgram = lataProgram(options.lata, "remote-cli.ts");
  } catch {
    print(
      `This version of lata can't turn remote access on or off yet. Update lata, restart hilo, and run this again. ${NOTHING_CHANGED}`,
    );
    return false;
  }

  print(`Hostname: ${host}\nFolder:   ${dir}\n`);
  const finding = findOut(host, options.stagingPaths, productionPaths);
  if (finding === "elsewhere") {
    print(
      `hilo has no records for this hostname in this folder. Check HILO_HOST and HILO_DIR. If they are right, start hilo first. ${NOTHING_CHANGED}`,
    );
    return false;
  }
  if (finding === "unchecked") {
    print(
      `hilo hasn't checked for certificates that this Mac didn't request in the last 12 hours. Start it with HILO_ACME=production if it isn't running, wait until npm run certificates shows a successful check, and run this again. ${NOTHING_CHANGED} ${STILL_ON}`,
    );
    return false;
  }

  const gaps = describeGaps(productionPaths.watch);
  if (gaps) print(gaps);
  if (finding !== "clean") {
    print(`${REASONS[finding]}

Before you go on, make sure that your DNS is secure: see "If you find a certificate
you don't recognize" in docs/privacy-and-security.md. hilo can't tell for certain
whether it is. If it isn't, someone could steal new access too.

If you go on, this first pauses remote access, and cancels what agents asked to send
and hasn't gone out. Then it ends the access of every agent, forgets all passkeys,
and turns remote access on again.
`);
    const database = process.env.LATA_CHAT_DB;
    if (database) {
      print(`This terminal sets LATA_CHAT_DB, so this pauses only the lata that uses
${database}
If hilo's LaunchAgent doesn't set the same, don't go on. Run unset LATA_CHAT_DB,
and then run this again.
`);
    }
    if (!(await options.confirm())) {
      print(`${NOTHING_CHANGED} ${STILL_ON}`);
      return false;
    }
    // Someone could have asked for texts with stolen access. And if anything after
    // this fails, access stays off.
    const paused = runLata(pauseProgram, ["pause"]);
    if (!paused.worked) {
      print(
        `lata could not pause remote access and cancel what agents asked to send, so their access wasn't reset. ${paused.problem}`,
      );
      return false;
    }
    // The lata that hilo runs could have other settings than this terminal.
    const where = paused.output.match(/^(File|Outbox): .+$/gm) ?? [];
    print(["Remote access is paused.", ...where, ""].join("\n"));
    try {
      // Even if there seems to be nothing to end. An unused link for adding a
      // passkey could have been stolen, or used while this waited for an answer.
      resetAccess(files);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown error";
      print(`Could not reset access, so remote access stays paused: ${reason}`);
      return false;
    }
    print("All access revoked, and all passkeys forgotten.");
    // Before anything else can fail, because the next run may find nothing wrong.
    print(nextSteps(files));
    saveReset(productionPaths);
  }

  // lata's docs/design.md describes these, and what it returns.
  const resumed = runLata(program, ["--certificates-checked", host]);
  if (!resumed.worked) {
    print(`lata could not turn remote access on. ${resumed.problem}`);
    return false;
  }
  print(`
Remote access is on for ${host}, in lata's file ${resumed.output}
If agents are still refused, the lata that hilo runs uses another file. Set the
same LATA_CHAT_DB here as in hilo's LaunchAgent, or none, and run this again.`);
  if (finding === "clean") print("Agents that you approved keep their access.");
  return true;
}

function runLata(program: string, args: string[]) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [program, ...args],
    { cwd: "/", env: settingsFor("LATA_"), encoding: "utf8" },
  );
  return {
    worked: status === 0,
    output: stdout?.trim() ?? "",
    problem: stderr?.trim() ?? "",
  };
}

/**
 * Times when hilo didn't check. They are common, such as when the Mac is off
 * overnight, so the user decides whether they matter.
 */
function describeGaps(path: string): string | null {
  const watch = readWatch(path);
  const last = typeof watch === "string" ? undefined : watch.gaps.at(-1);
  if (typeof watch === "string" || !last) return null;
  const date = (time: number) => new Date(time).toLocaleString();
  const from =
    last.from === null
      ? "an unknown time (the clock was wrong)"
      : date(last.from);
  return `hilo didn't check for other certificates from ${from} to ${date(last.to)}${
    watch.gaps.length > 1
      ? `, and ${watch.gaps.length - 1} times before that`
      : ""
  }. One that
was issued and expired in such a time wouldn't show. Few are valid for so short a
time. If you think that someone intercepted hilo then, run npm run access -- reset.
`;
}

function nextSteps(files: SignInFiles): string {
  let others: string[] | null = null;
  try {
    others = files.agents().map(({ id, name }) => `  ${name}: ${id}`);
  } catch {
    // The file is damaged. That must not hide the rest.
  }
  const replaceOthers =
    others === null
      ? `
- hilo can't read its list of other agents. If you added any, replace their secrets
  too`
      : others.length > 0
        ? `
- Replace the secrets of other agents, with npm run access -- remove-agent <client ID>
  and then add-agent:
${others.join("\n")}`
        : "";
  return `
Someone who intercepted hilo could also have the client secrets. Next:

- Replace Claude's with npm run setup -- --new-secret, and enter it in Claude${replaceOthers}
- Add a passkey with npm run access -- passkey
- Connect your agents again`;
}
