#!/usr/bin/env node
/**
 * Standalone Streamable HTTP server for Node, wrapping the Fetch handler.
 *
 * Env:
 *   PORT (default 3000), HOST (default 0.0.0.0), MCP_PATH (default /mcp)
 *   PUBLIC_URL     Public base URL when behind a proxy, e.g. https://tasks.example.com
 *
 *   Mode is picked from what is set:
 *   - Sign in with Google: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, OAUTH_SECRET
 *       (+ STORE_FILE, default ./data/store.json; STORE=memory to keep nothing on disk)
 *   - Server-held account: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN, MCP_AUTH_TOKEN
 *   - Pass-through: none of the above
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { optionalEnv, requireEnv } from "./config.js";
import { FileStore } from "./file-store.js";
import { createFetchHandler } from "./handler.js";
import { MemoryStore } from "./store.js";

const MAX_BODY_BYTES = 1_000_000;

const refreshToken = optionalEnv("GOOGLE_REFRESH_TOKEN");
const oauthSecret = optionalEnv("OAUTH_SECRET");
const mode = refreshToken ? "server-held Google account" : oauthSecret ? "sign in with Google" : "pass-through Google tokens";

const handler = createFetchHandler({
  path: optionalEnv("MCP_PATH"),
  google: refreshToken
    ? {
        clientId: requireEnv("GOOGLE_CLIENT_ID"),
        clientSecret: requireEnv("GOOGLE_CLIENT_SECRET"),
        refreshToken,
        authToken: requireEnv("MCP_AUTH_TOKEN"),
      }
    : undefined,
  signIn:
    !refreshToken && oauthSecret
      ? {
          google: { clientId: requireEnv("GOOGLE_CLIENT_ID"), clientSecret: requireEnv("GOOGLE_CLIENT_SECRET") },
          secret: oauthSecret,
          store:
            optionalEnv("STORE") === "memory"
              ? new MemoryStore()
              : new FileStore(optionalEnv("STORE_FILE") ?? "./data/store.json"),
        }
      : undefined,
});

const publicUrl = optionalEnv("PUBLIC_URL");

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new Error("Request body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function toRequest(req: IncomingMessage, body: Buffer | undefined): Request {
  const base = publicUrl ?? `http://${req.headers.host ?? "localhost"}`;
  const url = new URL(req.url ?? "/", base);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
    else if (value !== undefined) headers.set(key, value);
  }
  return new Request(url, { method: req.method, headers, body: body?.length ? body : undefined });
}

async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.setHeader(key, value));
  res.end(Buffer.from(await response.arrayBuffer()));
}

const server = createServer(async (req, res) => {
  try {
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const body = hasBody ? await readBody(req) : undefined;
    await writeResponse(res, await handler(toRequest(req, body)));
  } catch (err) {
    console.error("request failed", err);
    if (!res.headersSent) res.statusCode = (err as Error).message.includes("too large") ? 413 : 500;
    res.end();
  }
});

const port = Number(optionalEnv("PORT") ?? 3000);
const host = optionalEnv("HOST") ?? "0.0.0.0";
handler
  .ready()
  .then(() => {
    server.listen(port, host, () => {
      console.error(`Google Tasks MCP server on http://${host}:${port}${optionalEnv("MCP_PATH") ?? "/mcp"} (${mode})`);
    });
  })
  .catch((err: Error) => {
    console.error(err.message);
    process.exit(1);
  });
