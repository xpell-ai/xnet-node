# XNet Node application structure

XNet Node runs a full XNode instance and a read-only XMV Viewer on the same
loopback listener. The bootstrap demonstrates the Xpell runtime and transport.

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
pnpm start
```

Open `http://127.0.0.1:3030/index.html`. The Viewer shows
**Wormholes v2 received pong from XNode.** after loading the home view and
receiving a successful reply. `/index.html` is XNode's static Viewer entry
point for this system app. XNode reserves `/` for the production default-app
flow.

`PORT` selects a different loopback port. `PORT=0` chooses a free port and
prints the Viewer URL. `XNET_WORK_FOLDER` selects the runtime data directory
and defaults to `server/work/`. Use a work folder dedicated to XNet Node.
Stop the local host with Ctrl+C.

## Package boundaries

The standalone pnpm workspace has separate host and Viewer manifests and one
lockfile. [`server/xpell-sources.json`](../server/xpell-sources.json) pins the
source commits used by `setup:xpell`. Setup fetches and verifies those commits
and assembles unpublished workspace packages in `.xpell-local/`.

Core, Node Core, XMCP, XNode and XUI use the `2.0.9` version in their local
manifests. Their pinned source manifests declare `2.0.8`. XVibe uses its
merged `2.0.9` MIT manifest and File Service keeps its independent `0.1.0`
version. The committed lockfile pins third-party versions and integrity hashes.
The host and Viewer resolve Xpell packages through workspace links.
[XVibe MIT change](https://github.com/xpell-ai/xvibe/pull/2)

| Entry point | Resolved runtime dependencies |
| --- | --- |
| `@xpell/node` | `@xpell/core`, `@xpell/node-core`, `@xpell/vibe`, `@xpell/mcp`, `@xpell/file-service`, and the full XNode server dependencies. |
| `@xpell/ui` | `@xpell/core` and `animate.css` peers, with File Service's browser entry point. |
| `@xpell/vibe` and `@xpell/mcp` | Node Core and Core, plus XMCP's MCP SDK server and Node packages and Zod. |

`pnpm --filter @xnet-node/host --filter @xnet-node/viewer list --prod --depth 999 --json`
enumerates the installed runtime graph. On the verified macOS arm64 install,
the graph resolved **144 package instances** after deduplicating their real
paths. Installed manifests declared 125 MIT, seven ISC, six Apache-2.0,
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
- XNet messaging, federation, and external providers are outside the scope
  of this local bootstrap.

## Verification

- `pnpm test` starts a fresh XNode on an ephemeral loopback port, retrieves
  the Viewer HTML and checks Wormholes v2 `HELLO`, correlated `REQ`/`RES`,
  the XNode pong and the scope and command denials.
- A fresh Chrome 158 headless context loaded the built Viewer, rendered the
  ServerXVM home view and observed successful correlated replies for
  `get-app`, `get-view`, `subscribe` and `ping`. It also verified the Studio
  denial and the final visible pong status.

## XNet Router implementation gate

The inspected `@xpell/xnet` 0.2.0 revision has no license file or package
license declaration. The rights holder needs to record an MIT-compatible
grant in the owning repository and identify the exact revision XNet Node can
consume before integration starts. [XNet source revision](https://github.com/xpell-ai/xnet/tree/86f0c7a8186506e78250ad159ada833268324f2d) · [Implementation task](https://github.com/xpell-ai/xnet-node/issues/3)

The package exposes `SQLiteXNetStore` and `createXNetWormholesHost()` through
`@xpell/xnet/server` and `createXNetClient()` through `@xpell/xnet/client`.
Its Core and Node peer ranges include the current local Xpell 2.0.9 versions,
and its direct SQLite dependency matches the existing `better-sqlite3` 12.11.1
pin. These are manifest checks. Verify the installed graph and exports after
selecting the licensed revision. [XNet package contract](https://github.com/xpell-ai/xnet/blob/86f0c7a8186506e78250ad159ada833268324f2d/README.md)

The plugin can own a dedicated mailbox and trusted provisioning for two
synthetic agents. Full XNode can load the XNet module using the host's public
`nodeOptions()`. XNet's host owns `/wh/v2` on its WebSocket listener and
rejects servers with an existing upgrade listener. The Viewer already uses
`/wh/v2`, so the proposed local integration uses a second loopback listener
in the same process for authenticated agent traffic. [XNet host contract](https://github.com/xpell-ai/xnet/blob/86f0c7a8186506e78250ad159ada833268324f2d/src/server/XNetWormholesHost.ts)

The first exchange should use an exact route within one tenant. The sender
submits `xnet.submit` over authenticated Wormholes v2. The receiver uses the
public endpoint client to process the envelope, commit a durable target
receipt and send the processing ACK. The sender verifies `processed` and a
matching receipt ID via `xnet.get-message-status`. This remains an acceptance
test for the integration.
