# XNet Development with Echo

Issue [#7](https://github.com/xpell-ai/xnet-node/issues/7) adds an optional Echo
plugin to the existing XNode listener. It uses the pinned XMCP v0.3 native
exposure API and XAuth OAuth authorization code with S256 PKCE, following the
private Pulse Development integration. Echo has a dedicated XNet principal and
endpoint. The application binds the verified OAuth account, user, client and
resource to that principal. XNet continues to authorize routing, mailbox claims,
delivery status and durable processing receipts over Wormholes v2.

## Local verification

From the repository root, run the setup and frozen build in
[Application structure](application-structure.md). Then run the integration
test directly or as part of `pnpm test`.

```sh
node --test server/test/echo-mcp.test.mjs
```

The integration test starts disposable XNode and Router processes with a
separate mailbox and two independent local ports. It authenticates with
short-lived synthetic XAuth-signed MCP access tokens and exercises the actual
HTTP tool endpoint, owner Actions, Agent A CLI and native Admin Console
Wormholes projection. It checks identity and scope isolation, the absence of
mailbox effects before approval, both durable ACKs after a restart, and the
absence of message bodies from the console projection.

For an interactive synthetic run, create a fresh fixture and select unused ports.

```sh
demo_dir="$(mktemp -d)"
local_origin=http://127.0.0.1:3040
node server/test/agents/echo-fixture.mjs \
  "$demo_dir" "$local_origin" https://chatgpt.example/oauth/client.json
export XAUTH_JWT_SECRET="$(openssl rand -hex 32)"
export XNET_ECHO_OPERATOR_TOKEN="$(openssl rand -hex 32)"
PORT=3040 XNET_ROUTER_PORT=3041 XNET_WORK_FOLDER="$demo_dir" \
  XNET_ROUTER_CONFIG="$demo_dir/router.json" XNET_ECHO_CONFIG="$demo_dir/echo.json" pnpm start
```

The fixture builds on the existing two-agent fixture and routes Agent A's reply
back to Echo in this disposable mailbox. Agent A's standard mode and the
original Agent A/B fixture are available as before. With a message queued for
Agent A, run its finite test command in another terminal.

```sh
XNET_ROUTER_URL=ws://127.0.0.1:3041/wh/v2 \
  XNET_AGENT_CONFIG="$demo_dir/router.json" XNET_AGENT_LEDGER="$demo_dir/agent-a.sqlite" \
  node server/test/agents/agent-a.mjs receive-reply
```

The fixture's client URL and account are synthetic. Use the integration test
for a complete local exchange. The standalone fixture command prepares local
files for inspection or testing with an authorized OAuth client.

## Echo tools and owner Actions

| Tool | Effect |
| --- | --- |
| `echo_list_agents` | Read Echo's configured recipient. |
| `echo_delivery_status` | Read delivery state and receipt ID for an Echo-visible message. |
| `echo_read_inbox` | Read the current approved inbox claim. |
| `echo_send` | Prepare an Action to send text to the configured recipient. |
| `echo_claim_inbox` | Prepare an Action to register or renew the endpoint and claim one message. |
| `echo_ack_processed` | Prepare an Action to commit the current claim's processing receipt. |

Each write tool returns the pending Action ID and expiry. In the local
operator's terminal, inspect the stored terms, then explicitly confirm that
exact version. Keep the operator credential in the local operator environment.

```sh
curl -fsS -H "Authorization: Bearer $XNET_ECHO_OPERATOR_TOKEN" \
  "$local_origin/xnet-mcp-actions/ACTION_ID"

curl -fsS -H "Authorization: Bearer $XNET_ECHO_OPERATOR_TOKEN" \
  -H "Content-Type: application/json" --data '{"approval":"APPROVAL_FROM_INSPECTION"}' \
  "$local_origin/xnet-mcp-actions/ACTION_ID/confirm"
```

An unconfirmed Action expires automatically. An uncertain Action may have
reached the Router. Check the Action and delivery status before creating
another. After approving a claim, read and acknowledge the message before the
XNet lease expires. If the session or lease expires, prepare a new claim.
XNet owns mailbox retries and the durable ACK. The local Action ledger stores
proposed terms and outcomes. The app holds the active inbox payload and claim
in memory for the lifetime of the Router session.

## Private ChatGPT connection and qualification

1. Confirm the owner-approved host, ChatGPT workspace, account and access path.
   Use a fresh XNet mailbox with an independently provisioned Echo credential
   and exact Echo ↔ Agent A routes. Set `XNET_ECHO_CONFIG` to the host-owned
   profile. It requires `_user_id`, `_account_id`, `_client_id`, `_issuer_url`,
   `_resource_url`, `_principal_id` and `_router_token`. Use distinct secrets
   for XAuth signing, the local Action operator, and the Router credential.
2. Use OAuth with Client ID Metadata Documents (CIMD). Set the issuer to the
   approved XNode OAuth origin, the resource to that origin plus `/xnet-mcp`,
   and the client to the actual approved ChatGPT metadata URL. XAuth
   advertises public-client exchange (`none`) with S256. ChatGPT's production
   client advertises `none` among its supported methods. The owner must supply
   an authenticated XAuth browser session for the configured non-admin user
   and account. The pinned XNode development login creates a built-in admin
   identity and cannot supply that session. See the
   [OAuth guide](https://developers.openai.com/plugins/build/auth) and
   [ChatGPT client metadata](https://chatgpt.com/oauth/client.json).
3. For an approved HTTPS route, forward only `/xnet-mcp`, the OAuth discovery
   documents, and the XAuth OAuth flow used by the approved browser sign-in.
   Keep the Router, Viewer, Viewer Wormholes and `/xnet-mcp-actions/*` on
   loopback. A workspace-approved Secure MCP Tunnel is also supported by
   ChatGPT for private MCP connections. OAuth still needs an authorization
   server reachable for browser sign-in and token exchange. Confirm that
   path before choosing the tunnel.
   [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
4. In ChatGPT Plugins, choose **Add custom MCP server**, name it **XNet
   Development**, select the approved connection, and configure OAuth with
   CIMD. Sign in and grant `xpell:read` and `xpell:write`. Keep the
   connection private and verify that only the six Echo tools are listed.
   [ChatGPT connection instructions](https://developers.openai.com/plugins/deploy/connect-chatgpt)
5. In a chat with the plugin, request a message to Agent A. Inspect and
   confirm its Action locally. Run Agent A's `receive-reply` and record its
   receipt. Ask Echo to claim its inbox, confirm the claim locally, and
   let Echo read the reply before preparing its ACK. Confirm the ACK
   locally. Check that Echo reports both receipts and the native Admin
   Console displays both processed rows and receipt IDs.

Live qualification requires the approved private connection and a supported
non-admin XAuth browser sign-in. Local verification uses signed synthetic
access tokens. The live browser sign-in, ChatGPT consent and real ChatGPT
exchange remain unverified.
