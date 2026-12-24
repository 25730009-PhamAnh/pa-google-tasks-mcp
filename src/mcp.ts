/**
 * The MCP protocol core: turns JSON-RPC messages into JSON-RPC responses.
 * It knows nothing about transports, so stdio and HTTP both use it.
 *
 * The server is stateless: no sessions, no server-to-client requests, no
 * notifications of its own.
 */
import { GoogleApiError, type TokenProvider } from "./google.js";
import { ToolInputError, toolsByName, tools } from "./tools.js";

export const SERVER_INFO = { name: "pa-google-tasks-mcp", title: "Google Tasks", version: "0.3.0" };

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]!;

const INSTRUCTIONS =
  "Tools for the user's Google Tasks. Task list IDs come from list_task_lists; " +
  '"@default" is the user\'s default list. Due dates are whole days (YYYY-MM-DD).';

export type JsonRpcId = string | number | null;

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string } };

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: JsonRpcId;
  method?: unknown;
  params?: unknown;
}

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

export function rpcError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

async function callTool(params: unknown, tokens: TokenProvider): Promise<unknown> {
  if (!isObject(params) || typeof params.name !== "string") {
    throw new RpcError(INVALID_PARAMS, "tools/call needs a tool name.");
  }
  const tool = toolsByName.get(params.name);
  if (!tool) throw new RpcError(INVALID_PARAMS, `Unknown tool: ${params.name}`);
  const args = params.arguments === undefined ? {} : params.arguments;
  if (!isObject(args)) throw new RpcError(INVALID_PARAMS, "Tool arguments must be an object.");

  try {
    const result = await tool.run(args, await tokens.accessToken());
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], isError: false };
  } catch (err) {
    // Errors the model can act on are tool results, not protocol errors.
    let message: string;
    if (err instanceof ToolInputError) {
      message = err.message;
    } else if (err instanceof GoogleApiError) {
      message =
        err.status === 401
          ? "Google rejected the access token. Sign in to Google again."
          : err.message;
    } else {
      console.error("tool failed", tool.name, err);
      message = "The tool failed unexpectedly. Try again.";
    }
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

async function handleRequest(message: JsonRpcRequest, tokens: TokenProvider): Promise<JsonRpcResponse> {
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
        return { jsonrpc: "2.0", id, result: await callTool(message.params, tokens) };
      case "resources/list":
        return { jsonrpc: "2.0", id, result: { resources: [] } };
      case "prompts/list":
        return { jsonrpc: "2.0", id, result: { prompts: [] } };
      default:
        return rpcError(id, METHOD_NOT_FOUND, `Method not found: ${message.method}`);
    }
  } catch (err) {
    if (err instanceof RpcError) return rpcError(id, err.code, err.message);
    if (err instanceof GoogleApiError) {
      return rpcError(id, INTERNAL_ERROR, `Could not get a Google access token: ${err.message}`);
    }
    console.error("request failed", message.method, err);
    return rpcError(id, INTERNAL_ERROR, "Internal error.");
  }
}

/**
 * Handles one parsed JSON-RPC payload (a message or a batch). Returns what to
 * send back, or undefined when nothing should be sent (only notifications or
 * responses came in).
 */
export async function processPayload(
  payload: unknown,
  tokens: TokenProvider,
): Promise<JsonRpcResponse | JsonRpcResponse[] | undefined> {
  const batch = Array.isArray(payload);
  const messages: unknown[] = batch ? payload : [payload];
  if (messages.length === 0) return rpcError(null, INVALID_REQUEST, "Empty batch.");

  const responses: JsonRpcResponse[] = [];
  for (const message of messages) {
    if (!isObject(message)) {
      responses.push(rpcError(null, INVALID_REQUEST, "Invalid JSON-RPC message."));
    } else if ("id" in message && "method" in message) {
      responses.push(await handleRequest(message as JsonRpcRequest, tokens));
    }
    // Notifications (e.g. notifications/initialized) and responses need no reply.
  }
  if (responses.length === 0) return undefined;
  return batch ? responses : responses[0];
}
