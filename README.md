# pa-google-tasks-mcp

An [MCP](https://modelcontextprotocol.io) server that gives any MCP-capable agent or
client (Claude, ChatGPT, Cursor, VS Code, your own agents, and so on) read and write
access to your Google Tasks.

It is a plain TypeScript package with no runtime dependencies and nothing tied to a
hosting provider: run it locally over stdio, as a Node HTTP server, or mount its
standard Fetch handler in whatever runtime you deploy to.

## Tools

| Tool | What it does |
| --- | --- |
| `list_task_lists` | Lists your task lists and their IDs |
| `list_tasks` | Lists tasks in a list (`showCompleted`, `dueMin`, `dueMax`, `limit`) |
| `get_task` | Gets one task |
| `create_task` | Creates a task (`title`, `notes`, `due`, `parent`, `previous`) |
| `update_task` | Changes title, notes or due date (`due: null` removes it) |
| `complete_task` / `uncomplete_task` | Marks a task done / not done |
| `delete_task` | Deletes a task (and its subtasks) |
| `move_task` | Reorders, nests, un-nests or moves a task to another list |
| `create_task_list` | Creates a new list |

Every tool takes an optional `taskListId`; it defaults to `@default`, your default list.
Google Tasks keeps only the date of a due date, so `due` is `YYYY-MM-DD`.

## Transports

- **stdio** (`dist/stdio.js`, bin `pa-google-tasks-mcp`): for clients that launch the
  server as a local process.
- **Streamable HTTP** (`dist/http.js`, bin `pa-google-tasks-mcp-http`): `POST /mcp`
  with plain JSON replies. Stateless: no sessions or SSE streams.
- **Fetch handler** (`createFetchHandler` from `dist/handler.js`): the same HTTP
  endpoint as `(request: Request) => Promise<Response>`, for any runtime with the
  Fetch API.

## Google access

The server only ever uses the scope `https://www.googleapis.com/auth/tasks`. You need a
Google Cloud project with the **Google Tasks API** enabled and an OAuth client.

There are two ways to authorize:

1. **Server-held account** (stdio, or HTTP for one user). Set `GOOGLE_CLIENT_ID`,
   `GOOGLE_CLIENT_SECRET` and `GOOGLE_REFRESH_TOKEN`; the server refreshes access
   tokens itself. Over HTTP, clients must also send `Authorization: Bearer
   <MCP_AUTH_TOKEN>`. To get a refresh token, create an OAuth client of type
   *Desktop app* and run `npm run auth`: it opens Google sign-in on a loopback
   address and prints `GOOGLE_REFRESH_TOKEN=...`.
2. **Pass-through** (HTTP, leave `GOOGLE_REFRESH_TOKEN` unset). Each client signs in to
   Google itself and sends its Google access token as the Bearer token. The server
   publishes RFC 9728 metadata at `/.well-known/oauth-protected-resource` naming
   Google as the authorization server, answers `401` with a `WWW-Authenticate`
   challenge, and stores nothing.

## Configuration

See `.env.example`.

| Variable | Used by | Meaning |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | all | Google OAuth client |
| `GOOGLE_REFRESH_TOKEN` | stdio, HTTP | Server-held account; unset over HTTP means pass-through |
| `GOOGLE_ACCESS_TOKEN` | stdio | Short-lived token, for quick tests only |
| `MCP_AUTH_TOKEN` | HTTP | Bearer token clients send when the account is server-held |
| `PORT`, `HOST`, `MCP_PATH` | HTTP | Listen address and endpoint path (defaults `3000`, `0.0.0.0`, `/mcp`) |
| `PUBLIC_URL` | HTTP | Public base URL when behind a proxy |

## Usage

```
npm install
npm run build
npm run auth        # once, to get GOOGLE_REFRESH_TOKEN
npm run start:stdio # stdio
npm start           # HTTP on :3000/mcp
```

A client that launches local servers typically takes something like:

```json
{
  "mcpServers": {
    "google-tasks": {
      "command": "node",
      "args": ["/path/to/pa-google-tasks-mcp/dist/stdio.js"],
      "env": {
        "GOOGLE_CLIENT_ID": "...",
        "GOOGLE_CLIENT_SECRET": "...",
        "GOOGLE_REFRESH_TOKEN": "..."
      }
    }
  }
}
```

Using the Fetch handler directly:

```ts
import { createFetchHandler } from "pa-google-tasks-mcp";

const handle = createFetchHandler({
  google: { clientId, clientSecret, refreshToken, authToken }, // omit for pass-through
});
// handle(request) returns a Response
```

## Code

| File | Role |
| --- | --- |
| `src/mcp.ts` | MCP / JSON-RPC core (`initialize`, `tools/list`, `tools/call`, `ping`) |
| `src/tools.ts` | Tool definitions, input checks and Google Tasks calls |
| `src/google.ts` | Google OAuth token handling and Tasks REST client |
| `src/handler.ts` | Streamable HTTP as a Fetch handler, with both auth modes |
| `src/stdio.ts` | stdio transport |
| `src/http.ts` | Node HTTP server around the Fetch handler |
| `src/auth.ts` | One-time Google sign-in that prints a refresh token |
