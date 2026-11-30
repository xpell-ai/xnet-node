# XNet Node application structure

The initial pilot is a non-runnable scaffold for the standalone XNet Node
application. The repository tracks four application directories.

| Directory | Ownership |
| --- | --- |
| [`server/`](../server/README.md) | XNode host and explicit server composition. |
| [`client/`](../client/README.md) | XMV Viewer host and browser composition. |
| [`plugins/`](../plugins/README.md) | Reusable application capabilities and their XVM resources. |
| `docs/` | XNet Node specifications and architecture decisions. |

The root [engineering instructions](../AGENTS.md) define the repository boundary
and static review checks. The existing root README and MIT license remain
the project introduction and license.

## Open runtime decisions

| Area | Evidence and decisions needed for a runnable bootstrap |
| --- | --- |
| XNode server | The inspected `@xpell/node` 2.0.8 source exports `XNode` and declares MIT. Confirm the supported release, Node.js version, startup entry point, and module composition for this application. |
| XMV Viewer client | The inspected `@xpell/ui` 2.0.8 source declares MIT. The standalone Viewer distribution, public entry point, supported UI version, and license still need verification. |
| Wormholes v2 | Select and verify a minimal authorized request/response through the supported server and browser contracts during the runnable bootstrap. |
| XNet dependencies | Confirm the version and redistribution terms of any XNet package and verify the resolved runtime dependency set is compatible with this repository's MIT distribution. |
| Package boundaries | Choose exact dependency pins, build commands, lockfile ownership, and server/client manifest boundaries once the hosts are verified. Separate manifests and a pnpm workspace remain open choices. |

The inspected versions are source observations. This scaffold selects and
installs no packages. A separately authorized runnable bootstrap must
demonstrate XNode startup, XMV Viewer loading, and the authorized Wormholes v2
round trip before the application is described as runnable.
