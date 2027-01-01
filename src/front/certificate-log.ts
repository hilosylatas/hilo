import { z } from "zod";

// Finds certificates in the public logs, through SSLMate's Certificate Search
// API: https://sslmate.com/help/reference/ct_search_api_v1

const ADDRESS = "https://api.certspotter.com/v1/issuances";
const TIMEOUT_MS = 60_000;
/** Far more than one hostname should ever have. */
const MAX_PAGES = 20;
const MAX_CERTIFICATES = 1000;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
/** More than one, because judge must see that there are others. */
const MAX_NAMES = 5;
const MAX_TEXT_LENGTH = 253;

/** A certificate that is valid now, or will be. Times are in milliseconds. */
export type LoggedCertificate = {
  /** See publicKeyHash. */
  hash: string;
  notBefore: number;
  notAfter: number;
  /** Some of the hostnames it is for. */
  names: string[];
  issuer: string | null;
};

/** Its message holds nothing that the service sent, apart from known codes. */
export class SearchError extends Error {
  override name = "SearchError";
  /** How long the service said to wait. */
  readonly retryMs: number | undefined;
  readonly isKeyRefused: boolean;
  /** What the search found before it failed. There may be more. */
  partial: LoggedCertificate[] = [];

  constructor(
    message: string,
    options: { retryMs?: number | undefined; isKeyRefused?: boolean } = {},
  ) {
    super(message);
    this.retryMs = options.retryMs;
    this.isKeyRefused = options.isKeyRefused ?? false;
  }
}

/** Invisible characters could change what a terminal shows. */
const text = z
  .string()
  .transform((value) =>
    value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").slice(0, MAX_TEXT_LENGTH),
  );
const time = z.iso
  .datetime({ offset: true })
  .transform((value) => Date.parse(value));

const issuanceSchema = z
  .object({
    id: z.string().min(1).max(200),
    pubkey_sha256: z
      .string()
      .regex(/^[\da-f]{64}$/i)
      .toLowerCase(),
    not_before: time,
    not_after: time,
    // The check works without these. Without names, it assumes the worst.
    dns_names: z.array(text).catch([]),
    issuer: z
      .object({ friendly_name: text })
      .transform(({ friendly_name }) => friendly_name)
      .nullable()
      .catch(null),
  })
  .transform((issuance): { id: string; certificate: LoggedCertificate } => ({
    // Only for getting the next page.
    id: issuance.id,
    certificate: {
      hash: issuance.pubkey_sha256,
      notBefore: issuance.not_before,
      notAfter: issuance.not_after,
      names: issuance.dns_names.slice(0, MAX_NAMES),
      issuer: issuance.issuer,
    },
  }));

const KEY_CODES = new Set([
  "bad_credentials",
  "disabled_credentials",
  "unauthorized",
  "payment_required",
  "not_allowed_by_plan",
]);
const OTHER_CODES = new Set([
  "rate_limited",
  "timeout",
  "service_outage",
  "internal_error",
]);

/** Null if it is too large, or isn't JSON. */
async function readJson(response: Response): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body ?? []) {
    length += chunk.length;
    if (length > MAX_PAGE_BYTES) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    return null;
  }
}

function refusal(
  response: Response,
  body: unknown,
  hasKey: boolean,
): SearchError {
  const { data } = z.object({ code: z.string() }).safeParse(body);
  const code = data?.code ?? "";
  const isKnown = KEY_CODES.has(code) || OTHER_CODES.has(code);
  const reason = isKnown ? `${response.status}, ${code}` : response.status;
  const seconds = response.headers.get("retry-after") ?? "";
  const retryMs = /^\d{1,9}$/.test(seconds)
    ? Number(seconds) * 1000
    : undefined;
  if (hasKey && KEY_CODES.has(code)) {
    const message = `SSLMate refused the API key (${reason})`;
    return new SearchError(message, { retryMs, isKeyRefused: true });
  }
  return new SearchError(`SSLMate refused the search (${reason})`, { retryMs });
}

type SearchOptions = {
  host: string;
  /** Works without one, for personal use. */
  key?: string | undefined;
  signal: AbortSignal;
  /** Tests must never reach the real service. */
  request?: (url: URL, init: RequestInit) => Promise<Response>;
};

/**
 * Finds every certificate for the hostname that hasn't expired. Throws a
 * SearchError unless it got all of them, because a missing one would look as if
 * all was well.
 */
export async function searchCertificateLog(
  options: SearchOptions,
): Promise<LoggedCertificate[]> {
  const found: LoggedCertificate[] = [];
  try {
    await search(options, found);
    return found;
  } catch (error) {
    if (error instanceof SearchError) {
      error.partial = found.slice(0, MAX_CERTIFICATES);
    }
    throw error;
  }
}

/** Adds to `found` as it goes, so that what it found survives a failure. */
async function search(
  options: SearchOptions,
  found: LoggedCertificate[],
): Promise<void> {
  const { host, key, request = fetch } = options;
  const signal = AbortSignal.any([
    options.signal,
    AbortSignal.timeout(TIMEOUT_MS),
  ]);
  const url = new URL(ADDRESS);
  url.searchParams.set("domain", host);
  // One for *.example.com also works for mac.example.com.
  url.searchParams.set("match_wildcards", "true");
  url.searchParams.append("expand", "dns_names");
  url.searchParams.append("expand", "issuer");
  for (let page = 0; page < MAX_PAGES; page++) {
    let response: Response;
    let body: unknown;
    try {
      response = await request(url, {
        headers: key ? { authorization: `Bearer ${key}` } : {},
        // Otherwise the key could go to another server.
        redirect: "error",
        signal,
      });
      body = await readJson(response);
    } catch {
      // Not the error itself, which can quote an invalid key.
      throw new SearchError("could not reach SSLMate, or it took too long");
    }
    if (!response.ok) throw refusal(response, body, Boolean(key));
    const senseless = () => new SearchError("SSLMate's answer made no sense");
    if (!Array.isArray(body)) throw senseless();
    if (body.length === 0) return;
    const parsed = body.map((each) => issuanceSchema.safeParse(each).data);
    const known = parsed.filter((each) => each !== undefined);
    found.push(...known.map(({ certificate }) => certificate));
    const last = parsed.at(-1);
    if (known.length < parsed.length || !last) throw senseless();
    if (found.length > MAX_CERTIFICATES) break;
    url.searchParams.set("after", last.id);
  }
  throw new SearchError("SSLMate found too many certificates to check");
}
