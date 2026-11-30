import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { sign_jwt } from "@xpell/node";

import { writeEchoFixture } from "./agents/echo-fixture.mjs";
import { openAdmin, startRouter } from "./router-harness.mjs";

const execute = promisify(execFile);
const agentPath = (name) => fileURLToPath(new URL(`./agents/${name}.mjs`, import.meta.url));
const testIssuer = "https://xnet-development.example";
const testClient = "https://chatgpt.example/oauth/client.json";
const message = "Local Echo to Agent A";
const replyText = "Hello Echo, Agent A processed your message.";
const allTools = [
  "echo_ack_processed", "echo_claim_inbox", "echo_delivery_status",
  "echo_list_agents", "echo_read_inbox", "echo_send",
];

test("Echo XMCP isolates identity and prepares owner Actions for the durable CLI round trip", { timeout: 35_000 }, async (t) => {
  const workFolder = await mkdtemp(join(tmpdir(), "xnet-echo-"));
  let router;
  try {
    const { profile, profilePath, routerPath } = await writeEchoFixture(workFolder, testIssuer, testClient);
    const jwtSecret = randomBytes(32).toString("hex");
    const operatorToken = randomBytes(32).toString("hex");
    const env = {
      XNET_ROUTER_CONFIG: routerPath, XNET_ECHO_CONFIG: profilePath,
      XNET_ECHO_OPERATOR_TOKEN: operatorToken, XAUTH_JWT_SECRET: jwtSecret,
    };
    function bearer(overrides = {}, issuer = testIssuer) {
      return sign_jwt({
        _user_id: profile._user_id, _account_id: profile._account_id, _clearance_level: 0,
        _auth_type: "jwt", _token_purpose: "mcp", _audience: "mcp",
        sub: profile._user_id, aud: profile._resource_url, resource: profile._resource_url,
        scope: "xpell:read xpell:write", client_id: testClient, ...overrides,
      }, { _secret: jwtSecret, _issuer: issuer, _expires_in: "5m" });
    }
    const token = bearer();
    router = await startRouter(t, workFolder, env);
    const admin = await openAdmin(t, router.viewerOrigin);
    let rpcId = 0;

    async function rpc(method, params, access = token) {
      const resp = await fetch(`${router.viewerOrigin}/xnet-mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json", Accept: "application/json, text/event-stream",
          ...(access && { Authorization: `Bearer ${access}` }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
      });
      const body = await resp.text();
      if (!resp.ok) return { status: resp.status, challenge: resp.headers.get("www-authenticate") };
      const frame = JSON.parse(body.match(/^data:\s*(.*)$/m)?.[1] ?? body);
      return frame.result ?? frame;
    }
    const callResult = (name, args = {}, access) => rpc("tools/call", { name, arguments: args }, access);
    const call = async (name, args, access) => {
      const result = await callResult(name, args, access);
      assert.ok(result.structuredContent && !result.isError, JSON.stringify(result));
      return result.structuredContent;
    };
    async function owner(id, body, access = operatorToken) {
      const response = await fetch(`${router.viewerOrigin}/xnet-mcp-actions/${id}${body ? "/confirm" : ""}`, {
        method: body ? "POST" : "GET",
        headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
        ...(body && { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: response.ok ? await response.json() : await response.text() };
    }
    async function approve(proposal, operation, checkTerms) {
      assert.equal(proposal._status, "pending", JSON.stringify(proposal));
      const inspection = await owner(proposal.action_id);
      assert.equal(inspection.status, 200);
      assert.equal(inspection.body.status, "pending");
      assert.equal(inspection.body.operation, operation);
      checkTerms?.(inspection.body.terms);
      const result = await owner(proposal.action_id, { approval: inspection.body.approval });
      assert.equal(result.status, 200, JSON.stringify(result));
      assert.equal(result.body.status, "executed");
      assert.equal((await owner(proposal.action_id, { approval: inspection.body.approval })).status, 409);
      return result.body.result;
    }

    const metadata = await fetch(`${router.viewerOrigin}/.well-known/oauth-protected-resource/xnet-mcp`).then((r) => r.json());
    assert.equal(metadata.resource, profile._resource_url);
    assert.deepEqual(metadata.authorization_servers, [testIssuer]);
    const issuerMetadata = await fetch(`${router.viewerOrigin}/.well-known/oauth-authorization-server`).then((r) => r.json());
    assert.equal(issuerMetadata.issuer, testIssuer);
    assert.equal(issuerMetadata.client_id_metadata_document_supported, true);
    assert.deepEqual(issuerMetadata.code_challenge_methods_supported, ["S256"]);
    const unauthenticated = await rpc("tools/list", {}, "");
    assert.equal(unauthenticated.status, 401);
    assert.match(unauthenticated.challenge, /oauth-protected-resource\/xnet-mcp/);
    assert.equal((await rpc("tools/list", {}, bearer({}, "https://wrong-issuer.example"))).status, 401);
    assert.equal((await rpc("tools/list", {}, bearer({ resource: "https://wrong-resource.example" }))).status, 401);
    assert.deepEqual((await rpc("tools/list", {})).tools.map(({ name }) => name).sort(), allTools);
    for (const claims of [
      { _user_id: "someone-else" }, { _account_id: "other-account" },
      { client_id: "https://other-client.example/client.json" }, { _clearance_level: 100 },
    ]) {
      const other = bearer(claims);
      assert.deepEqual((await rpc("tools/list", {}, other)).tools, []);
      const denied = await callResult("echo_list_agents", {}, other);
      assert.ok(denied.isError || denied.error, JSON.stringify(denied));
    }
    assert.deepEqual((await rpc("tools/list", {}, bearer({ scope: "xpell:read" }))).tools
      .map(({ name }) => name).sort(), ["echo_delivery_status", "echo_list_agents", "echo_read_inbox"]);
    assert.deepEqual(await call("echo_list_agents"), { agents: ["agent-a"] });
    assert.deepEqual(await call("echo_read_inbox"), { messages: [] });
    assert.equal((await callResult("echo_send", { recipient: "agent-b", text: message })).isError, true);

    const send = await call("echo_send", { recipient: "agent-a", text: message });
    assert.deepEqual((await admin.snapshot())._messages, []);
    assert.equal((await owner(send.action_id, { approval: "wrong" })).status, 409);
    assert.equal((await owner(send.action_id, { approval: "wrong" }, token)).status, 403);
    const sent = await approve(send, "send", (terms) => assert.deepEqual(terms, { recipient: "agent-a", text: message }));

    const agentEnv = {
      ...process.env, XNET_ROUTER_URL: router.url, XNET_AGENT_CONFIG: routerPath,
      XNET_AGENT_LEDGER: join(workFolder, "agent-a.sqlite"),
    };
    delete agentEnv.XNET_AGENT_TOKEN;
    const { stdout } = await execute(process.execPath, [agentPath("agent-a"), "receive-reply"], { env: agentEnv, timeout: 12_000 });
    const receipt = stdout.match(new RegExp(`acknowledged ${sent.message_id} receipt ([0-9a-f-]+)`))?.[1];
    assert.ok(receipt, stdout);
    const replyId = stdout.match(/accepted ([0-9a-f-]+) durably_accepted/)?.[1];
    assert.ok(replyId, stdout);

    const claim = await call("echo_claim_inbox");
    assert.deepEqual(await call("echo_read_inbox"), { messages: [] });
    assert.equal((await call("echo_delivery_status", { message_id: replyId })).delivery_state, "queued");
    assert.equal((await approve(claim, "claim-inbox")).message_id, replyId);
    assert.deepEqual(await call("echo_read_inbox"), { messages: [{ message_id: replyId, sender: "agent-a", text: replyText }] });

    const ack = await call("echo_ack_processed", { message_id: replyId });
    assert.equal((await call("echo_delivery_status", { message_id: replyId })).delivery_state, "dispatched");
    const processed = await approve(ack, "ack-processed", (terms) => assert.equal(terms.message_id, replyId));
    assert.equal(processed.delivery_state, "processed");
    assert.ok(processed.receipt_id);
    assert.deepEqual(await call("echo_read_inbox"), { messages: [] });

    const snapshot = await admin.snapshot();
    assert.ok(snapshot._agents.some(({ _name }) => _name === "echo"));
    assert.equal(snapshot._messages.length, 2);
    for (const [id, expectedReceipt] of [[sent.message_id, receipt], [replyId, processed.receipt_id]]) {
      const row = snapshot._messages.find(({ _message_id }) => _message_id === id);
      assert.equal(row._state, "processed");
      assert.equal(row._receipt_id, expectedReceipt);
    }
    assert.doesNotMatch(JSON.stringify(snapshot), /Local Echo to Agent A|Hello Echo, Agent A processed your message/);

    const { stdout: unrelated } = await execute(process.execPath, [agentPath("agent-b"), "send", "unrelated", "Agent B-only message"],
      { env: agentEnv, timeout: 6_000 });
    const unrelatedId = unrelated.match(/accepted ([0-9a-f-]+) durably_accepted/)?.[1];
    assert.ok(unrelatedId, unrelated);
    assert.equal((await callResult("echo_delivery_status", { message_id: unrelatedId })).isError, true);

    await router.stop();
    router = await startRouter(t, workFolder, env);
    assert.deepEqual(await call("echo_delivery_status", { message_id: sent.message_id }),
      { message_id: sent.message_id, delivery_state: "processed", receipt_id: receipt });
    assert.deepEqual(await call("echo_delivery_status", { message_id: replyId }), processed);
  } finally {
    try {
      await router?.stop();
    } finally {
      await rm(workFolder, { recursive: true, force: true });
    }
  }
});
