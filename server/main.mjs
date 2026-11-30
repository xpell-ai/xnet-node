import { access, cp, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { XNode, createWormholesWSServer, whForbidden } from "@xpell/node";

import app from "../plugins/bootstrap/xvm/xnet-node/app.json" with { type: "json" };
import { createRouter } from "../plugins/router/server/router.mjs";

const host = "127.0.0.1";
const port = Number(process.env.PORT ?? 3030);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error("PORT must be an integer from 0 to 65535.");
}
const workFolder = resolve(process.env.XNET_WORK_FOLDER ?? fileURLToPath(new URL("./work/", import.meta.url)));
const viewer = fileURLToPath(new URL("../client/dist/", import.meta.url));
const systemApps = fileURLToPath(new URL("../plugins/bootstrap/xvm/", import.meta.url));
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

function authorizeRequest(command) {
  if (!Object.keys(command).every((field) => requestFields.has(field))) {
    throw whForbidden("Unexpected command field in the local bootstrap");
  }
  const { _module, _op, _params } = command;
  if (_module === "ping" && _op === "ping") return;
  if (_module === "server-xvm" && xvmOps.has(_op)
    && _params?._app_id === app._app_id && _params?._env === app._env) return;
  throw whForbidden("Operation is outside the local bootstrap allowlist");
}

const node = new XNode();
const router = process.env.XNET_ROUTER_CONFIG ? await createRouter({
  configPath: resolve(process.env.XNET_ROUTER_CONFIG),
  port: Number(process.env.XNET_ROUTER_PORT ?? 3031),
  workFolder,
}) : undefined;
let gateway;

async function closeViewerGateway() {
  if (!gateway) return;
  for (const client of gateway.clients) client.terminate();
  await new Promise((done) => gateway.close(done));
}

async function stop() {
  const results = await Promise.allSettled([closeViewerGateway(), router?.stop()]);
  try {
    await node.stop();
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}

try {
  await node.start({
    _work_folder: workFolder,
    _system_xapps_path: systemApps,
    _host: host,
    _port: port,
    _web_settings: { "enable-ssl": false, "enable-wormhole": false },
    _xdb: { _type: "fs" },
    _modules: router?.modules,
  });

  const server = node._web_server._web_server;
  const address = server?.address();
  if (!server || typeof address !== "object" || address?.address !== host) {
    throw new Error("XNode did not bind to the local bootstrap address.");
  }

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
