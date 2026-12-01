import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const config = fileURLToPath(new URL("./agents/config.json", import.meta.url));
const entrypoint = fileURLToPath(new URL("../main.mjs", import.meta.url));

export async function startRouter(t, workFolder, overrides = {}) {
  const child = spawn(process.execPath, [entrypoint], {
    env: { ...process.env, PORT: "0", XNET_ROUTER_PORT: "0", XNET_WORK_FOLDER: workFolder, XNET_ROUTER_CONFIG: config, ...overrides },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  let stopping;
  function stop() {
    if (!stopping) {
      child.kill("SIGTERM");
      stopping = exited.then(([code]) => assert.equal(code, 0));
    }
    return stopping;
  }
  t.after(stop);

  const lines = createInterface({ input: child.stdout });
  let url;
  for await (const line of lines) {
    const router = line.match(/Router ready at (ws:\/\/127\.0\.0\.1:\d+\/wh\/v2)$/);
    if (router) url = router[1];
    const viewer = line.match(/Viewer ready at (http:\/\/127\.0\.0\.1:\d+)\/index\.html$/);
    if (url && viewer) return { url, viewerOrigin: viewer[1], stop };
  }
  throw new Error("XNet Router did not report its loopback listener");
}

export async function openAdmin(t, viewerOrigin) {
  const socket = new WebSocket(`${viewerOrigin.replace("http:", "ws:")}/wh/v2`);
  t.after(() => socket.close());
  async function nextFrame(match) {
    for await (const [event] of on(socket, "message", { signal: AbortSignal.timeout(5000) })) {
      const frame = JSON.parse(event.data);
      if (match(frame)) return frame;
    }
  }

  assert.equal((await nextFrame((frame) => frame._kind === "HELLO"))._v, 2);
  async function request(_module, _op, _params = {}) {
    const id = randomUUID();
    const reply = nextFrame((frame) => frame._kind === "RES" && frame._rid === id);
    socket.send(JSON.stringify({ _v: 2, _kind: "REQ", _id: id, _payload: { _module, _op, _params } }));
    return (await reply)._payload;
  }

  const app = { _app_id: "xnet-admin", _env: "default" };
  assert.equal((await request("xnet-admin", "get-snapshot"))._ok, false);
  const view = await request("server-xvm", "get-view", { ...app, _view_id: "xnet-admin-home" });
  assert.equal(view._result._view._type, "view");
  assert.equal((await request("server-xvm", "subscribe", app))._ok, true);
  assert.equal((await request("xnet-admin", "set-state"))._result._code, "E_WH_FORBIDDEN");

  return {
    async snapshot() {
      const response = await request("xnet-admin", "get-snapshot");
      assert.equal(response._ok, true);
      return response._result;
    },
    changed: () => nextFrame((frame) => frame._kind === "EVT" && frame._payload._name === "xnet-admin.changed"),
  };
}
