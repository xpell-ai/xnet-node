import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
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
  for await (const line of lines) {
    const ready = line.match(/Router ready at (ws:\/\/127\.0\.0\.1:\d+\/wh\/v2)$/);
    if (ready) return { url: ready[1], stop };
  }
  throw new Error("XNet Router did not report its loopback listener");
}

test("synthetic CLI agents exchange messages and the Router retains their ACKs after restart", { timeout: 30_000 }, async (t) => {
  const workFolder = await mkdtemp(join(tmpdir(), "xnet-router-"));
  let router;
  try {
    router = await startRouter(t, workFolder);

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

    const sent = await agent("agent-a", ["send", "first-message", "Hello from Agent A"]);
    const messageId = sent.match(/accepted ([0-9a-f-]+) durably_accepted/)?.[1];
    assert.ok(messageId, sent);
    assert.match(await agent("agent-a", ["status", messageId]), new RegExp(`queued ${messageId}`));

    const received = await agent("agent-b", ["receive"]);
    assert.match(received, new RegExp(`received ${messageId} "Hello from Agent A"`));
    const receiptId = received.match(new RegExp(`acknowledged ${messageId} receipt ([0-9a-f-]+)`))?.[1];
    assert.ok(receiptId, received);
    assert.match(await agent("agent-a", ["status", messageId]), new RegExp(`processed ${messageId} receipt ${receiptId}`));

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
