# Plugins

Reusable capabilities belong in `plugins/<id>/`. A plugin can use
`server/`, `client/`, or `xvm/` subdirectories where needed. Keep its XVM
resources with the owning plugin and compose capabilities explicitly in the
host. See the [application structure](../docs/application-structure.md).

The [bootstrap plugin](bootstrap/xvm/xnet-node/app.json) owns the app manifest
and home view rendered by the XMV Viewer.

The [Router plugin](router/server/router.mjs) composes the existing XNet
gateway and SQLite mailbox. See the [Router and test agents](../docs/application-structure.md#run-the-router-and-test-agents).
It also owns the [native Admin Console](router/xvm/xnet-admin/app.json),
which the existing Viewer loads from ServerXVM.
