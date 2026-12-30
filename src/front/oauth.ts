import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import { ACCESS_MS, Grants, type Tokens } from "./grants.ts";
import { type Key, TextError } from "./i18n.ts";
import {
  type Assertion,
  type Registration,
  verifyAssertion,
  verifyRegistration,
} from "./passkey.ts";
import { hashSecret, matchesHash, newSecret } from "./secrets.ts";
import type { SignInFiles } from "./sign-in-files.ts";

const APPROVAL_MS = 5 * 60 * 1000;
const CODE_MS = 60 * 1000;

type Client = {
  /** Signed with a request, and logged, so it never depends on the language. */
  name: string;
  /** What the page calls it, if not by its name. */
  label?: Key;
  /** Missing for a client that has no secret. */
  isSecret?: (secret: string) => boolean;
  isCallback: (uri: string) => boolean;
};

export const CLIENT_ID = "claude";
export const CLAUDE_CODE_ID = "claude-code";

/** Prints a link for adding a passkey. */
export const PASSKEY_COMMAND = "npm run access -- passkey";

/** Claude's web, desktop and mobile apps. They all share this callback. */
const claude = (files: SignInFiles): Client => ({
  name: "Claude",
  isSecret: (secret) => files.isClientSecret(secret),
  isCallback: (uri) => uri === "https://claude.ai/api/mcp/auth_callback",
});

/**
 * For development. It has no secret, but the code goes only to a program on
 * the computer whose browser approved it.
 */
const claudeCode: Client = {
  name: "Claude Code",
  label: "oauth.claudeCodeName",
  isCallback: (uri) => {
    const port =
      /^http:\/\/(?:localhost|127\.0\.0\.1):(\d{1,5})\/callback$/.exec(
        uri,
      )?.[1];
    return port !== undefined && Number(port) > 0 && Number(port) <= 65535;
  },
};

const requestSchema = z.object({
  response_type: z.literal("code"),
  code_challenge_method: z.literal("S256"),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  resource: z.string(),
});

type AuthorizationRequest = {
  client: string;
  name: string;
  callback: string;
  state: string | null;
  codeChallenge: string;
};

type Code = {
  client: string;
  callback: string;
  codeChallenge: string;
  approval: { created: number; period: string };
  expires: number;
  /** Set once the code has been used. */
  grant?: string;
};

/** The request is shown to the user or answered directly, never redirected. */
export class InvalidRequest extends TextError {}

export type Authorization =
  | { redirect: string }
  | { name: string; label?: Key; returnsTo: string; challenge: string };

export type TokenResponse = {
  status: number;
  body: Record<string, string | number>;
};

/** Signs in one user, with a passkey, for clients known in advance. */
export class OAuth {
  readonly #host: string;
  readonly #issuer: string;
  readonly #files: SignInFiles;
  readonly #grants: Grants;
  /** The clients hilo knows without being told. */
  readonly #builtIn: Map<string, Client>;
  readonly #log: (message: string) => void;
  readonly #now: () => number;
  /** Signs challenges, so that strangers' requests don't use any memory. */
  readonly #challengeKey = randomBytes(32);
  readonly #usedChallenges = new Map<string, number>();
  readonly #codes = new Map<string, Code>();

  constructor(options: {
    host: string;
    files: SignInFiles;
    claudeCode: boolean;
    log: (message: string) => void;
    now?: () => number;
  }) {
    this.#host = options.host;
    this.#issuer = `https://${options.host}`;
    this.#files = options.files;
    this.#log = options.log;
    this.#now = options.now ?? Date.now;
    this.#grants = new Grants(options.files, this.#now);
    this.#builtIn = new Map([[CLIENT_ID, claude(options.files)]]);
    if (options.claudeCode) {
      this.#builtIn.set(CLAUDE_CODE_ID, claudeCode);
      return;
    }
    try {
      // Otherwise turning Claude Code on again would bring back old access.
      // Other agents' IDs are never reused, so theirs can't come back.
      this.#grants.revokeClient(CLAUDE_CODE_ID);
    } catch {
      this.#log("could not read which agents have access");
    }
  }

  get resource(): string {
    return `${this.#issuer}/mcp`;
  }

  get resourceMetadata() {
    return {
      resource: this.resource,
      authorization_servers: [this.#issuer],
      bearer_methods_supported: ["header"],
      resource_name: "hilo",
    };
  }

  get serverMetadata() {
    const open = this.#builtIn.has(CLAUDE_CODE_ID);
    return {
      issuer: this.#issuer,
      authorization_endpoint: `${this.#issuer}/authorize`,
      token_endpoint: `${this.#issuer}/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: [
        "client_secret_post",
        "client_secret_basic",
        ...(open ? ["none"] : []),
      ],
      authorization_response_iss_parameter_supported: true,
    };
  }

  /** Starts an approval. The answer is for the page, or a redirect. */
  authorize(params: URLSearchParams): Authorization {
    const request = this.#parseRequest(params);
    if ("redirect" in request) return request;
    const challenge = this.#createChallenge("approve", request);
    const { client, name, callback } = request;
    const label = this.#findClient(client)?.label;
    const returnsTo = new URL(callback).host;
    return { name, returnsTo, challenge, ...(label && { label }) };
  }

  /** Finishes an approval, and returns where to send the browser. */
  async approve(
    params: URLSearchParams,
    challenge: string,
    assertion: Assertion,
  ): Promise<string> {
    const request = this.#parseRequest(params);
    if ("redirect" in request) throw new InvalidRequest("oauth.invalidRequest");
    this.#checkChallenge(challenge, "approve", request);
    const findPasskey = () => {
      const passkeys = this.#files.passkeys();
      const passkey = passkeys.find(({ id }) => id === assertion.id);
      if (passkey) return passkey;
      throw new InvalidRequest("oauth.unknownPasskey");
    };
    const expected = { host: this.#host, challenge };
    await verifyAssertion(assertion, findPasskey(), expected);
    // Check again: meanwhile, a second copy of this approval could have
    // finished, or the user could have removed the passkey.
    this.#checkChallenge(challenge, "approve", request);
    findPasskey();
    this.#useChallenge(challenge);

    const now = this.#now();
    for (const [hash, { expires }] of this.#codes) {
      if (now >= expires) this.#codes.delete(hash);
    }
    const code = newSecret();
    const { client, callback, codeChallenge } = request;
    this.#codes.set(hashSecret(code), {
      client,
      callback,
      codeChallenge,
      approval: { created: now, period: this.#files.periods().grants },
      expires: now + CODE_MS,
    });
    this.#log(`access approved for ${request.name}`);
    return this.#redirect(request, { code });
  }

  startEnrolling(code: string) {
    this.#checkEnrollCode(code);
    return {
      challenge: this.#createChallenge("enroll", hashSecret(code)),
      host: this.#host,
      // Always the same, so a device keeps one passkey for hilo, not several.
      user: createHash("sha256").update(this.#host).digest("base64url"),
    };
  }

  async finishEnrolling(
    code: string,
    challenge: string,
    registration: Registration,
  ): Promise<void> {
    this.#checkEnrollCode(code);
    this.#checkChallenge(challenge, "enroll", hashSecret(code));
    const expected = { host: this.#host, challenge };
    const passkey = await verifyRegistration(registration, expected);
    // Check again, because the link could have been used meanwhile.
    this.#checkEnrollCode(code);
    this.#files.enroll(passkey);
    this.#log("passkey added");
  }

  /** The token endpoint. */
  token(params: URLSearchParams, authorization?: string): TokenResponse {
    const get = (name: string) => single(params, name) ?? "";
    const client = this.#authenticate(params, authorization);
    if (!client) return refuse("invalid_client", 401);
    const resource = single(params, "resource");
    if (resource !== null && resource !== this.resource) {
      return refuse("invalid_target");
    }
    switch (get("grant_type")) {
      case "authorization_code":
        return this.#exchangeCode(client, {
          code: get("code"),
          callback: get("redirect_uri"),
          verifier: get("code_verifier"),
        });
      case "refresh_token": {
        const tokens = this.#grants.refresh(client, get("refresh_token"));
        if (tokens === "reused") {
          this.#log("access ended, because an old refresh token was used");
        }
        if (!tokens || tokens === "reused") return refuse("invalid_grant");
        return accept(tokens);
      }
      default:
        return refuse("unsupported_grant_type");
    }
  }

  /** Whether an Authorization header allows access. */
  isAuthorized(header: string | undefined): boolean {
    const token = /^Bearer ([\w.-]{1,200})$/i.exec(header ?? "")?.[1];
    const client = token && this.#grants.check(token);
    // Checked here too, so that turning off Claude Code ends its access.
    return Boolean(client && this.#findClient(client));
  }

  #exchangeCode(
    client: string,
    sent: { code: string; callback: string; verifier: string },
  ): TokenResponse {
    const code = this.#codes.get(hashSecret(sent.code));
    if (!code || code.client !== client || this.#now() >= code.expires) {
      return refuse("invalid_grant");
    }
    // The user has since ended all access.
    if (code.approval.period !== this.#files.periods().grants) {
      return refuse("invalid_grant");
    }
    if (code.grant !== undefined) {
      // Someone else may have used it first.
      this.#grants.revoke(code.grant);
      this.#log("access ended, because its code was used twice");
      return refuse("invalid_grant");
    }
    const challenge = createHash("sha256")
      .update(sent.verifier)
      .digest("base64url");
    const valid =
      /^[\w.~-]{43,128}$/.test(sent.verifier) &&
      challenge === code.codeChallenge &&
      sent.callback === code.callback;
    if (!valid) {
      this.#codes.delete(hashSecret(sent.code));
      return refuse("invalid_grant");
    }
    const { id, tokens } = this.#grants.create(client, code.approval);
    code.grant = id;
    return accept(tokens);
  }

  /** Returns the client's ID, once it has proved who it is. */
  #authenticate(
    params: URLSearchParams,
    authorization?: string,
  ): string | null {
    let id = single(params, "client_id");
    let secret = single(params, "client_secret");
    if (authorization !== undefined) {
      const encoded = /^Basic ([\w+/=-]{1,1000})$/i.exec(authorization)?.[1];
      if (!encoded || secret !== null) return null;
      const text = Buffer.from(encoded, "base64").toString();
      const colon = text.indexOf(":");
      const basicId = text.slice(0, Math.max(colon, 0));
      if (id !== null && id !== basicId) return null;
      id = basicId;
      secret = text.slice(colon + 1);
    }
    const client = id && this.#findClient(id);
    if (!client) return null;
    if (!client.isSecret) return secret ? null : id;
    return secret && client.isSecret(secret) ? id : null;
  }

  /** Agents are read each time, so adding or removing one needs no restart. */
  #findClient(id: string): Client | undefined {
    const builtIn = this.#builtIn.get(id);
    if (builtIn) return builtIn;
    const agent = this.#files.agents().find((item) => item.id === id);
    return (
      agent && {
        name: agent.name,
        isSecret: (secret) => matchesHash(secret, agent.secret),
        isCallback: (uri) => uri === agent.callback,
      }
    );
  }

  #parseRequest(
    params: URLSearchParams,
  ): AuthorizationRequest | { redirect: string } {
    const client = single(params, "client_id") ?? "";
    const callback = single(params, "redirect_uri") ?? "";
    const known = this.#findClient(client);
    // Until both are known to be right, a redirect could go to an attacker.
    if (!known) throw new InvalidRequest("oauth.unknownClient");
    if (!known.isCallback(callback)) {
      throw new InvalidRequest("oauth.unknownCallback");
    }
    for (const name of params.keys()) single(params, name);
    const state = single(params, "state");
    const { name } = known;
    const parsed = requestSchema.safeParse(Object.fromEntries(params));
    const refused = (error: string) => ({
      redirect: this.#redirect({ callback, state }, { error }),
    });
    if (!parsed.success) return refused("invalid_request");
    if (parsed.data.resource !== this.resource) {
      return refused("invalid_target");
    }
    const codeChallenge = parsed.data.code_challenge;
    return { client, name, callback, state, codeChallenge };
  }

  #redirect(
    { callback, state }: { callback: string; state: string | null },
    result: Record<string, string>,
  ): string {
    const url = new URL(callback);
    for (const [name, value] of Object.entries(result)) {
      url.searchParams.set(name, value);
    }
    if (state !== null) url.searchParams.set("state", state);
    url.searchParams.set("iss", this.#issuer);
    return url.href;
  }

  #checkEnrollCode(code: string): void {
    if (!this.#files.isEnrollCode(code)) {
      throw new InvalidRequest("oauth.linkExpired", {
        command: PASSKEY_COMMAND,
      });
    }
  }

  /** An expiry, a random value, and a signature over both and the purpose. */
  #createChallenge(purpose: string, subject: unknown): string {
    const start = Buffer.alloc(24);
    start.writeBigUInt64BE(BigInt(this.#now() + APPROVAL_MS));
    randomBytes(16).copy(start, 8);
    const signature = this.#sign(start, purpose, subject);
    return Buffer.concat([start, signature]).toString("base64url");
  }

  #checkChallenge(challenge: string, purpose: string, subject: unknown): void {
    const bytes = Buffer.from(challenge, "base64url");
    const start = bytes.subarray(0, 24);
    const signature = bytes.subarray(24);
    const genuine =
      signature.length === 32 &&
      timingSafeEqual(signature, this.#sign(start, purpose, subject));
    // Compared as bytes, because one value can have several spellings.
    const used = this.#usedChallenges.has(bytes.toString("base64url"));
    if (!genuine || used || this.#now() >= start.readBigUInt64BE()) {
      throw new InvalidRequest("oauth.expired");
    }
  }

  /** Called only after a valid passkey, so strangers can't fill the list. */
  #useChallenge(challenge: string): void {
    const now = this.#now();
    for (const [used, expires] of this.#usedChallenges) {
      if (now >= expires) this.#usedChallenges.delete(used);
    }
    const bytes = Buffer.from(challenge, "base64url");
    this.#usedChallenges.set(bytes.toString("base64url"), now + APPROVAL_MS);
  }

  #sign(start: Buffer, purpose: string, subject: unknown): Buffer {
    return createHmac("sha256", this.#challengeKey)
      .update(start)
      .update(JSON.stringify([purpose, subject]))
      .digest();
  }
}

/** Repeating a parameter could make two programs read it differently. */
function single(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  if (values.length > 1) throw new InvalidRequest("oauth.repeatedParameter");
  return values[0] ?? null;
}

function refuse(error: string, status = 400): TokenResponse {
  return { status, body: { error } };
}

function accept({ access, refresh }: Tokens): TokenResponse {
  return {
    status: 200,
    body: {
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_MS / 1000,
      refresh_token: refresh,
    },
  };
}
