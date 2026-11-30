# XNet Node engineering instructions

This checkout is the standalone `xpell-ai/xnet-node` repository. Verify its
Git root and working tree before editing. Keep changes inside this repository
and preserve existing work, including the root README and MIT license.

## Application layout

- `server/` owns the XNode host and explicit server composition.
- `client/` owns the XMV Viewer host and browser composition.
- `plugins/` owns reusable application capabilities and their XVM resources.
- `docs/` owns XNet Node specifications and architecture decisions.

Keep implementation inside these directories. Obtain approval before adding
another root source directory or changing parent workspace membership.

## Scope and stop conditions

The local bootstrap uses the approved application structure. Use the
`xpell-app` skill and the `xpell-contract` foundation. For runtime work,
consult the applicable `xpell-node` and `xpell-ui` skills and verify the
selected public package exports against source.

Obtain separate authorization before introducing XNet protocols, publishing
packages, or deploying. Stop if a required entry point, package boundary,
dependency version, or license remains unresolved. Record the decision
needed in the [application structure](docs/application-structure.md).

## Validation

Use a review branch. Inspect its tracked layout with
`git ls-tree -r --name-only HEAD`, check patch whitespace with
`git diff --check main...HEAD`, and verify the original files with
`git diff --exit-code main...HEAD -- README.md LICENSE`. Run the locked
install, `pnpm build`, and `pnpm test` using the steps in the
[application structure](docs/application-structure.md). Check the Viewer and
Wormholes v2 in a browser when changing the startup or transport path.
