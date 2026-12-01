# XNet Development with Echo

Issue [#7](https://github.com/xpell-ai/xnet-node/issues/7) adds an optional Echo
plugin to the existing XNode listener. It uses XAuth OAuth authorization code
with S256 PKCE, XMCP v0.3 prepare-only tools, and the inline MCP Apps decision
pattern validated in private Pulse development. Echo has its own XNet
principal and endpoint. A dedicated XAuth browser login issues a clearance-0
session for the configured user and account. A browser user can grant
ChatGPT access to Echo, with the Router, Admin Console and other principals
outside that grant.

## Active development instance

Use the existing Echo-enabled XNet instance for development and owner review.

| Component | Address |
| --- | --- |
| XMV Viewer and XNet Admin Console | `http://127.0.0.1:3040/index.html?app=xnet-admin` |
| Authenticated Router | `ws://127.0.0.1:3041/wh/v2` |
| Private ChatGPT connection | `https://HOST/xnet-mcp` on the existing shared ngrok hostname |

Keep its current Echo profile, Router mailbox, XAuth state and internal
ngrok binding together. Reuse its existing private runtime configuration.
The former review instance on `3030/3031` was retired on 1 December 2026.
Keep those listeners stopped and leave their database in place.
[Issue #7](https://github.com/xpell-ai/xnet-node/issues/7) records the
operating history.

## Local verification

Follow the setup, frozen install and build in
[Application structure](application-structure.md). Run the integrated check
with the full suite or on its own.

```sh
node --test server/test/echo-mcp.test.mjs
```

Temporary automated test instances are exempt from the single-instance
policy. They use disposable state and must terminate when testing finishes,
including after failures. This test starts disposable XNode, Router and
client metadata listeners.
It signs in with a synthetic account, consents using the XAuth browser form
and exchanges the authorization code using PKCE. It verifies namespaced
discovery and form actions, the isolated cookie, strict route methods, a
failed PKCE challenge, grant refresh, cancellation, replay and revocation.
It executes an authenticated
Echo and Agent A round trip through the real MCP listener and CLI. Both
processing receipts survive restart. The native Admin Console receives
metadata only.

For first-time setup of a designated development instance, prepare the
synthetic Router and login files in a private directory with the existing
fixture helper. While the instance above is running, reuse it for manual
validation. Use an isolated XNet work folder, a distinct
login password, and a separate secret for each runtime credential. Supply
the password to the generator through `XNET_ECHO_FIXTURE_PASSWORD` (16–128
characters). It stores the native XAuth password hash in `echo.json`.
The test provides the loopback Client ID Metadata Document when qualifying
OAuth. For an approved ChatGPT connection, use the pinned HTTPS client URL
and the approved XNet issuer.

```sh
demo_dir="$(mktemp -d)"
node server/test/agents/echo-fixture.mjs "$demo_dir" "$XNET_ECHO_ORIGIN" "$XNET_ECHO_CLIENT"
export XAUTH_JWT_SECRET="$(openssl rand -hex 32)"
export XNET_ECHO_OPERATOR_TOKEN="$(openssl rand -hex 32)"
PORT=3040 XNET_ROUTER_PORT=3041 XNET_WORK_FOLDER="$demo_dir" \
  XNET_ROUTER_CONFIG="$demo_dir/router.json" XNET_ECHO_CONFIG="$demo_dir/echo.json" pnpm start
```

The fixture adds Echo and gives Agent A an exact reply route to Echo in the
fresh mailbox. For the active instance, use its existing private Router
profile and Agent A ledger path in the command below. With a message queued,
run the existing CLI in reply mode.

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

## Same-host routing

Pulse retains its root issuer, existing OAuth routes, cookie, MCP path and
webhooks. XNet uses the same public hostname and its own issuer
`https://HOST/xnet`. Set `_issuer_url` to that exact value and
`_resource_url` to `https://HOST/xnet-mcp`. XNet's `xnet_oauth_session`
cookie is host-only and scoped to `/xnet/oauth`. Existing root-issuer Echo
test profiles need the new issuer value and a fresh OAuth grant.
[RFC 8414 discovery](https://www.rfc-editor.org/rfc/rfc8414.html#section-3.1)

The [ngrok rule pair](echo-ngrok-policy.yml) routes only the exact XNet
paths below. Invalid requests for XNet reserved paths are denied.
Requests for Pulse continue through the existing rules in their original
order. Keep Viewer, Admin Console, Wormholes, Router, generic MCP and the
local Action fallback outside XNet ingress.

| Method | Exact path | Edge requirements |
| --- | --- | --- |
| GET | `/.well-known/oauth-authorization-server/xnet`, `/.well-known/oauth-protected-resource/xnet-mcp` | Canonical HTTPS host and empty query. |
| GET | `/xnet/oauth/authorize` | Exact client, redirect and resource, one code response type, S256, challenge, state and scope. Eight fields or the same fields plus one `ui_locales=en-US`. |
| POST | `/xnet/oauth/login`, `/xnet/oauth/authorize/consent` | Canonical browser Origin, form content type and empty query. |
| POST | `/xnet/oauth/token`, `/xnet/oauth/revoke` | Form content type and empty query. |
| POST | `/xnet-mcp` | JSON body, empty query, canonical or ChatGPT Origin when present. XAuth verifies the exact resource. |

## Initial ngrok activation after owner approval

The steps below describe initial activation. Use the current binding for
routine development.

1. Confirm the existing public endpoint, an available online endpoint
   slot, acceptance of `forward-internal` on the account and the private
   ChatGPT workspace. Confirm that agent inspection, cloud Full Capture
   and exports will be disabled for XNet OAuth traffic. Save the exact
   running public policy and its original application procedure for
   rollback. If applying the policy requires an agent rebind, include that
   interruption in the owner's approval. Pulse itself stays running.
   [ngrok plan limits](https://ngrok.com/docs/pricing-limits) ·
   [Traffic Inspector](https://ngrok.com/docs/obs/traffic-inspection/http-requests)
2. Start the qualified XNet build with the private Echo profile and a
   dedicated work folder on `127.0.0.1:3040` and Router on
   `127.0.0.1:3041`. Use a dedicated Echo Router grant and XAuth login.
   Configure `_user_id`, `_account_id`, `_login_email`,
   `_login_password_hash`, `_principal_id` and `_router_token` privately.
   Set `_client_id` to `https://chatgpt.com/oauth/client.json` and verify
   the assigned redirect `https://chatgpt.com/connector_platform_oauth_redirect`
   before sign-in. Keep the generic `/mcp` registry disabled.
   [ChatGPT OAuth requirements](https://developers.openai.com/plugins/build/auth)
3. Bind an internal-only XNet endpoint to the existing ngrok account.

   ```sh
   ngrok http http://127.0.0.1:3040 --url https://xnet-development.internal \
     --binding internal --inspect=false
   ```

   Replace `xnet.example.invalid` in the rule pair with the existing public
   hostname. Prepend the two rules to the existing policy. Preserve every
   current Pulse and webhook rule and verify the combined config locally
   before applying it through the approved procedure. The forwarding
   action halts on upstream error so an XNet request cannot fail over to
   Pulse. [ngrok internal endpoints](https://ngrok.com/docs/gateway/endpoints/internal-endpoints) ·
   [Forward Internal](https://ngrok.com/docs/gateway/traffic-policy/actions/forward-internal)
4. Before entering credentials, verify separately over HTTP/1.1 and HTTP/2
   that XNet discovery and the unauthenticated challenge use the shared
   hostname and that eight- and nine-field authorize requests reach the
   XNet sign-in form. Verify rejection of alternate methods, paths, clients,
   redirects, resources, Origins and forwarded headers. Verify that Pulse
   root discovery and existing protected routes still resolve to Pulse.
   If any check fails, restore the exact previous public policy and confirm
   Pulse routing before stopping the XNet internal endpoint.
5. In the approved ChatGPT workspace, the owner adds **XNet Development**
   at `https://HOST/xnet-mcp` using OAuth with CIMD, verifies the assigned
   client and redirect, signs in as Echo and consents to `xpell:read` and
   `xpell:write`. Confirm that the model catalog lists six Echo tools and
   the two decision handlers are app-only. Cancel a test proposal, then
   confirm a separate send. Run Agent A in reply mode, claim and acknowledge
   the response, and check both processed rows and receipts in the native
   Admin Console. [Private ChatGPT connection](https://developers.openai.com/plugins/deploy/connect-chatgpt)

The current Free account accepted the five-rule policy on 1 December 2026.
Live ChatGPT sign-in and the durable agent exchange are tracked in Issue #7.
