import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("full XNode serves the Viewer and applies the Wormholes v2 allowlist", { timeout: 20_000 }, async (t) => {
  const workFolder = await mkdtemp(join(tmpdir(), "xnet-node-"));
  const entrypoint = fileURLToPath(new URL("../main.mjs", import.meta.url));
  const child = spawn(process.execPath, [entrypoint], {
    env: { ...process.env, PORT: "0", XNET_WORK_FOLDER: workFolder, XNET_ROUTER_CONFIG: "", XNET_ECHO_CONFIG: "" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  t.after(async () => {
    child.kill("SIGTERM");
    const [code] = await exited;
    await rm(workFolder, { recursive: true, force: true });
    assert.equal(code, 0);
  });

  let viewerUrl;
  for await (const line of lines) {
    const match = line.match(/Viewer ready at (http:\/\/127\.0\.0\.1:\d+\/index\.html)$/);
    if (!match) continue;
    viewerUrl = match[1];
    break;
  }
  assert.ok(viewerUrl, "XNode did not report the Viewer URL");
  const response = await fetch(viewerUrl, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<title>XNet Node<\/title>/);

  const origin = new URL(viewerUrl).origin;
  const rootOAuth = await fetch(origin + "/.well-known/oauth-authorization-server");
  assert.equal(rootOAuth.status, 200);
  const metadata = await rootOAuth.json();
  assert.equal(metadata.issuer, origin);
  assert.equal(metadata.authorization_endpoint, origin + "/oauth/authorize");
  assert.equal(metadata.token_endpoint, origin + "/oauth/token");

  const websocketUrl = new URL("/wh/v2", viewerUrl);
  websocketUrl.protocol = "ws:";
  const socket = new WebSocket(websocketUrl);
  t.after(() => socket.close());
  const readFrame = async () => {
    const [event] = await once(socket, "message", { signal: AbortSignal.timeout(5000) });
    return JSON.parse(event.data);
  };
  const hello = await readFrame();
  assert.equal(hello._kind, "HELLO");
  assert.equal(hello._v, 2);

  async function request(payload) {
    const id = randomUUID();
    const nextFrame = readFrame();
    socket.send(JSON.stringify({ _v: 2, _kind: "REQ", _id: id, _payload: payload }));
    const reply = await nextFrame;
    assert.equal(reply._v, 2);
    assert.equal(reply._kind, "RES");
    assert.equal(reply._rid, id);
    return reply._payload;
  }

  const ping = await request({ _module: "ping", _op: "ping" });
  assert.equal(ping._ok, true);
  assert.equal(ping._result._reply, "pong");

  const app = await request({
    _module: "server-xvm", _op: "get-app", _params: { _app_id: "xnet-node", _env: "default" },
  });
  assert.equal(app._ok, true);
  assert.ok(app._result._view_ids.includes("home"));

  for (const payload of [
    { _module: "server-xvm", _op: "get-app", _params: { _app_id: "another-app", _env: "default" } },
    { _module: "server-xvm", _op: "list-apps" },
    { _module: "ping", _op: "ping", extra: true },
  ]) {
    const denied = await request(payload);
    assert.equal(denied._ok, false);
    assert.equal(denied._result._code, "E_WH_FORBIDDEN");
  }
});
