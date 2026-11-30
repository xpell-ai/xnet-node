# XNet Development with Echo

Issue [#7](https://github.com/xpell-ai/xnet-node/issues/7) adds an optional Echo
plugin to the existing XNode listener. It uses XAuth OAuth authorization code
with S256 PKCE, XMCP v0.3 prepare-only tools, and the inline MCP Apps decision
pattern validated in private Pulse development. Echo has its own XNet
principal and endpoint. A dedicated XAuth browser login issues a clearance-0
session for the configured user and account. A browser user can grant
ChatGPT access to Echo, with the Router, Admin Console and other principals
outside that grant.

## Local verification

Follow the setup, frozen install and build in
[Application structure](application-structure.md). Run the integrated check
with the full suite or on its own.

```sh
node --test server/test/echo-mcp.test.mjs
```

The test starts disposable XNode, Router and client metadata listeners.
It signs in with a synthetic account, consents using the XAuth browser form
and exchanges the authorization code using PKCE. It verifies exact grant
binding, cancellation, replay and revocation, and executes an authenticated
Echo and Agent A round trip through the real MCP listener and CLI. Both
processing receipts survive restart. The native Admin Console receives
metadata only.

To prepare the synthetic Router and login files in a private directory, use
the existing fixture helper. Use an isolated XNet work folder, a distinct
login password, and a separate secret for each runtime credential. Supply
the password to the generator through `XNET_ECHO_FIXTURE_PASSWORD` (16–128
characters). It stores the native XAuth password hash in `echo.json`.
The test provides the loopback Client ID Metadata Document when qualifying
OAuth. For an approved ChatGPT connection, use the pinned HTTPS client URL
and the approved XNet issuer.

```sh
demo_dir="$(mktemp -d)"
node server/test/agents/echo-fixture.mjs "$demo_dir" "$XNET_ECHO_ISSUER" "$XNET_ECHO_CLIENT"
export XAUTH_JWT_SECRET="$(openssl rand -hex 32)"
export XNET_ECHO_OPERATOR_TOKEN="$(openssl rand -hex 32)"
PORT=3040 XNET_ROUTER_PORT=3041 XNET_WORK_FOLDER="$demo_dir" \
  XNET_ROUTER_CONFIG="$demo_dir/router.json" XNET_ECHO_CONFIG="$demo_dir/echo.json" pnpm start
```

The fixture adds Echo and gives Agent A an exact reply route to Echo in the
fresh mailbox. With a message queued, run the existing CLI in reply mode.

```sh
XNET_ROUTER_URL=ws://127.0.0.1:3041/wh/v2 \
  XNET_AGENT_CONFIG="$demo_dir/router.json" XNET_AGENT_LEDGER="$demo_dir/agent-a.sqlite" \
  node server/test/agents/agent-a.mjs receive-reply
```

## Echo tools and owner Actions

| Tool | Effect |
| --- | --- |
| `echo_list_agents` | Read Echo's configured recipient. |
| `echo_delivery_status` | Read delivery state and receipt ID for an Echo-visible message. |
| `echo_read_inbox` | Read the current approved inbox claim. |
| `echo_send` | Propose sending text to the configured recipient. |
| `echo_claim_inbox` | Propose registering or renewing the endpoint and claiming one message. |
| `echo_ack_processed` | Propose committing the current claim's processing receipt. |

The three write tools return a pending Action and link an inline MCP Apps
card. It shows the stored terms, Action ID and expiry. Confirm and Cancel
call the dedicated app-only tools with the Action ID. The server checks
the active OAuth write grant against the one that prepared the Action and
uses the same persisted Action lifecycle as the local fallback. ChatGPT
applies app-only dispatch visibility. MCP Apps does not provide a signed
proof of a click, so this pattern is scoped to the private development
connection. [MCP Apps tool metadata](https://developers.openai.com/plugins/reference)

For the local fallback, inspect the Action, then send the exact inspection
approval value to the local `confirm` or `cancel` endpoint.

```sh
local_origin=http://127.0.0.1:3040
curl -fsS -H "Authorization: Bearer $XNET_ECHO_OPERATOR_TOKEN" \
  "$local_origin/xnet-mcp-actions/ACTION_ID"

curl -fsS -H "Authorization: Bearer $XNET_ECHO_OPERATOR_TOKEN" \
  -H "Content-Type: application/json" --data '{"approval":"APPROVAL_FROM_INSPECTION"}' \
  "$local_origin/xnet-mcp-actions/ACTION_ID/confirm"
```

Revocation blocks preparation and decisions, including local confirmation.
Actions created before OAuth grant binding need a fresh proposal. Check
delivery status before recreating an uncertain Action. After confirming an
inbox claim, read the reply and confirm processing before the XNet lease
expires. XNet owns the mailbox retry and durable ACK. The active claimed
message remains in memory for the Router session.

## Private ChatGPT connection

Use the approved XNet Development hostname and point only its scoped HTTPS
policy at the isolated XNet instance. The existing Pulse host already owns
its XAuth discovery paths, browser session cookie and `/oauth/*` endpoints.
A second MCP path alone leaves those OAuth routes shared. Keep the existing
Pulse binding in place and obtain the owner-approved XNet hostname and
workspace before enabling ingress. ngrok Free provides one assigned
development domain per account. [ngrok plan limits](https://ngrok.com/docs/pricing-limits)

1. Use a dedicated Echo Router grant and browser login. Configure
   `_user_id`, `_account_id`, `_login_email`, `_login_password_hash`,
   `_principal_id` and `_router_token` in the private Echo profile.
   Set `_issuer_url` to the approved HTTPS origin and `_resource_url` to
   that origin with `/xnet-mcp`. Set `_client_id` to
   `https://chatgpt.com/oauth/client.json`. The redirect is
   `https://chatgpt.com/connector_platform_oauth_redirect`. XAuth
   advertises CIMD, public-client exchange and S256. Keep the generic
   `/mcp` registry disabled. [OAuth guide](https://developers.openai.com/plugins/build/auth)
   · [ChatGPT client metadata](https://chatgpt.com/oauth/client.json)
2. Reuse the proven ngrok policy pattern and the native XNode admission
   guard. Render the [deny-by-default template](echo-ngrok-policy.yml) for the
   approved XNet host. Use
   exact raw paths and methods. Admit canonical ngrok forwarded host
   and protocol, rejecting ambiguous or conflicting forwarded headers.
   Disable agent inspection, cloud Full Capture and exports before
   forwarding any OAuth requests. Avoid request header rewrites and paid
   ngrok rate-limit actions. [ngrok request variables](https://ngrok.com/docs/gateway/traffic-policy/variables/req)
   · [ngrok capture settings](https://ngrok.com/docs/obs/traffic-inspection/http-requests)

   | Method | Exact path | Edge requirements |
   | --- | --- | --- |
   | GET | `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource/xnet-mcp` | Canonical HTTPS origin and empty query. |
   | GET | `/oauth/authorize` | Exact pinned client, redirect and resource; single `response_type=code`, S256, PKCE challenge, state and allowed scope set. Match raw pair count and parsed names, with eight fields or the same fields plus one `ui_locales=en-US`. |
   | POST | `/oauth/login`, `/oauth/authorize/consent` | Canonical browser Origin, form content type and empty query. |
   | POST | `/oauth/token`, `/oauth/revoke` | Form content type and empty query. XAuth handles exchanges, refresh and revocation. |
   | POST | `/xnet-mcp` | JSON body, empty query, canonical or ChatGPT Origin when present. XAuth verifies the bearer and the exact resource. |

   Preflight with inert requests over HTTP/1.1 and HTTP/2. Test the canonical
   eight- and nine-field authorization forms, discovery and unauthenticated
   challenge. Verify rejection of duplicate keys, wrong client, redirect,
   scope, resource, Origin and forwarded headers. Verify that Viewer,
   Admin Console, Wormholes, Router, webhooks, generic MCP and local
   Action operator paths are excluded from XNet ingress. Stop the XNet
   forwarding rule first if any live check fails.
3. In the owner-approved ChatGPT workspace, choose **Add custom MCP server**
   and name it **XNet Development**. Use the approved HTTPS resource and
   OAuth with CIMD. The owner verifies the assigned client and redirect
   before signing in as Echo and consenting to `xpell:read xpell:write`.
   Keep the connection private. The model catalog contains six Echo tools.
   The two decision tools are app-only.
   [Private ChatGPT connection instructions](https://developers.openai.com/plugins/deploy/connect-chatgpt)
4. In a new chat, ask Echo to propose a message and cancel it on the card.
   Verify the Admin Console has no corresponding message. Propose a
   separate message and confirm it. Run Agent A in reply mode, then use
   the inline cards to claim the reply and acknowledge processing. Verify
   both processed message IDs and receipt IDs in the native Admin Console.

The XNet ingress and live ChatGPT connection require owner approval. The
local tests use a real XAuth OAuth exchange with a synthetic identity.
Live ngrok policy acceptance and ChatGPT sign-in, dispatch and button
confirmation are pending.
