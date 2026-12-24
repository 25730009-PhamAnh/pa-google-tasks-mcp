import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { accessTokenTtlSeconds, refreshGoogleToken } from "./google";
import { GoogleHandler } from "./google-handler";
import { handleMcp } from "./mcp";
import type { Env, Props } from "./types";

/** Runs only for requests that carry a valid access token issued by this server. */
const mcpApiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const props = (ctx as ExecutionContext & { props: Props }).props;
    return handleMcp(request, env, props);
  },
};

function createProvider(env: Env): OAuthProvider {
  return new OAuthProvider({
    apiRoute: "/mcp",
    apiHandler: mcpApiHandler,
    defaultHandler: GoogleHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",

    // Keep our tokens in step with Google's: our access token expires shortly
    // before Google's, and refreshing ours refreshes Google's.
    tokenExchangeCallback: async (options) => {
      const props = options.props as Props;
      if (options.grantType === "authorization_code") {
        return { accessTokenTTL: accessTokenTtlSeconds(props.expiresAt) };
      }
      if (options.grantType === "refresh_token") {
        if (!props.refreshToken) {
          throw new Error("No Google refresh token is stored. Reconnect the connector.");
        }
        const fresh = await refreshGoogleToken(env, props.refreshToken);
        return {
          accessTokenProps: fresh,
          newProps: fresh,
          accessTokenTTL: accessTokenTtlSeconds(fresh.expiresAt),
        };
      }
      return undefined;
    },
  });
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return createProvider(env).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
