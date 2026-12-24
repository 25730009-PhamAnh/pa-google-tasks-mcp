/**
 * Google OAuth and Google Tasks REST client. Uses only the Fetch API, so it runs
 * on Node 18+, Deno, Bun and edge runtimes alike.
 */

export const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
const TASKS_API = "https://tasks.googleapis.com/tasks/v1";

/** The only Google scope this server needs. */
export const TASKS_SCOPE = "https://www.googleapis.com/auth/tasks";

/** Error from a Google API, with the HTTP status kept for callers. */
export class GoogleApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GoogleApiError";
  }
}

/** Anything that can hand out a Google access token with the Tasks scope. */
export interface TokenProvider {
  accessToken(): Promise<string>;
}

export interface GoogleTokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  token_type: string;
}

/** Pulls only Google's error code and description out of an error body. */
function describeGoogleError(body: string): string {
  try {
    const parsed = JSON.parse(body) as {
      error?: string | { message?: string; status?: string };
      error_description?: string;
    };
    if (typeof parsed.error === "string") {
      return parsed.error_description
        ? `${parsed.error}: ${parsed.error_description}`
        : parsed.error;
    }
    if (parsed.error && typeof parsed.error === "object") {
      return parsed.error.message ?? parsed.error.status ?? "unknown error";
    }
  } catch {
    // Not JSON; fall through.
  }
  return body.slice(0, 200);
}

export async function postToken(params: Record<string, string>): Promise<GoogleTokenResponse> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new GoogleApiError(
      res.status,
      `Google token endpoint returned ${res.status} (${describeGoogleError(text)})`,
    );
  }
  return JSON.parse(text) as GoogleTokenResponse;
}

/** A fixed access token, e.g. one the MCP client sent as a Bearer token. */
export class StaticToken implements TokenProvider {
  constructor(private readonly token: string) {}
  async accessToken(): Promise<string> {
    return this.token;
  }
}

/**
 * Turns a long-lived Google refresh token into access tokens, caching each one
 * until shortly before it expires.
 */
export class RefreshingToken implements TokenProvider {
  private cached?: { token: string; expiresAt: number };
  private pending?: Promise<string>;

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly refreshToken: string,
  ) {}

  async accessToken(): Promise<string> {
    if (this.cached && Date.now() < this.cached.expiresAt - 60_000) return this.cached.token;
    this.pending ??= this.refresh().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async refresh(): Promise<string> {
    const token = await postToken({
      grant_type: "refresh_token",
      refresh_token: this.refreshToken,
      client_id: this.clientId,
      client_secret: this.clientSecret,
    });
    this.cached = { token: token.access_token, expiresAt: Date.now() + token.expires_in * 1000 };
    return token.access_token;
  }
}

export type Query = Record<string, string | number | boolean | undefined>;

/** Calls the Google Tasks REST API. Returns undefined for empty (204) responses. */
export async function tasksApi<T>(
  accessToken: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  options: { query?: Query; body?: unknown } = {},
): Promise<T | undefined> {
  const url = new URL(TASKS_API + path);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
  }
  const headers: Record<string, string> = { authorization: `Bearer ${accessToken}` };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const res = await fetch(url.toString(), { method, headers, body });
  const text = await res.text();
  if (!res.ok) {
    throw new GoogleApiError(
      res.status,
      `Google Tasks API returned ${res.status} (${describeGoogleError(text)})`,
    );
  }
  return text ? (JSON.parse(text) as T) : undefined;
}
