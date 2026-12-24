/**
 * The non-MCP routes: the consent page, the hop to Google, and Google's callback.
 *
 * Flow:
 *   1. GET  /authorize  The MCP client sends the browser here. We show who is asking,
 *                       with a CSRF token bound to a SameSite=Strict cookie.
 *   2. POST /authorize  The user approves. We store the request under a random
 *                       state (bound to a SameSite=Lax cookie) and go to Google
 *                       with PKCE.
 *   3. GET  /callback   Google returns. We check state against the cookie, swap
 *                       the code for Google tokens, and let the OAuth provider
 *                       finish, which redirects back to the client with our own code.
 *
 * The consent step matters: anyone can register an OAuth client here, so without
 * it a malicious client could ride on an earlier Google approval silently.
 */
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { exchangeCode, googleAuthorizeUrl } from "./google";
import { consentPage, messagePage } from "./html";
import type { Env } from "./types";

const STATE_TTL_SECONDS = 600;
const CSRF_COOKIE = "__Host-gtmcp_csrf";
const STATE_COOKIE = "__Host-gtmcp_state";

/** The single user this server acts for (Google access is limited to test users). */
const USER_ID = "google-tasks-owner";

interface ConsentRecord {
  oauthReqInfo: AuthRequest;
  csrf: string;
}

interface StateRecord {
  oauthReqInfo: AuthRequest;
  codeVerifier: string;
}

function randomToken(bytes = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

function base64Url(data: Uint8Array): string {
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function getCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}

function setCookie(name: string, value: string, sameSite: "Strict" | "Lax", maxAge: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}`;
}

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://accounts.google.com; frame-ancestors 'none'; base-uri 'none'",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

function html(body: string, status = 200, extraHeaders?: [string, string][]): Response {
  const headers = new Headers({ "content-type": "text/html; charset=utf-8", ...SECURITY_HEADERS });
  for (const [key, value] of extraHeaders ?? []) headers.append(key, value);
  return new Response(body, { status, headers });
}

function errorPage(message: string, status = 400): Response {
  return html(messagePage("Could not connect Google Tasks", message), status);
}

/** GET /authorize: validate the MCP client's request and show the consent page. */
async function showConsent(request: Request, env: Env): Promise<Response> {
  let oauthReqInfo: AuthRequest;
  try {
    oauthReqInfo = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  } catch (err) {
    return errorPage(`The sign-in request is not valid: ${(err as Error).message}`);
  }
  if (!oauthReqInfo.clientId) return errorPage("The sign-in request has no client.");
  const client = await env.OAUTH_PROVIDER.lookupClient(oauthReqInfo.clientId);
  if (!client) return errorPage("This app is not registered with the server.");

  const consentId = randomToken();
  const csrf = randomToken();
  const record: ConsentRecord = { oauthReqInfo, csrf };
  await env.OAUTH_KV.put(`consent:${consentId}`, JSON.stringify(record), {
    expirationTtl: STATE_TTL_SECONDS,
  });

  return html(
    consentPage({
      clientName: client.clientName || "An unnamed app",
      redirectUri: oauthReqInfo.redirectUri,
      consentId,
      csrf,
    }),
    200,
    [["set-cookie", setCookie(CSRF_COOKIE, csrf, "Strict", STATE_TTL_SECONDS)]],
  );
}

/** POST /authorize: the user approved; go to Google. */
async function approve(request: Request, env: Env): Promise<Response> {
  const form = await request.formData();
  const consentId = form.get("consent_id");
  const csrf = form.get("csrf");
  const cookieCsrf = getCookie(request, CSRF_COOKIE);
  if (typeof consentId !== "string" || typeof csrf !== "string" || !cookieCsrf) {
    return errorPage("The approval form is incomplete. Start the connection again from your app.");
  }
  const raw = await env.OAUTH_KV.get(`consent:${consentId}`);
  if (!raw) return errorPage("This approval has expired. Start the connection again from your app.");
  const consent = JSON.parse(raw) as ConsentRecord;
  if (!timingSafeEqual(csrf, consent.csrf) || !timingSafeEqual(cookieCsrf, consent.csrf)) {
    return errorPage("The approval could not be verified. Start the connection again from your app.", 403);
  }
  await env.OAUTH_KV.delete(`consent:${consentId}`);

  const state = randomToken();
  const codeVerifier = randomToken(48);
  const record: StateRecord = { oauthReqInfo: consent.oauthReqInfo, codeVerifier };
  await env.OAUTH_KV.put(`state:${state}`, JSON.stringify(record), {
    expirationTtl: STATE_TTL_SECONDS,
  });

  const redirectUri = new URL("/callback", request.url).toString();
  const location = googleAuthorizeUrl(env, redirectUri, state, await pkceChallenge(codeVerifier));
  const headers = new Headers({ location, "cache-control": "no-store" });
  headers.append("set-cookie", setCookie(STATE_COOKIE, state, "Lax", STATE_TTL_SECONDS));
  headers.append("set-cookie", setCookie(CSRF_COOKIE, "", "Strict", 0));
  return new Response(null, { status: 302, headers });
}

/** GET /callback: Google sends the browser back here. */
async function callback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const googleError = url.searchParams.get("error");
  if (googleError) {
    return errorPage(
      googleError === "access_denied"
        ? "Google access was not allowed, so nothing was connected."
        : `Google returned an error: ${googleError}`,
    );
  }
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const cookieState = getCookie(request, STATE_COOKIE);
  if (!state || !code || !cookieState || !timingSafeEqual(state, cookieState)) {
    return errorPage("The sign-in could not be verified. Start the connection again from your app.", 403);
  }
  const raw = await env.OAUTH_KV.get(`state:${state}`);
  if (!raw) return errorPage("This sign-in has expired. Start the connection again from your app.");
  await env.OAUTH_KV.delete(`state:${state}`);
  const { oauthReqInfo, codeVerifier } = JSON.parse(raw) as StateRecord;

  let props;
  try {
    props = await exchangeCode(env, code, new URL("/callback", request.url).toString(), codeVerifier);
  } catch (err) {
    console.error("Google code exchange failed", (err as Error).message);
    return errorPage((err as Error).message, 502);
  }

  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: oauthReqInfo,
    userId: USER_ID,
    metadata: { label: "Google Tasks" },
    scope: oauthReqInfo.scope,
    props,
  });

  const headers = new Headers({ location: redirectTo, "cache-control": "no-store" });
  headers.append("set-cookie", setCookie(STATE_COOKIE, "", "Lax", 0));
  return new Response(null, { status: 302, headers });
}

export const GoogleHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/authorize") {
      if (request.method === "GET") return showConsent(request, env);
      if (request.method === "POST") return approve(request, env);
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, POST" } });
    }
    if (pathname === "/callback" && request.method === "GET") return callback(request, env);
    if (pathname === "/" && request.method === "GET") {
      return new Response(
        "Google Tasks MCP server. Point any MCP client at this server's /mcp address.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }
    return new Response("Not found", { status: 404 });
  },
};
