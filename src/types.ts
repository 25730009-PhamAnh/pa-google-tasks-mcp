import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  /** KV namespace used by the OAuth provider and for short-lived sign-in state. */
  OAUTH_KV: KVNamespace;
  /** Google OAuth client (Web application) credentials. Set as Worker secrets. */
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /** Injected by @cloudflare/workers-oauth-provider for the default handler. */
  OAUTH_PROVIDER: OAuthHelpers;
}

/**
 * Stored encrypted inside each grant by the OAuth provider and handed to the
 * MCP handler as `ctx.props` on every authenticated request.
 */
export interface Props {
  /** Google access token (about one hour lifetime). */
  accessToken: string;
  /** Google refresh token, used to get a new access token when it expires. */
  refreshToken?: string;
  /** When the Google access token expires, in ms since the epoch. */
  expiresAt: number;
}
