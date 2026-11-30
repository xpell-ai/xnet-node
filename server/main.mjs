import { access, cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { XNode, createWormholesWSServer, whForbidden } from "@xpell/node";

import app from "../plugins/bootstrap/xvm/xnet-node/app.json" with { type: "json" };
import adminApp from "../plugins/router/xvm/xnet-admin/app.json" with { type: "json" };
import { XNetAdminModule } from "../plugins/router/server/admin.mjs";
import { createRouter } from "../plugins/router/server/router.mjs";
import { createEcho } from "../plugins/echo/server/echo.mjs";

const host = "127.0.0.1";
const port = Number(process.env.PORT ?? 3030);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error("PORT must be an integer from 0 to 65535.");
}
const workFolder = resolve(process.env.XNET_WORK_FOLDER ?? fileURLToPath(new URL("./work/", import.meta.url)));
const viewer = fileURLToPath(new URL("../client/dist/", import.meta.url));
const publicFolder = join(workFolder, "public");

try {
  await access(join(viewer, "index.html"));
} catch (error) {
  throw new Error("Build the Viewer with pnpm build before starting XNet Node.", { cause: error });
}
await mkdir(publicFolder, { recursive: true });
await cp(viewer, publicFolder, { recursive: true });

const xvmOps = new Set(["get-app", "get-view", "subscribe"]);
const requestFields = new Set(["_module", "_op", "_params", "_ctx"]);
const adminOrigins = new Set();

function authorizeRequest(command) {
  if (!Object.keys(command).every((field) => requestFields.has(field))) {
    throw whForbidden("Unexpected command field in the local bootstrap");
  }
  const { _module, _op, _params } = command;
  const meta = command._ctx?._meta;
  const localAdmin = !meta?._origin || adminOrigins.has(meta._origin);
  if (_module === "ping" && _op === "ping") return;
  if (_module === "server-xvm" && xvmOps.has(_op)) {
    if (_params?._app_id === app._app_id && _params?._env === app._env) return;
    if (localAdmin && _params?._app_id === adminApp._app_id && _params?._env === adminApp._env) return;
  }
  if (localAdmin && _module === "xnet-admin" && _op === "get-snapshot"
    && meta?._app_id === adminApp._app_id && meta?._env === adminApp._env) return;
  throw whForbidden("Operation is outside the local bootstrap allowlist");
}

const node = new XNode();
let systemApps;
let router;
let echo;
let gateway;

async function closeViewerGateway() {
  if (!gateway) return;
  for (const client of gateway.clients) client.terminate();
  await new Promise((done) => gateway.close(done));
}

async function stop() {
  const results = await Promise.allSettled([closeViewerGateway(), echo?.stop()]);
  results.push(...await Promise.allSettled([router?.stop()]));
  try {
    await node.stop();
    if (systemApps) await rm(systemApps, { recursive: true, force: true });
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}

try {
  // XNode takes one system-app root. Assemble the declared plugin apps there.
  systemApps = await mkdtemp(join(workFolder, ".system-xapps-"));
  await cp(new URL("../plugins/bootstrap/xvm/xnet-node/", import.meta.url), join(systemApps, app._app_id), { recursive: true });
  await cp(new URL("../plugins/router/xvm/xnet-admin/", import.meta.url), join(systemApps, adminApp._app_id), { recursive: true });
  if (process.env.XNET_ROUTER_CONFIG) {
    router = await createRouter({
      configPath: resolve(process.env.XNET_ROUTER_CONFIG),
      port: Number(process.env.XNET_ROUTER_PORT ?? 3031),
      workFolder,
    });
  }
  if (process.env.XNET_ECHO_CONFIG) {
    echo = await createEcho({ configPath: resolve(process.env.XNET_ECHO_CONFIG), router, workFolder });
    node._web_server.protectOAuthMCP(echo.path);
  }
  await node.start({
    _work_folder: workFolder,
    _system_xapps_path: systemApps,
    _host: host,
    _port: port,
    _web_settings: { "enable-ssl": false, "enable-wormhole": false },
    _xdb: { _type: "fs" },
    _modules: [...(router?.modules ?? []), new XNetAdminModule(() => router?.snapshot()), ...(echo ? [echo.module] : [])],
    _routes: echo ? [echo.routes] : [],
  });

  const server = node._web_server._web_server;
  const address = server?.address();
  if (!server || typeof address !== "object" || address?.address !== host) {
    throw new Error("XNode did not bind to the local bootstrap address.");
  }
  adminOrigins.add(`http://${host}:${address.port}`);
  adminOrigins.add(`http://localhost:${address.port}`);

  gateway = createWormholesWSServer(server, {
    _path: "/wh/v2",
    _node: app._app_id,
    _caps: ["reqres"],
    _require_auth: false,
    _authorize_req: authorizeRequest,
    _max_payload_bytes: 1024 * 1024,
  });
  if (router) {
    const url = await router.start();
    console.log(`[xnet-node] Router ready at ${url}`);
    if (echo) {
      await echo.start(url);
      console.log(`[xnet-node] Echo MCP ready at http://${host}:${address.port}/xnet-mcp`);
    }
  }
  console.log(`[xnet-node] Local Wormholes allowlist active without login. Viewer ready at http://${host}:${address.port}/index.html`);
} catch (error) {
  await stop();
  throw error;
}

function onSignal() {
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  void stop();
}

process.once("SIGINT", onSignal);
process.once("SIGTERM", onSignal);
