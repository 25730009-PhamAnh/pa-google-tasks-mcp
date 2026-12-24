/**
 * Streamable HTTP transport as a standard Fetch handler:
 * `(request: Request) => Promise<Response>`. Any runtime with the Fetch API can
 * serve it; src/http.ts wraps it in a plain Node HTTP server.
 *
 * Three ways to authorize, picked by the options:
 *
 * - Sign in with Google (`signIn` set): the server is an OAuth authorization
 *   server for MCP clients. Clients register themselves, the user signs in
 *   with Google, and each connection reaches only that user's tasks.
 * - Server-held Google account (`google` set): the server uses its own Google
 *   refresh token, and clients must send `Authorization: Bearer <authToken>`.
 * - Pass-through (neither): each client brings its own Google access token as
 *   the Bearer token. The server advertises Google as its authorization server
 *   (RFC 9728) and stores nothing.
 */
import { RefreshingToken, StaticToken, TASKS_SCOPE, type TokenProvider } from "./google.js";
import { PARSE_ERROR, SERVER_INFO, processPayload, rpcError } from "./mcp.js";
import {
  AuthorizationServer,
  CORS_HEADERS,
  GrantRevokedError,
  type AuthorizationServerOptions,
} from "./oauth.js";
import { timingSafeEqual } from "./crypto.js";

export interface HandlerOptions {
  /** URL path of the MCP endpoint. Default "/mcp". */
  path?: string;
  /** Sign in with Google: the server runs its own OAuth for MCP clients. */
  signIn?: Omit<AuthorizationServerOptions, "mcpPath">;
  /** Server-held Google account, shared by every client that knows authToken. */
  google?: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    /** Shared secret clients must send as the Bearer token. Required. */
    authToken: string;
  };
}

export type FetchHandler = ((request: Request) => Promise<Response>) & {
  /** Present in sign-in mode; resolves once the server secret is checked. */
  ready: () => Promise<void>;
};

const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS_HEADERS, ...headers },
  });
}

function bearer(request: Request): string | undefined {
  const match = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || undefined;
}

function callsTools(payload: unknown): boolean {
  const messages = Array.isArray(payload) ? payload : [payload];
  return messages.some(
    (m) => typeof m === "object" && m !== null && (m as { method?: unknown }).method === "tools/call",
  );
}

export function createFetchHandler(options: HandlerOptions = {}): FetchHandler {
  const mcpPath = options.path ?? "/mcp";
  const google = options.google;
  if (google && !google.authToken) {
    throw new Error("A server-held Google account needs an auth token for clients (MCP_AUTH_TOKEN).");
  }
  if (google && options.signIn) throw new Error("Choose either signIn or a server-held Google account.");

  const serverTokens = google
    ? new RefreshingToken(google.clientId, google.clientSecret, google.refreshToken)
    : undefined;
  const auth = options.signIn ? new AuthorizationServer({ ...options.signIn, mcpPath }) : undefined;

  function unauthorized(request: Request): Response {
    if (auth) return auth.unauthorized(request);
    if (google) {
      return json(rpcError(null, -32001, "Unauthorized."), 401, {
        "www-authenticate": 'Bearer realm="pa-google-tasks-mcp"',
      });
    }
    const metadataUrl = new URL(PROTECTED_RESOURCE_PATH + mcpPath, request.url).toString();
    return json(rpcError(null, -32001, "Unauthorized."), 401, {
      "www-authenticate": `Bearer resource_metadata="${metadataUrl}", scope="${TASKS_SCOPE}"`,
    });
  }

  async function tokensFor(
    request: Request,
  ): Promise<{ tokens: TokenProvider; grantId?: string } | undefined> {
    if (auth) return auth.authenticate(request);
    const presented = bearer(request);
    if (!presented) return undefined;
    if (google) return timingSafeEqual(presented, google.authToken) ? { tokens: serverTokens! } : undefined;
    return { tokens: new StaticToken(presented) };
  }

  const handle = async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (auth) {
      const oauthResponse = await auth.handle(request);
      if (oauthResponse) return oauthResponse;
    } else if (
      !google &&
      request.method === "GET" &&
      (url.pathname === PROTECTED_RESOURCE_PATH || url.pathname === PROTECTED_RESOURCE_PATH + mcpPath)
    ) {
      // Pass-through: point clients at Google.
      return json({
        resource: new URL(mcpPath, request.url).toString(),
        authorization_servers: ["https://accounts.google.com"],
        scopes_supported: [TASKS_SCOPE],
        bearer_methods_supported: ["header"],
        resource_name: SERVER_INFO.title,
      });
    }

    if (url.pathname === mcpPath) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
      if (request.method !== "POST") {
        // No server-initiated SSE stream and no sessions to delete.
        return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST", ...CORS_HEADERS } });
      }
      const caller = await tokensFor(request);
      if (!caller) return unauthorized(request);

      let payload: unknown;
      try {
        payload = await request.json();
      } catch {
        return json(rpcError(null, PARSE_ERROR, "Parse error."), 400);
      }

      if (auth && caller.grantId && callsTools(payload)) {
        // Make sure the user's Google sign-in still works before running tools,
        // so a dead one makes the client sign in again.
        try {
          await caller.tokens.accessToken();
        } catch (err) {
          if (err instanceof GrantRevokedError) {
            await auth.revokeGrant(caller.grantId);
            return auth.unauthorized(request, "invalid_token");
          }
          throw err;
        }
      }

      const result = await processPayload(payload, caller.tokens);
      return result === undefined ? new Response(null, { status: 202, headers: CORS_HEADERS }) : json(result);
    }

    if (url.pathname === "/" && request.method === "GET") {
      return new Response(`Google Tasks MCP server. MCP endpoint: ${mcpPath}\n`, {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  } as FetchHandler;
  handle.ready = async () => {
    await auth?.ready();
  };
  return handle;
}
