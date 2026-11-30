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

The initial pilot is a non-runnable scaffold. Use the `xpell-app` skill
(v1.2.0 for this pilot) and the `xpell-contract` foundation. For separately
authorized runtime work, consult the applicable `xpell-node` and `xpell-ui`
skills and verify the selected public package exports against source.

Obtain separate authorization before starting a runnable bootstrap or
introducing new XNet protocols. Stop if a required entry point, package
boundary, dependency version, or license remains unresolved. Record the
decision needed in the [application structure](docs/application-structure.md).

## Pilot validation

Use a review branch. Inspect its tracked layout with
`git ls-tree -r --name-only HEAD`, check patch whitespace with
`git diff --check main...HEAD`, and verify the original files with
`git diff --exit-code main...HEAD -- README.md LICENSE`. The scaffold has
no runtime build or test commands.
