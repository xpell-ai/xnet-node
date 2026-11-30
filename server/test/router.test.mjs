import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import Database from "better-sqlite3";

const execute = promisify(execFile);
const config = fileURLToPath(new URL("./agents/config.json", import.meta.url));
const entrypoint = fileURLToPath(new URL("../main.mjs", import.meta.url));

async function startRouter(t, workFolder) {
  const child = spawn(process.execPath, [entrypoint], {
    env: { ...process.env, PORT: "0", XNET_ROUTER_PORT: "0", XNET_WORK_FOLDER: workFolder, XNET_ROUTER_CONFIG: config },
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

async function openAdmin(t, viewerOrigin) {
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

test("synthetic CLI agents exchange messages and the Router retains their ACKs after restart", { timeout: 30_000 }, async (t) => {
  const workFolder = await mkdtemp(join(tmpdir(), "xnet-router-"));
  let router;
  try {
    router = await startRouter(t, workFolder);
    const admin = await openAdmin(t, router.viewerOrigin);
    const initial = await admin.snapshot();
    assert.equal(initial._router._status, "ready");
    assert.deepEqual(initial._agents.map((entry) => [entry._name, entry._connection_state]), [
      ["agent-a", "Offline"], ["agent-b", "Offline"],
    ]);
    assert.deepEqual(initial._messages, []);

    async function agent(name, args, token) {
      const script = fileURLToPath(new URL(`./agents/${name}.mjs`, import.meta.url));
      const env = {
        ...process.env,
        XNET_ROUTER_URL: router.url,
        XNET_AGENT_CONFIG: config,
        XNET_AGENT_LEDGER: join(workFolder, `${name}.sqlite`),
      };
      delete env.XNET_AGENT_TOKEN;
      if (token) env.XNET_AGENT_TOKEN = token;
      const { stdout } = await execute(process.execPath, [script, ...args], { env, timeout: 12_000 });
      return stdout;
    }

    await assert.rejects(agent("agent-a", ["connect"], "invalid-synthetic-token"), /Authentication failed/);
    assert.match(await agent("agent-a", ["connect"]), /\[agent-a\] authenticated/);

    const [sent] = await Promise.all([agent("agent-a", ["send", "first-message", "Hello from Agent A"]), admin.changed()]);
    const messageId = sent.match(/accepted ([0-9a-f-]+) durably_accepted/)?.[1];
    assert.ok(messageId, sent);
    assert.match(await agent("agent-a", ["status", messageId]), new RegExp(`queued ${messageId}`));
    const queued = (await admin.snapshot())._messages.find((entry) => entry._message_id === messageId);
    assert.equal(queued._state, "queued");
    assert.equal(queued._receipt_id, null);

    const [received] = await Promise.all([agent("agent-b", ["receive"]), admin.changed()]);
    assert.match(received, new RegExp(`received ${messageId} "Hello from Agent A"`));
    const receiptId = received.match(new RegExp(`acknowledged ${messageId} receipt ([0-9a-f-]+)`))?.[1];
    assert.ok(receiptId, received);
    assert.match(await agent("agent-a", ["status", messageId]), new RegExp(`processed ${messageId} receipt ${receiptId}`));
    const processed = (await admin.snapshot())._messages.find((entry) => entry._message_id === messageId);
    assert.equal(processed._state, "processed");
    assert.equal(processed._receipt_id, receiptId);
    assert.ok(processed._acknowledged_at > 0);

    const reply = await agent("agent-b", ["send", "reply-message", "Hello from Agent B"]);
    const replyId = reply.match(/accepted ([0-9a-f-]+) durably_accepted/)?.[1];
    assert.ok(replyId, reply);
    const replyReceived = await agent("agent-a", ["receive"]);
    assert.match(replyReceived, new RegExp(`received ${replyId} "Hello from Agent B"`));
    assert.match(replyReceived, new RegExp(`acknowledged ${replyId} receipt [0-9a-f-]+`));

    await router.stop();
    router = await startRouter(t, workFolder);
    assert.match(await agent("agent-a", ["status", messageId]), new RegExp(`processed ${messageId} receipt ${receiptId}`));
    assert.match(await agent("agent-b", ["status", replyId]), new RegExp(`processed ${replyId} receipt [0-9a-f-]+`));
    const repeated = await agent("agent-a", ["send", "first-message", "Hello from Agent A"]);
    assert.match(repeated, new RegExp(`accepted ${messageId} durably_accepted \\(duplicate\\)`));

    const ledger = new Database(join(workFolder, "agent-b.sqlite"), { readonly: true, fileMustExist: true });
    try {
      assert.deepEqual(ledger.prepare("SELECT message_id, receipt_id, text FROM processed_message").all(), [{
        message_id: messageId, receipt_id: receiptId, text: "Hello from Agent A",
      }]);
    } finally {
      ledger.close();
    }
  } finally {
    try {
      await router?.stop();
    } finally {
      await rm(workFolder, { recursive: true, force: true });
    }
  }
});
