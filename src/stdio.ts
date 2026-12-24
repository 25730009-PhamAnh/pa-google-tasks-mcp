#!/usr/bin/env node
/**
 * stdio transport: newline-delimited JSON-RPC on stdin/stdout, for MCP clients
 * that launch the server as a local process.
 *
 * Env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN
 *      (or GOOGLE_ACCESS_TOKEN alone, for a quick test).
 */
import { createInterface } from "node:readline";
import { RefreshingToken, StaticToken, type TokenProvider } from "./google.js";
import { optionalEnv, requireEnv } from "./config.js";
import { PARSE_ERROR, processPayload, rpcError } from "./mcp.js";

function tokenProvider(): TokenProvider {
  const accessToken = optionalEnv("GOOGLE_ACCESS_TOKEN");
  if (accessToken && !optionalEnv("GOOGLE_REFRESH_TOKEN")) return new StaticToken(accessToken);
  return new RefreshingToken(
    requireEnv("GOOGLE_CLIENT_ID"),
    requireEnv("GOOGLE_CLIENT_SECRET"),
    requireEnv("GOOGLE_REFRESH_TOKEN"),
  );
}

const tokens = tokenProvider();
// stdout carries protocol messages only; send all logging to stderr.
console.log = console.error;

function send(message: unknown): void {
  process.stdout.write(JSON.stringify(message) + "\n");
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let queue = Promise.resolve();

lines.on("line", (line) => {
  if (!line.trim()) return;
  // Handle messages in order, one at a time.
  queue = queue.then(async () => {
    let payload: unknown;
    try {
      payload = JSON.parse(line);
    } catch {
      send(rpcError(null, PARSE_ERROR, "Parse error."));
      return;
    }
    const result = await processPayload(payload, tokens);
    if (result !== undefined) send(result);
  });
});

lines.on("close", () => {
  void queue.then(() => process.exit(0));
});
