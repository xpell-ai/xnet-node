# Plugins

Reusable capabilities belong in `plugins/<id>/`. A plugin can use
`server/`, `client/`, or `xvm/` subdirectories where needed. Keep its XVM
resources with the owning plugin and compose capabilities explicitly in the
host. See the [application structure](../docs/application-structure.md).

The [bootstrap plugin](bootstrap/xvm/xnet-node/app.json) owns the app manifest
and home view rendered by the XMV Viewer.
