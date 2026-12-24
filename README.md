# pa-google-tasks-mcp

A remote [MCP](https://modelcontextprotocol.io) server that lets Claude, or any MCP
client, read and change your Google Tasks. It runs on Cloudflare Workers.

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

## How it works

- **Transport:** Streamable HTTP at `/mcp`. Stateless: each request gets a plain JSON
  reply, with no sessions, SSE streams or Durable Objects.
- **Claude ↔ server:** OAuth 2.1 with dynamic client registration, handled by
  [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider).
- **Server ↔ Google:** Google OAuth with PKCE, asking only for
  `https://www.googleapis.com/auth/tasks`. Google's tokens are kept encrypted inside the
  OAuth grant in KV and refreshed automatically: the server's own access token expires
  just before Google's, and refreshing it refreshes Google's.
- **Consent page:** a cookie-bound approval page sits in front of the Google redirect,
  so another registered client can't reuse an earlier Google approval without you
  clicking Approve.

## Code

| File | Role |
| --- | --- |
| `src/index.ts` | Wires the OAuth provider, the `/mcp` route and token refresh |
| `src/mcp.ts` | JSON-RPC / MCP handler (`initialize`, `tools/list`, `tools/call`, `ping`) |
| `src/tools.ts` | Tool definitions, input checks and Google Tasks calls |
| `src/google.ts` | Google OAuth and Tasks REST client |
| `src/google-handler.ts` | `/authorize` consent page and `/callback` from Google |
| `src/html.ts` | Consent and error pages |

Configuration: a KV binding `OAUTH_KV` and two secrets, `GOOGLE_CLIENT_ID` and
`GOOGLE_CLIENT_SECRET`. `.dev.vars.example` lists the secrets for local dev.

```
npm install
npm run dev         # http://localhost:8788/mcp
npm run typecheck
```
