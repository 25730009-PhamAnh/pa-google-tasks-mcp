# pa-google-tasks-mcp

An [MCP](https://modelcontextprotocol.io) server that gives any MCP-capable agent or
client (Claude, ChatGPT, Cursor, VS Code, your own agents, and so on) read and write
access to your Google Tasks.

It is a plain TypeScript package with no runtime dependencies (Node 20+ for the Node entry points) and nothing tied to a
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

The server only ever asks Google for `https://www.googleapis.com/auth/tasks`, and it
needs a Google Cloud project with the **Google Tasks API** enabled and an OAuth client.
There are three ways to authorize, picked by what you configure:

1. **Sign in with Google** (HTTP, multi-user). The server is its own OAuth 2.1
   authorization server for MCP clients, as the MCP authorization spec describes, so
   users only see a consent page and Google's sign-in. Nothing to fill in on the client.
   - Clients register themselves: Client ID Metadata Documents (an https `client_id`)
     or Dynamic Client Registration at `/register`.
   - `/authorize` checks the client and its redirect URI (exact match; any port for
     `localhost` loopback), requires PKCE S256, shows a consent page, then hands the
     user to Google with its own PKCE and state, both bound to the browser by cookies.
   - Each sign-in becomes a grant that holds that user's Google tokens, encrypted
     (AES-GCM) with `OAUTH_SECRET`, so every connection reaches only its own user's
     tasks. Codes and tokens are stored only as SHA-256 hashes; codes are single-use,
     refresh tokens rotate, and a dead Google sign-in makes the client sign in again.
   - Needs a Google OAuth client of type *Web application* with the redirect URI
     `<public URL>/oauth/google/callback`, plus `OAUTH_SECRET` and a store.
2. **Server-held account** (stdio, or HTTP for one user). Set `GOOGLE_CLIENT_ID`,
   `GOOGLE_CLIENT_SECRET` and `GOOGLE_REFRESH_TOKEN`; the server refreshes access
   tokens itself. Over HTTP, clients must also send `Authorization: Bearer
   <MCP_AUTH_TOKEN>`. To get a refresh token, create an OAuth client of type
   *Desktop app* and run `npm run auth`.
3. **Pass-through** (HTTP). Each client signs in to Google itself and sends its Google
   access token as the Bearer token. The server only points clients at Google
   (RFC 9728) and stores nothing.

While the Google app is unverified: in *Testing* only listed test users (up to 100) can
sign in and their sign-ins end after 7 days; in *Production* users see an "unverified
app" warning and the project is capped at 100 new users until Google verifies it.

### Storage

Sign-in mode keeps clients, grants and tokens in a `Store`:

```ts
interface Store {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
  take?(key: string): Promise<string | null>; // atomic get + delete, recommended
}
```

`MemoryStore` (one process, lost on restart) and `FileStore` (a JSON file, one Node
process) are included; implement the interface for Redis, a database or any other
key-value store.

## Configuration

See `.env.example`.

| Variable | Used by | Meaning |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | all except pass-through | Google OAuth client |
| `OAUTH_SECRET` | HTTP | 32+ random characters; turns on sign-in mode |
| `STORE_FILE` / `STORE=memory` | HTTP sign-in | Where sign-ins are kept (default `./data/store.json`) |
| `GOOGLE_REFRESH_TOKEN` | stdio, HTTP | Server-held account (takes priority over sign-in mode) |
| `GOOGLE_ACCESS_TOKEN` | stdio | Short-lived token, for quick tests only |
| `MCP_AUTH_TOKEN` | HTTP | Bearer token clients send when the account is server-held |
| `PORT`, `HOST`, `MCP_PATH` | HTTP | Listen address and endpoint path (defaults `3000`, `0.0.0.0`, `/mcp`) |
| `PUBLIC_URL` | HTTP | Public base URL; set it behind a proxy so OAuth URLs are right |

Sign-in mode uses `__Host-` cookies, so serve it over HTTPS (plain HTTP works only on
`localhost`).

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
import { createFetchHandler, MemoryStore } from "pa-google-tasks-mcp";

const handle = createFetchHandler({
  signIn: {
    google: { clientId, clientSecret },
    secret: oauthSecret,
    store: new MemoryStore(), // or your own Store
  },
});
await handle.ready();
// handle(request) returns a Response; it serves /mcp, /authorize, /token,
// /register, /oauth/google/callback and the /.well-known metadata.
```

## Code

| File | Role |
| --- | --- |
| `src/mcp.ts` | MCP / JSON-RPC core (`initialize`, `tools/list`, `tools/call`, `ping`) |
| `src/tools.ts` | Tool definitions, input checks and Google Tasks calls |
| `src/google.ts` | Google OAuth token handling and Tasks REST client |
| `src/handler.ts` | Streamable HTTP as a Fetch handler, with the three auth modes |
| `src/oauth.ts` | OAuth 2.1 authorization server for sign-in mode |
| `src/store.ts`, `src/file-store.ts` | `Store` interface, memory and file stores |
| `src/crypto.ts`, `src/pages.ts` | Hashing and encryption helpers; consent and error pages |
| `src/stdio.ts` | stdio transport |
| `src/http.ts` | Node HTTP server around the Fetch handler |
| `src/auth.ts` | One-time Google sign-in that prints a refresh token |
