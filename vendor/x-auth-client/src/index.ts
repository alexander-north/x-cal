import * as oauth from "oauth4webapi";
import { createCookieCodec, readCookie, sessionCookie, setCookie, transactionCookie } from "./cookies.ts";

export interface AuthEnvironment {
  ISSUER: string;
  CLIENT_ID: string;
  CLIENT_SECRET: string;
  SESSION_SECRET: string;
  APP_ORIGIN: string;
}

export interface Session {
  /** The pair of issuer and subject identifies the account. */
  issuer: string;
  sub: string;
  name?: string;
  email?: string;
  emailVerified?: boolean;
  expiresAt: number;
}

export interface AuthOptions {
  /** The default is client_secret_basic. Match the registered OIDC client. */
  tokenAuthMethod?: "client_secret_basic" | "client_secret_post";
  /** Must match the exact callback registered by the operator. */
  basePath?: "/auth" | "/api/xauth";
  sessionMaxAge?: number;
  /** After ID token verification, require explicit approval before issuing a local session. */
  authorizeSession?: (session: Readonly<Session>) => Promise<boolean>;
  fetch?: typeof fetch;
}

function routes<T extends "/auth" | "/api/xauth">(base: T) {
  if (base !== "/auth" && base !== "/api/xauth") throw new Error("Unsupported auth base path");
  return Object.freeze({ login: `${base}/login`, callback: `${base}/callback`, logout: `${base}/logout` } as const);
}

export const authPaths = routes("/auth");

interface Transaction {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  expiresAt: number;
}

const transactionMaxAge = 10 * 60;
const defaultSessionMaxAge = 8 * 60 * 60;
const secondsNow = () => Math.floor(Date.now() / 1000);

function httpsUrl(value: string | undefined, label: string): URL {
  if (!value) throw new Error(`${label} is required`);
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error(`${label} must be an HTTPS URL without credentials or a fragment`);
  }
  return url;
}

function safeReturnUrl(value: string | null, origin: string): string {
  if (value && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\")) {
    const url = new URL(value, origin);
    if (url.origin === origin) return url.href;
  }
  return origin + "/";
}

function reply(status: number, body: string | null, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Cache-Control", "no-store");
  responseHeaders.set("Referrer-Policy", "no-referrer");
  return new Response(body, { status, headers: responseHeaders });
}

function redirect(location: string, cookies: string[]): Response {
  const headers = new Headers({ Location: location });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return reply(303, null, headers);
}

function freshRecord(value: unknown): value is Record<string, unknown> & { expiresAt: number } {
  return (
    typeof value === "object" &&
    value !== null &&
    "expiresAt" in value &&
    Number.isSafeInteger(value.expiresAt) &&
    (value.expiresAt as number) > secondsNow()
  );
}

function isTransaction(value: unknown): value is Transaction {
  return (
    freshRecord(value) &&
    typeof value.state === "string" &&
    typeof value.nonce === "string" &&
    typeof value.verifier === "string" &&
    typeof value.returnTo === "string"
  );
}

function profileClaim(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 255 ? value : undefined;
}

export function createAuthClient(env: AuthEnvironment, options: AuthOptions = {}) {
  const issuer = httpsUrl(env.ISSUER, "ISSUER");
  const origin = httpsUrl(env.APP_ORIGIN, "APP_ORIGIN");
  if (issuer.search) throw new Error("ISSUER must not contain a query");
  if (origin.href !== origin.origin + "/") throw new Error("APP_ORIGIN must be an origin");
  if (!env.CLIENT_ID || !env.CLIENT_SECRET) throw new Error("OIDC client credentials are required");

  const { authorizeSession } = options;
  const sessionMaxAge = options.sessionMaxAge ?? defaultSessionMaxAge;
  if (!Number.isSafeInteger(sessionMaxAge) || sessionMaxAge < 1) {
    throw new Error("sessionMaxAge must be a positive integer");
  }

  const paths = routes(options.basePath === undefined ? "/auth" : options.basePath);
  const callbackUrl = origin.origin + paths.callback;
  const codec = createCookieCodec(env.SESSION_SECRET, [origin.origin, issuer.href, env.CLIENT_ID]);
  const oauthClient: oauth.Client = { client_id: env.CLIENT_ID };
  const clientAuth =
    options.tokenAuthMethod === "client_secret_post"
      ? oauth.ClientSecretPost(env.CLIENT_SECRET)
      : oauth.ClientSecretBasic(env.CLIENT_SECRET);
  const fetchOptions = { [oauth.customFetch]: options.fetch };

  async function discover(): Promise<oauth.AuthorizationServer> {
    const response = await oauth.discoveryRequest(issuer, fetchOptions);
    const server = await oauth.processDiscoveryResponse(issuer, response);
    httpsUrl(server.authorization_endpoint, "authorization_endpoint");
    httpsUrl(server.token_endpoint, "token_endpoint");
    httpsUrl(server.jwks_uri, "jwks_uri");
    return server;
  }

  async function getSession(request: Request): Promise<Session | undefined> {
    if (new URL(request.url).origin !== origin.origin) return undefined;
    const session = await codec.open(sessionCookie, readCookie(request, sessionCookie));
    if (!freshRecord(session) || typeof session.sub !== "string" || typeof session.issuer !== "string") {
      return undefined;
    }
    return {
      issuer: session.issuer,
      sub: session.sub,
      name: profileClaim(session.name),
      email: profileClaim(session.email),
      emailVerified: typeof session.emailVerified === "boolean" ? session.emailVerified : undefined,
      expiresAt: session.expiresAt,
    };
  }

  async function login(url: URL): Promise<Response> {
    const prompts = url.searchParams.getAll("prompt");
    if (prompts.length > 1 || (prompts.length === 1 && !["login", "consent"].includes(prompts[0]))) {
      return reply(400, "Unsupported sign-in prompt.");
    }
    try {
      const server = await discover();
      const authorize = new URL(server.authorization_endpoint!);
      const transaction: Transaction = {
        verifier: oauth.generateRandomCodeVerifier(),
        state: oauth.generateRandomState(),
        nonce: oauth.generateRandomNonce(),
        returnTo: safeReturnUrl(url.searchParams.get("returnTo"), origin.origin),
        expiresAt: secondsNow() + transactionMaxAge,
      };
      authorize.searchParams.set("client_id", oauthClient.client_id);
      authorize.searchParams.set("response_type", "code");
      authorize.searchParams.set("response_mode", "query");
      if (prompts.length) authorize.searchParams.set("prompt", prompts[0]);
      authorize.searchParams.set("scope", "openid profile email");
      authorize.searchParams.set("redirect_uri", callbackUrl);
      authorize.searchParams.set("code_challenge_method", "S256");
      authorize.searchParams.set("code_challenge", await oauth.calculatePKCECodeChallenge(transaction.verifier));
      authorize.searchParams.set("state", transaction.state);
      authorize.searchParams.set("nonce", transaction.nonce);

      const sealed = await codec.seal(transactionCookie, transaction);
      return redirect(authorize.href, [setCookie(transactionCookie, sealed, transactionMaxAge)]);
    } catch {
      return reply(502, "Sign-in is temporarily unavailable.");
    }
  }

  async function callback(request: Request, url: URL): Promise<Response> {
    const clearTransaction = setCookie(transactionCookie, "", 0);
    const transaction = await codec.open(transactionCookie, readCookie(request, transactionCookie));
    if (!isTransaction(transaction)) {
      return reply(400, "Sign-in session expired. Start again.", { "Set-Cookie": clearTransaction });
    }

    // Reject mismatched callbacks before sending any requests to the provider.
    if (url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== transaction.state) {
      return reply(400, "Sign-in could not be completed. Start again.");
    }

    try {
      const server = await discover();
      const params = oauth.validateAuthResponse(server, oauthClient, url, transaction.state);
      const tokenResponse = await oauth.authorizationCodeGrantRequest(
        server,
        oauthClient,
        clientAuth,
        params,
        callbackUrl,
        transaction.verifier,
        fetchOptions,
      );
      const tokens = await oauth.processAuthorizationCodeResponse(server, oauthClient, tokenResponse, {
        expectedNonce: transaction.nonce,
        requireIdToken: true,
      });
      await oauth.validateApplicationLevelSignature(server, tokenResponse, fetchOptions);
      const claims = oauth.getValidatedIdTokenClaims(tokens);
      if (!claims || !claims.sub || claims.sub.length > 255) throw new Error("Invalid identity");

      const session: Session = {
        issuer: claims.iss,
        sub: claims.sub,
        name: profileClaim(claims.name),
        email: profileClaim(claims.email),
        emailVerified: typeof claims.email_verified === "boolean" ? claims.email_verified : undefined,
        expiresAt: secondsNow() + sessionMaxAge,
      };
      if (authorizeSession !== undefined) {
        let allowed = false;
        try {
          allowed = (await authorizeSession(Object.freeze(session))) === true;
        } catch {
          // Keep application policy and lookup errors private.
        }
        if (!allowed) return reply(403, "Access denied.", { "Set-Cookie": clearTransaction });
      }
      const sealed = await codec.seal(sessionCookie, session);
      return redirect(transaction.returnTo, [clearTransaction, setCookie(sessionCookie, sealed, sessionMaxAge)]);
    } catch {
      return reply(400, "Sign-in could not be completed. Start again.", { "Set-Cookie": clearTransaction });
    }
  }

  async function handle(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path !== paths.login && path !== paths.callback && path !== paths.logout) {
      return undefined;
    }
    if (url.origin !== origin.origin) return reply(400, "Invalid request origin.");

    const method = path === paths.logout ? "POST" : "GET";
    if (request.method !== method) return reply(405, "Method not allowed.", { Allow: method });
    if (path === paths.login) return login(url);
    if (path === paths.callback) return callback(request, url);
    if (request.headers.get("Origin") !== origin.origin) return reply(403, "Forbidden.");

    return redirect(origin.origin + "/", [setCookie(sessionCookie, "", 0), setCookie(transactionCookie, "", 0)]);
  }

  return { handle, getSession, paths };
}
