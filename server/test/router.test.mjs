import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import Database from "better-sqlite3";

import { config, openAdmin, startRouter } from "./router-harness.mjs";

const execute = promisify(execFile);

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
