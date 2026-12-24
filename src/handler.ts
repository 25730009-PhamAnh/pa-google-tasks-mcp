/**
 * Streamable HTTP transport as a standard Fetch handler:
 * `(request: Request) => Promise<Response>`. Any runtime with the Fetch API can
 * serve it; src/http.ts wraps it in a plain Node HTTP server.
 *
 * Two ways to authorize, picked by the options:
 *
 * - Server-held Google account (`google` set): the server uses its own Google
 *   refresh token, and clients must send `Authorization: Bearer <authToken>`.
 * - Pass-through (`google` not set): each client signs in to Google itself and
 *   sends its Google access token as the Bearer token. The server advertises
 *   Google as its authorization server (RFC 9728) and stores nothing.
 */
import { RefreshingToken, StaticToken, TASKS_SCOPE, type TokenProvider } from "./google.js";
import { PARSE_ERROR, SERVER_INFO, processPayload, rpcError } from "./mcp.js";

export interface HandlerOptions {
  /** URL path of the MCP endpoint. Default "/mcp". */
  path?: string;
  /** Server-held Google account. Leave out for pass-through mode. */
  google?: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    /** Shared secret clients must send as the Bearer token. Required. */
    authToken: string;
  };
}

const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

function bearer(request: Request): string | undefined {
  const header = request.headers.get("authorization");
  const match = header?.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || undefined;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function createFetchHandler(options: HandlerOptions = {}): (request: Request) => Promise<Response> {
  const mcpPath = options.path ?? "/mcp";
  const google = options.google;
  if (google && !google.authToken) {
    throw new Error("A server-held Google account needs an auth token for clients (MCP_AUTH_TOKEN).");
  }
  const serverTokens = google
    ? new RefreshingToken(google.clientId, google.clientSecret, google.refreshToken)
    : undefined;

  function unauthorized(request: Request): Response {
    const metadataUrl = new URL(PROTECTED_RESOURCE_PATH + mcpPath, request.url).toString();
    const challenge = google
      ? 'Bearer realm="pa-google-tasks-mcp"'
      : `Bearer resource_metadata="${metadataUrl}", scope="${TASKS_SCOPE}"`;
    return json(rpcError(null, -32001, "Unauthorized."), 401, { "www-authenticate": challenge });
  }

  function tokensFor(request: Request): TokenProvider | undefined {
    const presented = bearer(request);
    if (!presented) return undefined;
    if (google) return timingSafeEqual(presented, google.authToken) ? serverTokens : undefined;
    return new StaticToken(presented);
  }

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // RFC 9728 metadata, so pass-through clients know to sign in with Google.
    if (
      !google &&
      request.method === "GET" &&
      (url.pathname === PROTECTED_RESOURCE_PATH || url.pathname === PROTECTED_RESOURCE_PATH + mcpPath)
    ) {
      return json({
        resource: new URL(mcpPath, request.url).toString(),
        authorization_servers: ["https://accounts.google.com"],
        scopes_supported: [TASKS_SCOPE],
        bearer_methods_supported: ["header"],
        resource_name: SERVER_INFO.title,
      });
    }

    if (url.pathname === mcpPath) {
      if (request.method !== "POST") {
        // No server-initiated SSE stream and no sessions to delete.
        return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
      }
      const tokens = tokensFor(request);
      if (!tokens) return unauthorized(request);

      let payload: unknown;
      try {
        payload = await request.json();
      } catch {
        return json(rpcError(null, PARSE_ERROR, "Parse error."), 400);
      }
      const result = await processPayload(payload, tokens);
      return result === undefined ? new Response(null, { status: 202 }) : json(result);
    }

    if (url.pathname === "/" && request.method === "GET") {
      return new Response(`Google Tasks MCP server. MCP endpoint: ${mcpPath}\n`, {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  };
}
