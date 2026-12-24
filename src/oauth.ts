/**
 * The server's own OAuth 2.1 authorization server, so MCP clients can connect
 * with just "Sign in with Google": no client ID or secret on the client side.
 *
 * - MCP clients register automatically, by Client ID Metadata Document (an
 *   https client_id URL) or Dynamic Client Registration (RFC 7591).
 * - /authorize checks the client and redirect URI, shows a consent page, then
 *   sends the user to Google (PKCE, Tasks scope only).
 * - Google's callback creates a grant holding that user's Google tokens,
 *   encrypted, and returns a one-time code to the MCP client.
 * - /token swaps the code (PKCE S256 required) for an access token and a
 *   rotating refresh token. Only hashes of codes and tokens are stored.
 *
 * Each grant holds one user's own Google tokens, so a client only ever reaches
 * the tasks of the person who signed in.
 */
import { AUTH_URL, GoogleApiError, TASKS_SCOPE, postToken, type TokenProvider } from "./google.js";
import { Sealer, base64Url, randomToken, sha256, timingSafeEqual } from "./crypto.js";
import { consentPage, messagePage } from "./pages.js";
import type { Store } from "./store.js";

export interface AuthorizationServerOptions {
  store: Store;
  /** Google OAuth client (type "Web application") with GOOGLE_CALLBACK_PATH registered. */
  google: { clientId: string; clientSecret: string };
  /** Server secret, 32+ characters, used to encrypt stored Google tokens. */
  secret: string;
  /** Path of the MCP endpoint. Default "/mcp". */
  mcpPath?: string;
  /** Access token lifetime in seconds. Default 3600. */
  accessTokenTtl?: number;
  /** Refresh token lifetime in seconds (sliding). Default 30 days. */
  refreshTokenTtl?: number;
  /** Allow Dynamic Client Registration at /register. Default true. */
  dynamicRegistration?: boolean;
  /**
   * Accept https client_id URLs (Client ID Metadata Documents). Default true.
   * Pass { allowedHosts } to only fetch documents from those hosts.
   */
  clientMetadataDocuments?: boolean | { allowedHosts: string[] };
}

export const GOOGLE_CALLBACK_PATH = "/oauth/google/callback";
export const MCP_SCOPE = "tasks";

const FLOW_TTL = 600;
const CODE_TTL = 300;
const CLIENT_TTL = 180 * 24 * 3600;
const CIMD_CACHE_TTL = 3600;
const CSRF_COOKIE = "__Host-gtmcp_csrf";
const STATE_COOKIE = "__Host-gtmcp_state";

interface Client {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  /** "none" for public clients, otherwise a secret is required at /token. */
  tokenEndpointAuthMethod: "none" | "client_secret_post" | "client_secret_basic";
  clientSecretHash?: string;
  /** Set for clients identified by a metadata document URL. */
  metadataDocument?: boolean;
}

interface PendingAuthorization {
  clientId: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  resource?: string;
}

interface ConsentRecord {
  request: PendingAuthorization;
  csrf: string;
}

interface GoogleFlowRecord {
  request: PendingAuthorization;
  googleVerifier: string;
}

interface CodeRecord extends PendingAuthorization {
  grantId: string;
}

interface GoogleTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}

interface GrantRecord {
  clientId: string;
  createdAt: number;
  /** Google tokens, encrypted with the server secret. */
  google: string;
}

interface TokenRecord {
  grantId: string;
  clientId: string;
}

class OAuthError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(description);
  }
}

/** The user's Google sign-in is gone (revoked, or expired by Google). */
export class GrantRevokedError extends Error {}

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://accounts.google.com; frame-ancestors 'none'; base-uri 'none'",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id",
  "access-control-expose-headers": "www-authenticate",
  "access-control-max-age": "86400",
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS_HEADERS, ...headers },
  });
}

function html(body: string, status = 200, cookies: string[] = []): Response {
  const headers = new Headers({ "content-type": "text/html; charset=utf-8", ...SECURITY_HEADERS });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(body, { status, headers });
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function cookie(name: string, value: string, sameSite: "Strict" | "Lax", maxAge: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}`;
}

function readCookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}

function errorPage(message: string, status = 400): Response {
  return html(messagePage("Could not connect Google Tasks", message), status);
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const BLOCKED_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "about:", "blob:"]);

/** Accepts https, http on loopback only, or an app's own custom scheme. */
function validRedirectUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2000) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  return !BLOCKED_SCHEMES.has(url.protocol);
}

/** Exact match, except loopback http URIs, which may use any port (RFC 8252). */
function redirectUriMatches(registered: string, presented: string): boolean {
  if (registered === presented) return true;
  try {
    const a = new URL(registered);
    const b = new URL(presented);
    return (
      a.protocol === "http:" &&
      b.protocol === "http:" &&
      LOOPBACK_HOSTS.has(a.hostname) &&
      a.hostname === b.hostname &&
      a.pathname === b.pathname &&
      a.search === b.search
    );
  } catch {
    return false;
  }
}

function isIpLiteral(hostname: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.startsWith("[");
}

export class AuthorizationServer {
  private readonly store: Store;
  private readonly mcpPath: string;
  private readonly accessTtl: number;
  private readonly refreshTtl: number;
  private readonly sealer: Promise<Sealer>;

  constructor(private readonly options: AuthorizationServerOptions) {
    if (!options.google.clientId || !options.google.clientSecret) {
      throw new Error("The sign-in mode needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.");
    }
    this.store = options.store;
    this.mcpPath = options.mcpPath ?? "/mcp";
    this.accessTtl = options.accessTokenTtl ?? 3600;
    this.refreshTtl = options.refreshTokenTtl ?? 30 * 24 * 3600;
    this.sealer = Sealer.fromSecret(options.secret);
    // Surface a bad secret at startup rather than on the first sign-in.
    this.sealer.catch(() => undefined);
  }

  private get cimdEnabled(): boolean {
    return this.options.clientMetadataDocuments !== false;
  }

  private get dcrEnabled(): boolean {
    return this.options.dynamicRegistration !== false;
  }

  /** Validates the secret. Call once at startup. */
  async ready(): Promise<void> {
    await this.sealer;
  }

  // ---------- metadata ----------

  resourceUrl(request: Request): string {
    return new URL(this.mcpPath, request.url).toString();
  }

  private issuer(request: Request): string {
    return new URL(request.url).origin;
  }

  protectedResourceMetadata(request: Request): Response {
    return json({
      resource: this.resourceUrl(request),
      authorization_servers: [this.issuer(request)],
      scopes_supported: [MCP_SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: "Google Tasks",
    });
  }

  private authorizationServerMetadata(request: Request): Response {
    const issuer = this.issuer(request);
    return json({
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      ...(this.dcrEnabled ? { registration_endpoint: `${issuer}/register` } : {}),
      scopes_supported: [MCP_SCOPE],
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      client_id_metadata_document_supported: this.cimdEnabled,
      authorization_response_iss_parameter_supported: true,
    });
  }

  unauthorized(request: Request, error?: "invalid_token"): Response {
    const metadata = new URL(`/.well-known/oauth-protected-resource${this.mcpPath}`, request.url).toString();
    const parts = [`resource_metadata="${metadata}"`, `scope="${MCP_SCOPE}"`];
    if (error) parts.unshift(`error="${error}"`);
    return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized." } }, 401, {
      "www-authenticate": `Bearer ${parts.join(", ")}`,
    });
  }

  // ---------- routing ----------

  /** Handles OAuth routes. Returns undefined for any other path. */
  async handle(request: Request): Promise<Response | undefined> {
    const { pathname } = new URL(request.url);
    const method = request.method;
    const isOAuthPath =
      pathname.startsWith("/.well-known/oauth-") ||
      pathname === "/authorize" ||
      pathname === "/token" ||
      pathname === "/register" ||
      pathname === GOOGLE_CALLBACK_PATH;
    if (!isOAuthPath) return undefined;

    if (method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });

    try {
      if (method === "GET" && pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return this.protectedResourceMetadata(request);
      }
      if (method === "GET" && pathname.startsWith("/.well-known/oauth-authorization-server")) {
        return this.authorizationServerMetadata(request);
      }
      if (pathname === "/register" && method === "POST" && this.dcrEnabled) return await this.register(request);
      if (pathname === "/authorize" && method === "GET") return await this.showConsent(request);
      if (pathname === "/authorize" && method === "POST") return await this.approve(request);
      if (pathname === GOOGLE_CALLBACK_PATH && method === "GET") return await this.googleCallback(request);
      if (pathname === "/token" && method === "POST") return await this.token(request);
    } catch (err) {
      if (err instanceof OAuthError) {
        return json({ error: err.error, error_description: err.description }, err.status);
      }
      console.error("oauth request failed", pathname, err);
      return json({ error: "server_error", error_description: "Internal error." }, 500);
    }
    return new Response("Not found", { status: 404 });
  }

  // ---------- clients ----------

  private async register(request: Request): Promise<Response> {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      throw new OAuthError("invalid_client_metadata", "Body must be JSON.");
    }
    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 10) {
      throw new OAuthError("invalid_redirect_uri", "redirect_uris must list 1 to 10 URIs.");
    }
    if (!redirectUris.every(validRedirectUri)) {
      throw new OAuthError(
        "invalid_redirect_uri",
        "Redirect URIs must be https, http on localhost, or an app's own scheme, without a fragment.",
      );
    }
    const authMethod = body.token_endpoint_auth_method ?? "client_secret_basic";
    if (authMethod !== "none" && authMethod !== "client_secret_post" && authMethod !== "client_secret_basic") {
      throw new OAuthError("invalid_client_metadata", "Unsupported token_endpoint_auth_method.");
    }
    const grantTypes = body.grant_types ?? ["authorization_code", "refresh_token"];
    if (
      !Array.isArray(grantTypes) ||
      !grantTypes.every((g) => g === "authorization_code" || g === "refresh_token")
    ) {
      throw new OAuthError("invalid_client_metadata", "Only authorization_code and refresh_token are supported.");
    }
    const responseTypes = body.response_types ?? ["code"];
    if (!Array.isArray(responseTypes) || !responseTypes.every((r) => r === "code")) {
      throw new OAuthError("invalid_client_metadata", "Only the code response type is supported.");
    }
    const clientName =
      typeof body.client_name === "string" && body.client_name.trim()
        ? body.client_name.trim().slice(0, 100)
        : "An unnamed app";

    const clientId = randomToken(16);
    const clientSecret = authMethod === "none" ? undefined : randomToken(32);
    const client: Client = {
      clientId,
      clientName,
      redirectUris: redirectUris as string[],
      tokenEndpointAuthMethod: authMethod,
      clientSecretHash: clientSecret ? await sha256(clientSecret) : undefined,
    };
    await this.store.put(`client:${clientId}`, JSON.stringify(client), CLIENT_TTL);

    return json(
      {
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: clientName,
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: authMethod,
        grant_types: grantTypes,
        response_types: ["code"],
      },
      201,
    );
  }

  private async lookupClient(clientId: string): Promise<Client | undefined> {
    if (clientId.startsWith("https://")) return this.fetchClientMetadata(clientId);
    const raw = await this.store.get(`client:${clientId}`);
    return raw ? (JSON.parse(raw) as Client) : undefined;
  }

  /** Client ID Metadata Document: the client_id is an https URL serving its metadata. */
  private async fetchClientMetadata(clientId: string): Promise<Client | undefined> {
    if (!this.cimdEnabled) return undefined;
    let url: URL;
    try {
      url = new URL(clientId);
    } catch {
      return undefined;
    }
    if (url.protocol !== "https:" || url.pathname === "/" || url.username || url.password || url.hash) {
      return undefined;
    }
    if (isIpLiteral(url.hostname) || url.hostname === "localhost" || url.hostname.endsWith(".localhost")) {
      return undefined;
    }
    const policy = this.options.clientMetadataDocuments;
    if (typeof policy === "object" && !policy.allowedHosts.includes(url.hostname)) return undefined;

    const cacheKey = `cimd:${await sha256(clientId)}`;
    const cached = await this.store.get(cacheKey);
    if (cached) return JSON.parse(cached) as Client;

    let doc: Record<string, unknown>;
    try {
      const res = await fetch(clientId, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return undefined;
      const text = await res.text();
      if (text.length > 10_000) return undefined;
      doc = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return undefined;
    }
    if (doc.client_id !== clientId) return undefined;
    const redirectUris = doc.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0 || !redirectUris.every(validRedirectUri)) {
      return undefined;
    }
    // Only public clients: this server does not verify private_key_jwt.
    if (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== "none") {
      return undefined;
    }
    const client: Client = {
      clientId,
      clientName:
        typeof doc.client_name === "string" && doc.client_name.trim()
          ? doc.client_name.trim().slice(0, 100)
          : url.hostname,
      redirectUris: redirectUris as string[],
      tokenEndpointAuthMethod: "none",
      metadataDocument: true,
    };
    await this.store.put(cacheKey, JSON.stringify(client), CIMD_CACHE_TTL);
    return client;
  }

  // ---------- authorization ----------

  private authorizationRedirect(
    request: PendingAuthorization,
    issuer: string,
    params: Record<string, string>,
  ): Response {
    const url = new URL(request.redirectUri);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (request.state !== undefined) url.searchParams.set("state", request.state);
    url.searchParams.set("iss", issuer);
    return redirect(url.toString());
  }

  /** GET /authorize: validate the request and show the consent page. */
  private async showConsent(request: Request): Promise<Response> {
    const params = new URL(request.url).searchParams;
    const clientId = params.get("client_id");
    const redirectUri = params.get("redirect_uri");
    if (!clientId) return errorPage("The sign-in request has no client_id.");
    const client = await this.lookupClient(clientId);
    if (!client) return errorPage("This app is not registered with the server, or its metadata could not be read.");
    if (!redirectUri || !client.redirectUris.some((r) => redirectUriMatches(r, redirectUri))) {
      return errorPage("The app's redirect address does not match the one it registered.");
    }
    if (!client.metadataDocument) {
      // Keep actively used registrations alive.
      await this.store.put(`client:${clientId}`, JSON.stringify(client), CLIENT_TTL);
    }

    const pending: PendingAuthorization = {
      clientId,
      redirectUri,
      state: params.get("state") ?? undefined,
      codeChallenge: params.get("code_challenge") ?? "",
      resource: params.get("resource") ?? undefined,
    };
    const issuer = this.issuer(request);
    if (params.get("response_type") !== "code") {
      return this.authorizationRedirect(pending, issuer, {
        error: "unsupported_response_type",
        error_description: "Only response_type=code is supported.",
      });
    }
    if (!pending.codeChallenge || params.get("code_challenge_method") !== "S256") {
      return this.authorizationRedirect(pending, issuer, {
        error: "invalid_request",
        error_description: "PKCE with code_challenge_method=S256 is required.",
      });
    }
    if (pending.resource !== undefined && pending.resource !== this.resourceUrl(request)) {
      return this.authorizationRedirect(pending, issuer, {
        error: "invalid_target",
        error_description: "Unknown resource.",
      });
    }

    const consentId = randomToken();
    const csrf = randomToken();
    const record: ConsentRecord = { request: pending, csrf };
    await this.store.put(`consent:${consentId}`, JSON.stringify(record), FLOW_TTL);

    let redirectHost = redirectUri;
    try {
      const parsed = new URL(redirectUri);
      redirectHost = parsed.host || parsed.protocol;
    } catch {
      // keep raw
    }
    return html(
      consentPage({
        clientName: client.clientName,
        clientIdHost: client.metadataDocument ? new URL(client.clientId).host : undefined,
        redirectHost,
        consentId,
        csrf,
      }),
      200,
      [cookie(CSRF_COOKIE, csrf, "Strict", FLOW_TTL)],
    );
  }

  /** POST /authorize: the user approved or cancelled. */
  private async approve(request: Request): Promise<Response> {
    const form = await request.formData();
    const consentId = form.get("consent_id");
    const csrf = form.get("csrf");
    const cookieCsrf = readCookie(request, CSRF_COOKIE);
    if (typeof consentId !== "string" || typeof csrf !== "string" || !cookieCsrf) {
      return errorPage("The approval form is incomplete. Start the connection again from your app.");
    }
    const raw = await this.take(`consent:${consentId}`);
    if (!raw) return errorPage("This approval has expired. Start the connection again from your app.");
    const consent = JSON.parse(raw) as ConsentRecord;
    if (!timingSafeEqual(csrf, consent.csrf) || !timingSafeEqual(cookieCsrf, consent.csrf)) {
      return errorPage("The approval could not be verified. Start the connection again from your app.", 403);
    }
    const clearCsrf = cookie(CSRF_COOKIE, "", "Strict", 0);
    if (form.get("action") !== "approve") {
      const response = this.authorizationRedirect(consent.request, this.issuer(request), {
        error: "access_denied",
        error_description: "The user cancelled.",
      });
      response.headers.append("set-cookie", clearCsrf);
      return response;
    }

    const state = randomToken();
    const googleVerifier = randomToken(48);
    const flow: GoogleFlowRecord = { request: consent.request, googleVerifier };
    await this.store.put(`gflow:${state}`, JSON.stringify(flow), FLOW_TTL);

    const challenge = base64Url(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(googleVerifier))),
    );
    const url = new URL(AUTH_URL);
    url.searchParams.set("client_id", this.options.google.clientId);
    url.searchParams.set("redirect_uri", new URL(GOOGLE_CALLBACK_PATH, request.url).toString());
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", TASKS_SCOPE);
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    return redirect(url.toString(), [cookie(STATE_COOKIE, state, "Lax", FLOW_TTL), clearCsrf]);
  }

  /** GET /oauth/google/callback: Google sends the user back. */
  private async googleCallback(request: Request): Promise<Response> {
    const params = new URL(request.url).searchParams;
    const state = params.get("state");
    const cookieState = readCookie(request, STATE_COOKIE);
    if (!state || !cookieState || !timingSafeEqual(state, cookieState)) {
      return errorPage("The Google sign-in could not be verified. Start the connection again from your app.", 403);
    }
    const raw = await this.take(`gflow:${state}`);
    if (!raw) return errorPage("This sign-in has expired. Start the connection again from your app.");
    const flow = JSON.parse(raw) as GoogleFlowRecord;
    const issuer = this.issuer(request);
    const clearState = cookie(STATE_COOKIE, "", "Lax", 0);

    const fail = (error: string, description: string) => {
      const response = this.authorizationRedirect(flow.request, issuer, { error, error_description: description });
      response.headers.append("set-cookie", clearState);
      return response;
    };

    if (params.get("error")) return fail("access_denied", "Google access was not granted.");
    const code = params.get("code");
    if (!code) return fail("server_error", "Google returned no code.");

    let tokens: GoogleTokens;
    try {
      const token = await postToken({
        grant_type: "authorization_code",
        code,
        redirect_uri: new URL(GOOGLE_CALLBACK_PATH, request.url).toString(),
        client_id: this.options.google.clientId,
        client_secret: this.options.google.clientSecret,
        code_verifier: flow.googleVerifier,
      });
      if (!(token.scope ?? "").split(" ").includes(TASKS_SCOPE)) {
        return fail("access_denied", "Google Tasks access was not granted.");
      }
      tokens = {
        accessToken: token.access_token,
        refreshToken: token.refresh_token,
        expiresAt: Date.now() + token.expires_in * 1000,
      };
    } catch (err) {
      console.error("Google code exchange failed", (err as Error).message);
      return fail("server_error", "Could not complete the Google sign-in.");
    }

    const grantId = randomToken(24);
    const grant: GrantRecord = {
      clientId: flow.request.clientId,
      createdAt: Date.now(),
      google: await (await this.sealer).seal(tokens),
    };
    await this.store.put(`grant:${grantId}`, JSON.stringify(grant), this.refreshTtl);

    const ourCode = randomToken();
    const record: CodeRecord = { ...flow.request, grantId };
    await this.store.put(`code:${await sha256(ourCode)}`, JSON.stringify(record), CODE_TTL);

    const response = this.authorizationRedirect(flow.request, issuer, { code: ourCode });
    response.headers.append("set-cookie", clearState);
    return response;
  }

  // ---------- tokens ----------

  private async take(key: string): Promise<string | null> {
    if (this.store.take) return this.store.take(key);
    const value = await this.store.get(key);
    if (value !== null) await this.store.delete(key);
    return value;
  }

  /** Works out which client is calling /token and checks its secret if it has one. */
  private async authenticateClient(request: Request, form: URLSearchParams): Promise<Client> {
    let clientId = form.get("client_id") ?? undefined;
    let secret = form.get("client_secret") ?? undefined;
    const basic = request.headers.get("authorization")?.match(/^Basic\s+(.+)$/i)?.[1];
    if (basic) {
      try {
        const decoded = atob(basic);
        const colon = decoded.indexOf(":");
        if (colon < 0) throw new Error("no colon");
        clientId = decodeURIComponent(decoded.slice(0, colon));
        secret = decodeURIComponent(decoded.slice(colon + 1));
      } catch {
        throw new OAuthError("invalid_client", "Malformed Basic credentials.", 401);
      }
    }
    if (!clientId) throw new OAuthError("invalid_client", "client_id is required.", 401);
    const client = await this.lookupClient(clientId);
    if (!client) throw new OAuthError("invalid_client", "Unknown client.", 401);
    if (client.tokenEndpointAuthMethod !== "none") {
      if (!secret || !client.clientSecretHash || !timingSafeEqual(await sha256(secret), client.clientSecretHash)) {
        throw new OAuthError("invalid_client", "Client authentication failed.", 401);
      }
    }
    return client;
  }

  private async issueTokens(grantId: string, clientId: string): Promise<Response> {
    const accessToken = randomToken();
    const refreshToken = randomToken();
    const record: TokenRecord = { grantId, clientId };
    await this.store.put(`access:${await sha256(accessToken)}`, JSON.stringify(record), this.accessTtl);
    await this.store.put(`refresh:${await sha256(refreshToken)}`, JSON.stringify(record), this.refreshTtl);
    return json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: this.accessTtl,
      refresh_token: refreshToken,
      scope: MCP_SCOPE,
    });
  }

  private async token(request: Request): Promise<Response> {
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.includes("application/x-www-form-urlencoded")) {
      throw new OAuthError("invalid_request", "Use application/x-www-form-urlencoded.");
    }
    const form = new URLSearchParams(await request.text());
    const client = await this.authenticateClient(request, form);
    const grantType = form.get("grant_type");

    if (grantType === "authorization_code") {
      const code = form.get("code");
      const verifier = form.get("code_verifier");
      if (!code || !verifier) throw new OAuthError("invalid_request", "code and code_verifier are required.");
      const raw = await this.take(`code:${await sha256(code)}`);
      if (!raw) throw new OAuthError("invalid_grant", "The code is invalid, expired or already used.");
      const record = JSON.parse(raw) as CodeRecord;
      const challenge = base64Url(
        new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
      );
      const resource = form.get("resource");
      if (
        record.clientId !== client.clientId ||
        form.get("redirect_uri") !== record.redirectUri ||
        !timingSafeEqual(challenge, record.codeChallenge) ||
        (resource !== null && record.resource !== undefined && resource !== record.resource)
      ) {
        // A misused code revokes what it would have granted.
        await this.store.delete(`grant:${record.grantId}`);
        throw new OAuthError("invalid_grant", "The code does not match this client, redirect URI or verifier.");
      }
      return this.issueTokens(record.grantId, client.clientId);
    }

    if (grantType === "refresh_token") {
      const refreshToken = form.get("refresh_token");
      if (!refreshToken) throw new OAuthError("invalid_request", "refresh_token is required.");
      const raw = await this.take(`refresh:${await sha256(refreshToken)}`);
      if (!raw) throw new OAuthError("invalid_grant", "The refresh token is invalid or expired.");
      const record = JSON.parse(raw) as TokenRecord;
      if (record.clientId !== client.clientId) {
        throw new OAuthError("invalid_grant", "The refresh token belongs to another client.");
      }
      const grantRaw = await this.store.get(`grant:${record.grantId}`);
      if (!grantRaw) throw new OAuthError("invalid_grant", "The Google sign-in has ended. Sign in again.");
      // Sliding expiry for the grant itself.
      await this.store.put(`grant:${record.grantId}`, grantRaw, this.refreshTtl);
      return this.issueTokens(record.grantId, client.clientId);
    }

    throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
  }

  // ---------- resource side ----------

  /** Checks a Bearer token on an MCP request. Returns the grant's Google token source. */
  async authenticate(request: Request): Promise<{ grantId: string; tokens: TokenProvider } | undefined> {
    const presented = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    if (!presented) return undefined;
    const raw = await this.store.get(`access:${await sha256(presented)}`);
    if (!raw) return undefined;
    const { grantId } = JSON.parse(raw) as TokenRecord;
    if (!(await this.store.get(`grant:${grantId}`))) return undefined;
    return {
      grantId,
      tokens: new GrantTokens(this.store, this.sealer, this.options.google, grantId, this.refreshTtl),
    };
  }

  /** Ends a grant whose Google sign-in no longer works. */
  async revokeGrant(grantId: string): Promise<void> {
    await this.store.delete(`grant:${grantId}`);
  }
}

/** Google access tokens for one grant, refreshed and saved back as needed. */
class GrantTokens implements TokenProvider {
  constructor(
    private readonly store: Store,
    private readonly sealer: Promise<Sealer>,
    private readonly google: { clientId: string; clientSecret: string },
    private readonly grantId: string,
    private readonly grantTtl: number,
  ) {}

  async accessToken(): Promise<string> {
    const key = `grant:${this.grantId}`;
    const raw = await this.store.get(key);
    if (!raw) throw new GrantRevokedError("The sign-in has ended.");
    const grant = JSON.parse(raw) as GrantRecord;
    const sealer = await this.sealer;
    const tokens = await sealer.open<GoogleTokens>(grant.google);
    if (Date.now() < tokens.expiresAt - 60_000) return tokens.accessToken;
    if (!tokens.refreshToken) throw new GrantRevokedError("Google gave no refresh token; sign in again.");

    let fresh;
    try {
      fresh = await postToken({
        grant_type: "refresh_token",
        refresh_token: tokens.refreshToken,
        client_id: this.google.clientId,
        client_secret: this.google.clientSecret,
      });
    } catch (err) {
      if (err instanceof GoogleApiError && err.message.includes("invalid_grant")) {
        throw new GrantRevokedError("Google ended the sign-in.");
      }
      throw err;
    }
    const updated: GoogleTokens = {
      accessToken: fresh.access_token,
      refreshToken: fresh.refresh_token ?? tokens.refreshToken,
      expiresAt: Date.now() + fresh.expires_in * 1000,
    };
    grant.google = await sealer.seal(updated);
    await this.store.put(key, JSON.stringify(grant), this.grantTtl);
    return updated.accessToken;
  }
}
