# pa-google-tasks-mcp: Google Tasks MCP server (Cloudflare Workers)

A remote MCP server that lets Claude read and change your Google Tasks. It runs on
Cloudflare Workers at a free `*.workers.dev` address, so no domain is needed.

- **Claude ↔ this server:** OAuth 2.1 with dynamic client registration, handled by
  [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider).
- **This server ↔ Google:** Google OAuth with PKCE, asking only for
  `https://www.googleapis.com/auth/tasks`. Google's tokens are kept encrypted inside
  the OAuth grant in KV and are refreshed automatically.
- **MCP transport:** Streamable HTTP at `/mcp`, stateless (plain JSON replies, no
  Durable Objects).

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

## Setup

You need a Google account, a Cloudflare account and this repo on GitHub.
In the steps below, `<sub>` is your Cloudflare account's workers.dev subdomain, so the
server's address is `https://google-tasks-mcp.<sub>.workers.dev`. You can see `<sub>`
in the Cloudflare dashboard under **Workers & Pages** (right-hand side, "Subdomain").
If you change `name` in `wrangler.jsonc`, the first part of the address changes too.

### 1. Create the KV namespace

Either in the dashboard: **Storage & Databases → KV → Create** (name it `OAUTH_KV`),
or from a terminal:

```
npx wrangler kv namespace create OAUTH_KV
```

Copy the namespace **ID** into `wrangler.jsonc` in place of
`REPLACE_WITH_YOUR_KV_NAMESPACE_ID`, and commit it. The ID is not a secret.

### 2. Google Cloud: project, Tasks API and OAuth client

1. Go to <https://console.cloud.google.com/> and create a project (for example
   `google-tasks-mcp`).
2. **APIs & Services → Library**, search **Google Tasks API**, click **Enable**.
3. **Google Auth Platform** (older consoles: **OAuth consent screen**):
   - **Branding:** app name (anything, e.g. "Google Tasks MCP"), your email as
     support and developer contact.
   - **Audience:** user type **External**, publishing status **Testing**, and add your
     own Gmail address under **Test users**.
   - **Data Access:** add the scope `https://www.googleapis.com/auth/tasks`.
4. **Clients → Create client**:
   - Application type: **Web application**.
   - Authorized redirect URIs:
     - `https://google-tasks-mcp.<sub>.workers.dev/callback`
     - `http://localhost:8788/callback` (only if you want to run it locally)
   - Create, then copy the **Client ID** and **Client secret**.

> **Testing mode note:** while the app's status is *Testing*, Google expires its
> refresh tokens after 7 days, so you'd have to reconnect in Claude about once a week.
> To avoid that, set the status to **In production** under **Audience**. Google will
> show an "unverified app" warning when you sign in, which you can pass with
> **Advanced → Go to … (unsafe)** because it's your own app. No verification is needed
> for personal use.

### 3. Cloudflare: deploy from GitHub (Workers Builds)

1. Dashboard → **Workers & Pages → Create → Import a repository**.
2. Connect GitHub if asked, and give Cloudflare's GitHub app access to this repo.
3. Pick this repo. Settings:
   - Project name: `google-tasks-mcp` (must match `name` in `wrangler.jsonc`)
   - Build command: leave empty
   - Deploy command: `npx wrangler deploy`
4. Deploy. After that, every push to the default branch deploys by itself.
5. Open the Worker → **Settings → Variables and Secrets → Add**, type **Secret**:
   - `GOOGLE_CLIENT_ID` = the client ID from step 2
   - `GOOGLE_CLIENT_SECRET` = the client secret from step 2

   Or from a terminal: `npx wrangler secret put GOOGLE_CLIENT_ID` (then the same for
   `GOOGLE_CLIENT_SECRET`).

Prefer deploying from your laptop instead? `npm install`, fill in the KV ID, then
`npx wrangler deploy` and the two `wrangler secret put` commands above.

### 4. Check it's up

- `https://google-tasks-mcp.<sub>.workers.dev/` shows a one-line text message.
- `https://google-tasks-mcp.<sub>.workers.dev/.well-known/oauth-authorization-server`
  returns JSON.

### 5. Add it to Claude

1. Claude → **Settings → Connectors** (in some apps **Settings → Plugins** or
   **Connections**) → **Add custom connector**.
2. Name: `Google Tasks`. URL: `https://google-tasks-mcp.<sub>.workers.dev/mcp`.
   Leave the advanced OAuth client fields empty (the server supports dynamic
   registration).
3. Click **Connect**. You'll see this server's **Connect Google Tasks?** page; click
   **Approve**, sign in to Google with your test-user account and allow Tasks access.
   You're sent back to Claude.

## Local development

```
npm install
cp .dev.vars.example .dev.vars   # fill in a Google client that allows http://localhost:8788/callback
npm run dev                      # http://localhost:8788
npx @modelcontextprotocol/inspector   # connect to http://localhost:8788/mcp
npm run typecheck
```

For local dev, `wrangler dev` uses a local KV, so the placeholder KV ID is fine there.

## Security notes

- Only the Tasks scope is requested. Anyone who can reach the URL can register an
  OAuth client, but only Google accounts you allow (test users, or anyone if you
  publish the app) can sign in, and each sign-in only reaches that person's own tasks.
  Keep the app in Testing, or keep the test-user list to yourself, if you don't want
  others using your Worker.
- A consent page bound to a cookie sits in front of the Google redirect, so another
  registered client can't reuse an earlier Google approval without you clicking
  Approve.
- No secrets are in this repo. `.dev.vars` is git-ignored.
- To cut access: remove the connector in Claude, and revoke the app at
  <https://myaccount.google.com/permissions>.
