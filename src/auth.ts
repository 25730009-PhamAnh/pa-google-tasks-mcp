#!/usr/bin/env node
/**
 * One-time helper: signs you in to Google in the browser and prints a refresh
 * token for GOOGLE_REFRESH_TOKEN. Uses a loopback redirect and PKCE, so use an
 * OAuth client of type "Desktop app".
 *
 * Env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { requireEnv } from "./config.js";
import { AUTH_URL, TASKS_SCOPE, postToken } from "./google.js";

const clientId = requireEnv("GOOGLE_CLIENT_ID");
const clientSecret = requireEnv("GOOGLE_CLIENT_SECRET");

const verifier = randomBytes(48).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const state = randomBytes(24).toString("base64url");

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== "/callback") {
    res.statusCode = 404;
    res.end();
    return;
  }
  const finish = (status: number, text: string) => {
    res.statusCode = status;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end(text);
    server.close();
  };
  if (url.searchParams.get("state") !== state) return finish(400, "State mismatch. Run the command again.");
  const error = url.searchParams.get("error");
  if (error) return finish(400, `Google returned: ${error}`);
  const code = url.searchParams.get("code");
  if (!code) return finish(400, "No code in the callback.");

  try {
    const { port } = server.address() as AddressInfo;
    const token = await postToken({
      grant_type: "authorization_code",
      code,
      redirect_uri: `http://127.0.0.1:${port}/callback`,
      client_id: clientId,
      client_secret: clientSecret,
      code_verifier: verifier,
    });
    if (!(token.scope ?? "").split(" ").includes(TASKS_SCOPE)) {
      finish(400, "Google did not grant Tasks access. Run again and allow it.");
      return;
    }
    if (!token.refresh_token) {
      finish(400, "Google returned no refresh token. Remove the app's access at myaccount.google.com/permissions and run again.");
      return;
    }
    finish(200, "Done. You can close this tab and go back to the terminal.");
    console.log(`\nGOOGLE_REFRESH_TOKEN=${token.refresh_token}\n`);
    console.error("Keep this value secret: it gives access to your Google Tasks.");
  } catch (err) {
    finish(500, `Token exchange failed: ${(err as Error).message}`);
  }
});

server.listen(0, "127.0.0.1", () => {
  const { port } = server.address() as AddressInfo;
  const url = new URL(AUTH_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", `http://127.0.0.1:${port}/callback`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", TASKS_SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  console.error(`Open this URL in your browser and allow Google Tasks access:\n\n${url}\n`);
});
