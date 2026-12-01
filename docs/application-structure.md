# XNet Node application structure

XNet Node runs a full XNode instance and a read-only XMV Viewer on the same
loopback listener. The optional Router plugin adds authenticated agent
messaging through a separate loopback listener and a durable SQLite mailbox.
The same Viewer hosts the read-only XNet Admin Console.

| Directory | Ownership |
| --- | --- |
| [`server/`](../server/README.md) | XNode host, startup settings, and explicit composition. |
| [`client/`](../client/README.md) | XMV Viewer host and browser build. |
| [`plugins/`](../plugins/README.md) | Reusable application capabilities and their XVM resources. |
| `docs/` | XNet Node specifications and architecture decisions. |

## Run locally

The verified toolchain is Node.js **22.23.1** and pnpm **10.25.0**. Git and
`tar` are needed for setup. `better-sqlite3` may need a native build toolchain
on platforms without a matching prebuilt binary.

```sh
pnpm run setup:xpell
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

For development and visual review, use the [active XNet instance](echo-mcp.md#active-development-instance)
and open `http://127.0.0.1:3040/index.html`. The Viewer shows
**Wormholes v2 received pong from XNode.** after loading the home view and
receiving a successful reply. `/index.html` is XNode's static Viewer entry
point for this system app. XNode reserves `/` for the production default-app
flow.

If you are setting up the only development instance in a fresh workspace,
`pnpm start` starts the local host. `PORT` selects the loopback port and
`PORT=0` chooses a free port and prints the Viewer URL. `XNET_WORK_FOLDER`
selects the runtime data directory and defaults to `server/work/`. Use a
work folder dedicated to XNet Node. Stop the local host with Ctrl+C.

## Package boundaries

The standalone pnpm workspace has separate host and Viewer manifests and one
lockfile. [`server/xpell-sources.json`](../server/xpell-sources.json) pins the
source commits used by `setup:xpell`. Setup fetches and verifies those commits
and assembles unpublished workspace packages in `.xpell-local/`.

Core, Node Core, XMCP, XNode and XUI use the `2.0.9` version in their local
manifests. Their pinned source manifests declare `2.0.8`. XVibe uses its
merged `2.0.9` MIT manifest and File Service keeps its independent `0.1.0`
version. The Router uses the merged MIT source of XNet `0.2.0`.
The committed lockfile pins third-party versions and integrity hashes.
The application resolves Xpell packages through workspace links.
[XVibe MIT change](https://github.com/xpell-ai/xvibe/pull/2)
· [XNet source pin](https://github.com/xpell-ai/xnet/tree/4b0288e3310ae18113a3d613f4578420b5c98b2b)
· [XNode OAuth source pin](https://github.com/xpell-ai/xnode/tree/ab95713734f3dddb751e6a9251006d128dc1682d)

The opt-in [Echo MCP plugin](echo-mcp.md) uses the pinned XNode admission
guard and active OAuth grant check. Setup applies the
[XNode OAuth namespace patch](../server/patches/xnode-oauth-namespace.patch)
only to the local XNet workspace build. It adds opt-in route and cookie
namespacing to the existing web layer with no package manifest changes.
The source marker includes the patch SHA-256. If setup reports a marker
mismatch, move the indicated generated package aside and rerun setup.

| Entry point | Resolved runtime dependencies |
| --- | --- |
| `@xpell/node` | `@xpell/core`, `@xpell/node-core`, `@xpell/vibe`, `@xpell/mcp`, `@xpell/file-service`, and the full XNode server dependencies. |
| `@xpell/ui` | `@xpell/core` and `animate.css` peers, with File Service's browser entry point. |
| `@xpell/vibe` and `@xpell/mcp` | Node Core and Core, plus XMCP's MCP SDK server and Node packages and Zod. |
| `@xpell/xnet/server` and `@xpell/xnet/client` | `@xpell/core` and `@xpell/node` peers. The server uses the existing `better-sqlite3` 12.11.1 pin. |

`pnpm --filter xnet-node --filter @xnet-node/host --filter @xnet-node/viewer list --prod --depth 999 --json`
enumerates the installed runtime graph. On the verified macOS arm64 install,
the graph resolved **145 package instances** after deduplicating their real
paths. Installed manifests declared 126 MIT, seven ISC, six Apache-2.0,
three BSD-3-Clause and one BSD-2-Clause. `rc` and `expand-template` each offer
an MIT option and include its text. The notice for `data-uri-to-buffer` is in
its README. These terms permit combining the dependencies with the MIT app.
Redistribution carries the applicable dependency licenses and notices.
[MIT license terms](https://opensource.org/license/mit) · [Apache 2.0 redistribution terms](https://www.apache.org/licenses/LICENSE-2.0)

## Runtime composition

- `server/main.mjs` starts the full public `XNode` distribution, including
  Planning/XVibe, XMCP, XAI and ServerXVM. It supplies a filesystem XDB
  workspace and serves the built Viewer using XNode's static file handling.
- `plugins/bootstrap/xvm/` contributes a system app with an XVM manifest and
  one data-only view. `client/src/main.js` uses the starter-pattern public
  `XUIRuntime.loadApp()` entry point from `@xpell/ui`. The Viewer loads the
  app, fetches the view and subscribes over the same-origin Wormholes socket.
- The host mounts XNode's public `createWormholesWSServer()` on `/wh/v2`.
  The gateway validates envelopes, adds server context and dispatches through
  `_x.execute()`. Loopback requests can call `ping.ping` and the scoped
  `server-xvm.get-app`, `get-view` and `subscribe` operations. The allowlist
  rejects other commands, app scopes and unexpected top-level command fields.
  The Viewer attempts an upstream Studio skill sync during startup. The
  gateway denies it while the read-only Viewer continues normally.

## Verification

- `pnpm test` starts a fresh XNode on an ephemeral loopback port, retrieves
  the Viewer HTML and checks Wormholes v2 `HELLO`, correlated `REQ`/`RES`,
  the XNode pong and the scope and command denials.
- A fresh Chrome 158 headless context loaded the built Viewer, rendered the
  ServerXVM home view and observed successful correlated replies for
  `get-app`, `get-view`, `subscribe` and `ping`. It also verified the Studio
  denial and the final visible pong status.
- The Router integration test runs both test agents as separate processes. It
  verifies credentials, queued delivery, processing in both directions,
  matching ACK receipts after a Router restart, and deduplicated resubmission.
  It also verifies the Admin app's scoped subscription and read-only snapshots
  of the queued message and its processing acknowledgment.

## Run the Router and test agents

For the active Echo-enabled instance, use its [existing Router and CLI reply
configuration](echo-mcp.md#local-verification). When no development instance
is configured, a fresh workspace can run the standalone two-agent demo
with the synthetic test configuration from the repository root.

```sh
XNET_ROUTER_CONFIG="$PWD/server/test/agents/config.json" pnpm start
```

The standalone demo defaults to `ws://127.0.0.1:3031/wh/v2`. `XNET_ROUTER_PORT`
changes that port. The Viewer continues to use `PORT` for its own listener.
The Router provisions the fixture routes and grants when it creates
`xnet-mailbox.sqlite` in the XNet work directory. Subsequent starts reopen
the mailbox and take the authentication credentials from the configured file.

Run the agents in another terminal. Copy the message ID printed by `send`
into the `status` command.

```sh
node server/test/agents/agent-a.mjs connect
node server/test/agents/agent-a.mjs send hello-a-1 'Hello from Agent A'
node server/test/agents/agent-b.mjs receive
node server/test/agents/agent-a.mjs status 'MESSAGE_ID_FROM_SEND'
```

Both agents support all four commands. Use a new message key for a new
message. Reusing a key with the same payload returns the original message ID.
`receive` waits up to ten seconds for work and uses `XNetClient` to register,
receive and ACK. It commits the message text and its processing receipt in
the same SQLite write before acknowledging. Each agent has its own ledger
under `server/work/`. A successful `status` shows `processed` and the same
receipt ID printed by the receiver. `XNET_ROUTER_URL`, `XNET_AGENT_CONFIG`
and `XNET_AGENT_LEDGER` let the test agents use a different Router address,
fixture or ledger.

## Open the XNet Admin Console

Open **Open XNet Admin Console** in the Viewer, or go directly to
`http://127.0.0.1:3040/index.html?app=xnet-admin` on the active instance.
The console shows Router
readiness, agent registration and connection state, and the 50 most recent
messages with their delivery states and processing receipts. It shows
**Disabled** when XNet Node starts without Router configuration.

In the standalone two-agent demo, open the console on that demo's Viewer
port and run the CLI `send` command above. The message
appears as **Queued**. Run the receiver's `receive` command and the row
changes to **Processed** with the same receipt ID printed by the receiver.
Starting the receiver first lets you see the agent connect while it waits
for a message and go offline when it finishes.

The [XVM app](../plugins/router/xvm/xnet-admin/app.json) binds native XUI
tables to XData. The Viewer reads a scoped Wormholes v2 snapshot. Committed
mailbox changes and agent disconnects notify the subscribed console to
refresh it. The snapshot reads the pinned XNet schema through a read-only
SQLite connection and contains agent, delivery and receipt metadata.
