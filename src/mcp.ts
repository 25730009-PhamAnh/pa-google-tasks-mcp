/**
 * A small, stateless MCP server over the Streamable HTTP transport.
 *
 * Every POST carries one JSON-RPC message (or a batch) and gets a plain JSON
 * reply. The server never opens an SSE stream, keeps no session and sends no
 * server-to-client requests, which the spec allows and which keeps the Worker
 * simple: no Durable Objects are needed.
 */
import { GoogleApiError, refreshGoogleToken } from "./google";
import { ToolInputError, toolsByName, tools } from "./tools";
import type { Env, Props } from "./types";

const SERVER_INFO = { name: "google-tasks-mcp", title: "Google Tasks", version: "0.1.0" };

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]!;

const INSTRUCTIONS =
  "Tools for the user's Google Tasks. Task list IDs come from list_task_lists; " +
  '"@default" is the user\'s default list. Due dates are whole days (YYYY-MM-DD).';

type JsonRpcId = string | number | null;

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: JsonRpcId;
  method?: unknown;
  params?: unknown;
}

type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string } };

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function rpcError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Holds the Google token for one HTTP request, refreshing it once if needed. */
class GoogleSession {
  private props: Props;
  constructor(
    private readonly env: Env,
    props: Props,
  ) {
    this.props = props;
  }

  async accessToken(): Promise<string> {
    // Normally the OAuth provider's refresh keeps this fresh. This is a fallback
    // for a token that expired mid-session; the new token is not stored.
    if (Date.now() > this.props.expiresAt - 30_000 && this.props.refreshToken) {
      this.props = await refreshGoogleToken(this.env, this.props.refreshToken);
    }
    return this.props.accessToken;
  }
}

async function callTool(params: unknown, session: GoogleSession): Promise<unknown> {
  if (!isObject(params) || typeof params.name !== "string") {
    throw Object.assign(new Error("tools/call needs a tool name."), { rpcCode: INVALID_PARAMS });
  }
  const tool = toolsByName.get(params.name);
  if (!tool) {
    throw Object.assign(new Error(`Unknown tool: ${params.name}`), { rpcCode: INVALID_PARAMS });
  }
  const args = params.arguments === undefined ? {} : params.arguments;
  if (!isObject(args)) {
    throw Object.assign(new Error("Tool arguments must be an object."), { rpcCode: INVALID_PARAMS });
  }
  try {
    const result = await tool.run(args, await session.accessToken());
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], isError: false };
  } catch (err) {
    // Errors the model can act on are tool results, not protocol errors.
    let message: string;
    if (err instanceof ToolInputError) {
      message = err.message;
    } else if (err instanceof GoogleApiError) {
      message =
        err.status === 401
          ? "Google rejected the sign-in. Reconnect the Google Tasks connector."
          : err.message;
    } else {
      console.error("tool failed", tool.name, err);
      message = "The tool failed unexpectedly. Try again.";
    }
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

async function handleRequest(
  message: JsonRpcMessage,
  session: GoogleSession,
): Promise<JsonRpcResponse> {
  const id = message.id ?? null;
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return rpcError(id, INVALID_REQUEST, "Invalid JSON-RPC request.");
  }
  try {
    switch (message.method) {
      case "initialize": {
        const requested = isObject(message.params) ? message.params.protocolVersion : undefined;
        const protocolVersion =
          typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : LATEST_PROTOCOL_VERSION;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
            instructions: INSTRUCTIONS,
          },
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: tools.map(({ name, title, description, inputSchema, annotations }) => ({
              name,
              title,
              description,
              inputSchema,
              annotations: { title, ...annotations },
            })),
          },
        };
      case "tools/call":
        return { jsonrpc: "2.0", id, result: await callTool(message.params, session) };
      case "resources/list":
        return { jsonrpc: "2.0", id, result: { resources: [] } };
      case "prompts/list":
        return { jsonrpc: "2.0", id, result: { prompts: [] } };
      default:
        return rpcError(id, METHOD_NOT_FOUND, `Method not found: ${message.method}`);
    }
  } catch (err) {
    const code = (err as { rpcCode?: number }).rpcCode;
    if (code !== undefined) return rpcError(id, code, (err as Error).message);
    if (err instanceof GoogleApiError) {
      return rpcError(id, INTERNAL_ERROR, "Could not refresh the Google sign-in. Reconnect the connector.");
    }
    console.error("request failed", message.method, err);
    return rpcError(id, INTERNAL_ERROR, "Internal error.");
  }
}

/** True for JSON-RPC requests (they have an id); notifications and responses don't. */
function expectsResponse(message: unknown): message is JsonRpcMessage {
  return isObject(message) && "id" in message && "method" in message;
}

export async function handleMcp(request: Request, env: Env, props: Props): Promise<Response> {
  if (request.method !== "POST") {
    // No server-initiated SSE stream and no sessions to delete.
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(rpcError(null, PARSE_ERROR, "Parse error."), 400);
  }

  const session = new GoogleSession(env, props);
  const messages = Array.isArray(body) ? body : [body];
  if (messages.length === 0) {
    return json(rpcError(null, INVALID_REQUEST, "Empty batch."), 400);
  }

  const responses: JsonRpcResponse[] = [];
  for (const message of messages) {
    if (expectsResponse(message)) responses.push(await handleRequest(message, session));
    else if (!isObject(message)) responses.push(rpcError(null, INVALID_REQUEST, "Invalid JSON-RPC message."));
    // Notifications (e.g. notifications/initialized) and responses need no reply.
  }

  if (responses.length === 0) return new Response(null, { status: 202 });
  return json(Array.isArray(body) ? responses : responses[0]);
}
