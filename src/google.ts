import type { Env, Props } from "./types";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const TASKS_API = "https://tasks.googleapis.com/tasks/v1";

/** The only Google scope this server ever asks for. */
export const TASKS_SCOPE = "https://www.googleapis.com/auth/tasks";

interface GoogleTokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  token_type: string;
}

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

export function googleAuthorizeUrl(
  env: Env,
  redirectUri: string,
  state: string,
  codeChallenge: string,
): string {
  const url = new URL(AUTH_URL);
  url.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", TASKS_SCOPE);
  // offline + consent makes Google return a refresh token every time.
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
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

async function postToken(params: Record<string, string>): Promise<GoogleTokenResponse> {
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

function toProps(token: GoogleTokenResponse, previousRefreshToken?: string): Props {
  return {
    accessToken: token.access_token,
    // Google usually omits refresh_token on refresh; keep the one we have.
    refreshToken: token.refresh_token ?? previousRefreshToken,
    expiresAt: Date.now() + token.expires_in * 1000,
  };
}

export async function exchangeCode(
  env: Env,
  code: string,
  redirectUri: string,
  codeVerifier: string,
): Promise<Props> {
  const token = await postToken({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    code_verifier: codeVerifier,
  });
  const granted = (token.scope ?? "").split(" ");
  if (!granted.includes(TASKS_SCOPE)) {
    throw new GoogleApiError(
      403,
      "Google did not grant access to Google Tasks. Connect again and leave the Tasks permission ticked.",
    );
  }
  return toProps(token);
}

export async function refreshGoogleToken(env: Env, refreshToken: string): Promise<Props> {
  const token = await postToken({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
  });
  return toProps(token, refreshToken);
}

/**
 * Seconds our own MCP access token should live: a little less than the Google
 * token it wraps, so the client refreshes ours (and we refresh Google's) in time.
 */
export function accessTokenTtlSeconds(expiresAt: number): number {
  return Math.max(60, Math.floor((expiresAt - Date.now()) / 1000) - 120);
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
