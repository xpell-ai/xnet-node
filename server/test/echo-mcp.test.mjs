import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { sign_jwt, verify_jwt } from "@xpell/node";

import { writeEchoFixture } from "./agents/echo-fixture.mjs";
import { openAdmin, startRouter } from "./router-harness.mjs";

const execute = promisify(execFile);
const agentPath = (name) => fileURLToPath(new URL(`./agents/${name}.mjs`, import.meta.url));
const message = "Local Echo to Agent A";
const replyText = "Hello Echo, Agent A processed your message.";
const allTools = [
  "echo_ack_processed", "echo_claim_inbox", "echo_delivery_status",
  "echo_list_agents", "echo_read_inbox", "echo_send",
];

async function openClientMetadata(t) {
  const server = createServer((req, res) => {
    if (req.url !== "/client.json") return res.writeHead(404).end();
    const base = `http://127.0.0.1:${server.address().port}`;
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      client_id: base + "/client.json", client_name: "Synthetic Echo client",
      redirect_uris: [base + "/callback"], token_endpoint_auth_methods_supported: ["none"],
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((done) => server.close(done)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("Echo XMCP isolates identity and prepares owner Actions for the durable CLI round trip", { timeout: 35_000 }, async (t) => {
  const workFolder = await mkdtemp(join(tmpdir(), "xnet-echo-"));
  let router;
  try {
    const testOrigin = await openClientMetadata(t);
    const testClient = testOrigin + "/client.json";
    const password = randomBytes(32).toString("hex");
    const { profile, profilePath, routerPath } = await writeEchoFixture(workFolder, testOrigin, testClient, password);
    const testIssuer = profile._issuer_url;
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
    router = await startRouter(t, workFolder, env);
    const admin = await openAdmin(t, router.viewerOrigin);
    const forwarded = { "X-Forwarded-Host": new URL(testOrigin).host, "X-Forwarded-Proto": "http" };
    const browserHeaders = { ...forwarded, Origin: testOrigin };
    const oauthPath = "/xnet/oauth";
    const metadataPath = "/.well-known/oauth-authorization-server/xnet";
    const publicPaths = [
      ["GET", metadataPath],
      ["GET", "/.well-known/oauth-protected-resource/xnet-mcp"],
      ["GET", oauthPath + "/authorize"],
      ["POST", oauthPath + "/login"],
      ["POST", oauthPath + "/authorize/consent"],
      ["POST", oauthPath + "/token"],
      ["POST", oauthPath + "/revoke"],
      ["POST", "/xnet-mcp"],
    ];
    for (const [method, requestPath] of publicPaths) {
      const wrongMethod = method === "GET" ? "POST" : "GET";
      assert.equal((await fetch(router.viewerOrigin + requestPath, { method: wrongMethod, headers: forwarded })).status, 404);
      assert.equal((await fetch(router.viewerOrigin + requestPath + "/", { method, headers: forwarded })).status, 404);
      assert.equal((await fetch(router.viewerOrigin + requestPath.toUpperCase(), { method, headers: forwarded })).status, 404);
      if ([metadataPath, oauthPath + "/authorize", oauthPath + "/login", oauthPath + "/authorize/consent",
        oauthPath + "/token", oauthPath + "/revoke"].includes(requestPath)) {
        assert.equal((await fetch(router.viewerOrigin + requestPath.replace("/xnet", ""), { method, headers: forwarded })).status, 404);
      }
    }

    let pulseCookie;
    async function getGrant(scope, { wrongPassword = false, wrongVerifier = false } = {}) {
      const verifier = randomBytes(32).toString("base64url");
      const redirect = testOrigin + "/callback";
      const state = randomBytes(16).toString("hex");
      const args = new URLSearchParams({
        response_type: "code", client_id: testClient, redirect_uri: redirect,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256", resource: profile._resource_url, scope, state,
      });
      const authorize = await fetch(`${router.viewerOrigin}${oauthPath}/authorize?${args}`, {
        headers: { ...forwarded, ...(pulseCookie && { Cookie: pulseCookie }) },
      });
      assert.equal(authorize.status, 200);
      const loginPage = await authorize.text();
      assert.ok(loginPage.includes(`action="${oauthPath}/login"`));
      const requestId = loginPage.match(/name="request_id" value="([^"]+)"/)?.[1];
      assert.ok(requestId);
      const login = (headers) => fetch(`${router.viewerOrigin}${oauthPath}/login`, {
        method: "POST", headers,
        body: new URLSearchParams({
          request_id: requestId, email: profile._login_email,
          password: wrongPassword ? "synthetic-wrong-password" : password,
        }),
      });
      if (wrongPassword) assert.equal((await login({ ...forwarded, Origin: testIssuer })).status, 403);
      const signedIn = await login({ ...browserHeaders, "X-Forwarded-Proto": "https" });
      if (wrongPassword) {
        assert.equal(signedIn.status, 400);
        assert.equal(signedIn.headers.get("set-cookie"), null);
        return;
      }
      assert.equal(signedIn.status, 200);
      const consentPage = await signedIn.text();
      assert.match(consentPage, /synthetic-echo-operator/);
      assert.ok(consentPage.includes(`action="${oauthPath}/authorize/consent"`));
      const [cookie, ...attributes] = signedIn.headers.get("set-cookie").split(";").map((entry) => entry.trim());
      assert.ok(cookie.startsWith("xnet_oauth_session="));
      for (const attribute of [`Path=${oauthPath}`, "HttpOnly", "Secure", "SameSite=Lax"]) assert.ok(attributes.includes(attribute));
      assert.ok(!attributes.some((entry) => entry.startsWith("Domain=")));
      // Even an otherwise valid session token under Pulse's cookie name is ignored.
      pulseCookie = cookie.replace("xnet_oauth_session=", "xauth_session=");
      const submitConsent = (headers) => fetch(`${router.viewerOrigin}${oauthPath}/authorize/consent`, {
        method: "POST", headers, redirect: "manual",
        body: new URLSearchParams({ request_id: requestId, action: "authorize" }),
      });
      assert.equal((await submitConsent({ ...forwarded, Origin: testIssuer, Cookie: cookie })).status, 403);
      const rootCookieOnly = await submitConsent({ ...browserHeaders, Cookie: pulseCookie });
      assert.equal(rootCookieOnly.status, 200);
      assert.ok((await rootCookieOnly.text()).includes(`action="${oauthPath}/login"`));
      if (wrongVerifier) {
        const invalidCookie = await submitConsent({ ...browserHeaders, Cookie: `${pulseCookie}; ${cookie}invalid` });
        assert.equal(invalidCookie.status, 200);
        assert.match(invalidCookie.headers.get("set-cookie"), /^xnet_oauth_session=; Path=\/xnet\/oauth;/);
      }
      const consent = await submitConsent({ ...browserHeaders, Cookie: `${pulseCookie}; ${cookie}` });
      assert.equal(consent.status, 302);
      const location = new URL(consent.headers.get("location"));
      assert.equal(location.searchParams.get("state"), state);
      assert.equal(location.searchParams.get("iss"), testIssuer);
      const exchange = (codeVerifier) => fetch(`${router.viewerOrigin}${oauthPath}/token`, {
        method: "POST", headers: forwarded,
        body: new URLSearchParams({
          grant_type: "authorization_code", code: location.searchParams.get("code"),
          client_id: testClient, redirect_uri: redirect, resource: profile._resource_url, code_verifier: codeVerifier,
        }),
      });
      if (wrongVerifier) {
        const rejected = await exchange("A".repeat(43));
        assert.equal(rejected.status, 400);
        assert.match((await rejected.json()).error_description, /PKCE verification failed/);
        assert.equal((await exchange(verifier)).status, 400);
        return;
      }
      const tokens = await exchange(verifier);
      assert.equal(tokens.status, 200);
      const result = await tokens.json();
      const verified = verify_jwt(result.access_token, { _secret: jwtSecret, _issuer: testIssuer });
      assert.equal(verified._clearance_level, 0);
      assert.equal(verified._user_id, profile._user_id);
      assert.equal(verified._account_id, profile._account_id);
      assert.ok(verified.grant_id && verified.family_id);
      return result;
    }
    await getGrant("xpell:read xpell:write", { wrongPassword: true });
    await getGrant("xpell:read xpell:write", { wrongVerifier: true });
    const live = await getGrant("xpell:read xpell:write");
    const token = live.access_token;
    let rpcId = 0;

    async function rpc(method, params, access = token) {
      const resp = await fetch(`${router.viewerOrigin}/xnet-mcp`, {
        method: "POST",
        headers: {
          ...forwarded, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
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
    const issuerMetadata = await fetch(router.viewerOrigin + metadataPath).then((r) => r.json());
    assert.equal(issuerMetadata.issuer, testIssuer);
    assert.equal(issuerMetadata.authorization_endpoint, testOrigin + oauthPath + "/authorize");
    assert.equal(issuerMetadata.token_endpoint, testOrigin + oauthPath + "/token");
    assert.equal(issuerMetadata.revocation_endpoint, testOrigin + oauthPath + "/revoke");
    assert.equal(issuerMetadata.client_id_metadata_document_supported, true);
    assert.deepEqual(issuerMetadata.code_challenge_methods_supported, ["S256"]);
    const unauthenticated = await rpc("tools/list", {}, "");
    assert.equal(unauthenticated.status, 401);
    assert.match(unauthenticated.challenge, /oauth-protected-resource\/xnet-mcp/);
    assert.equal((await rpc("tools/list", {}, bearer({}, "https://wrong-issuer.example"))).status, 401);
    assert.equal((await rpc("tools/list", {}, bearer({ resource: "https://wrong-resource.example" }))).status, 401);
    const listed = (await rpc("tools/list", {})).tools;
    assert.deepEqual(listed.filter(({ _meta }) => !_meta?.ui?.visibility).map(({ name }) => name).sort(), allTools);
    const appOnly = listed.filter(({ _meta }) => _meta?.ui?.visibility?.join() === "app");
    assert.deepEqual(appOnly.map(({ name }) => name).sort(), ["echo_cancel_action", "echo_confirm_action"]);
    const cardUri = listed.find(({ name }) => name === "echo_send")._meta.ui.resourceUri;
    assert.equal(cardUri, "ui://xnet-echo/action.html");
    const card = await rpc("resources/read", { uri: cardUri });
    assert.equal(card.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.match(card.contents[0].text, /Review Echo Action/);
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
    assert.ok((await rpc("resources/read", { uri: cardUri }, bearer({ scope: "xpell:read" }))).error);
    assert.deepEqual(await call("echo_list_agents"), { agents: ["agent-a"] });
    assert.deepEqual(await call("echo_read_inbox"), { messages: [] });
    assert.equal((await callResult("echo_send", { recipient: "agent-b", text: message })).isError, true);
    // A correctly signed token still requires an active XAuth grant for a write.
    assert.equal((await callResult("echo_send", { recipient: "agent-a", text: message }, bearer())).isError, true);

    const other = await getGrant("xpell:read xpell:write");
    const cancelled = await call("echo_send", { recipient: "agent-a", text: "Cancel this message" });
    assert.equal((await callResult("echo_confirm_action", { action_id: cancelled.action_id }, other.access_token)).isError, true);
    assert.ok((await callResult("echo_confirm_action", { action_id: cancelled.action_id },
      bearer({ scope: "xpell:read" }))).error);
    assert.equal((await call("echo_cancel_action", { action_id: cancelled.action_id })).status, "cancelled");
    assert.equal((await callResult("echo_confirm_action", { action_id: cancelled.action_id })).isError, true);
    const revoked = await call("echo_send", { recipient: "agent-a", text: "Revoked proposal" }, other.access_token);
    const refresh = await fetch(`${router.viewerOrigin}${oauthPath}/token`, {
      method: "POST", headers: forwarded, body: new URLSearchParams({
        grant_type: "refresh_token", refresh_token: other.refresh_token,
        client_id: testClient, resource: profile._resource_url,
      }),
    });
    assert.equal(refresh.status, 200);
    const renewed = await refresh.json();
    const renewedClaims = verify_jwt(renewed.access_token, { _secret: jwtSecret, _issuer: testIssuer });
    assert.equal(renewedClaims.resource, profile._resource_url);
    assert.equal(renewedClaims._clearance_level, 0);
    assert.equal((await fetch(`${router.viewerOrigin}${oauthPath}/revoke`, {
      method: "POST", headers: forwarded, body: new URLSearchParams({
        token: renewed.refresh_token, client_id: testClient, resource: profile._resource_url,
      }),
    })).status, 200);
    assert.equal((await callResult("echo_confirm_action", { action_id: revoked.action_id }, other.access_token)).isError, true);
    assert.equal((await callResult("echo_send", { recipient: "agent-a", text: message }, other.access_token)).isError, true);

    const send = await call("echo_send", { recipient: "agent-a", text: message });
    assert.deepEqual((await admin.snapshot())._messages, []);
    assert.equal((await owner(send.action_id, { approval: "wrong" })).status, 409);
    assert.equal((await owner(send.action_id, { approval: "wrong" }, token)).status, 403);
    assert.deepEqual(send.terms, { recipient: "agent-a", text: message });
    const confirmed = await call("echo_confirm_action", { action_id: send.action_id });
    assert.equal(confirmed.status, "executed");
    assert.equal((await callResult("echo_confirm_action", { action_id: send.action_id })).isError, true);
    const sent = confirmed.result;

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
    const standingPath = join(workFolder, "standing-grant.json");
    router = await startRouter(t, workFolder, { ...env, XNET_ECHO_STANDING_GRANT_FILE: standingPath });
    assert.deepEqual(await call("echo_delivery_status", { message_id: sent.message_id }),
      { message_id: sent.message_id, delivery_state: "processed", receipt_id: receipt });
    assert.deepEqual(await call("echo_delivery_status", { message_id: replyId }), processed);

    const standingNames = ["echo_send_standing", "echo_claim_inbox_standing", "echo_ack_processed_standing"];
    const standingTools = (await rpc("tools/list", {})).tools.filter(({ name }) => standingNames.includes(name));
    assert.equal(standingTools.length, 3);
    assert.ok(standingTools.every(({ _meta, annotations }) => !_meta.ui && annotations.readOnlyHint === false));
    const sendStanding = "echo_send_standing";
    const summary = "Expand this structured test brief for the implementation team. Walk through each example.\n"
      + "Input: \"closed JSON\". Expected: café, telescope 🔭, and clear boundary checks.\n".repeat(155);
    const atBudget = (text, bytes) => text + "x".repeat(bytes - Buffer.byteLength(JSON.stringify(text)));
    const longText = atBudget(summary, 31 * 1024);
    const request = { recipient: "agent-a", text: longText, message_key: randomUUID() };
    const deny = async (name, args, access) => {
      const result = await callResult(name, args, access);
      assert.ok(result.isError || result.error || result.status >= 400, "Expected MCP call to be denied");
    };
    const standingAdmin = await openAdmin(t, router.viewerOrigin);
    const originalCount = (await standingAdmin.snapshot())._messages.length;
    await deny(sendStanding, request);

    const configured = JSON.parse(await readFile(routerPath, "utf8"))._provisioning.endpoints;
    const endpoint = (name) => configured.find((entry) => entry._name === name)._id;
    const oauth = verify_jwt(token, { _secret: jwtSecret, _issuer: testIssuer });
    const policy = {
      _grant_id: oauth.grant_id,
      _family_id: oauth.family_id,
      _echo_endpoint_id: endpoint("echo"),
      _recipient_endpoint_id: endpoint("agent-a"),
      _operations: ["send", "claim-inbox", "ack-processed"],
      _expires_at: Date.now() + 60_000,
    };
    const writePolicy = (changes = {}) => writeFile(standingPath, JSON.stringify({ ...policy, ...changes }), { mode: 0o600 });
    await writePolicy({ _expires_at: Date.now() - 1000 });
    await deny(sendStanding, request);
    await writePolicy({ _recipient_endpoint_id: endpoint("agent-b") });
    await deny(sendStanding, request);
    await writePolicy({ _operations: ["claim-inbox"] });
    await deny(sendStanding, request);
    await writePolicy();
    await chmod(standingPath, 0o640);
    await deny(sendStanding, request);
    await chmod(standingPath, 0o600);
    await deny(sendStanding, request, (await getGrant("xpell:read xpell:write")).access_token);
    await deny(sendStanding, { ...request, recipient: "agent-b" });
    await deny(sendStanding, { ...request, text: longText + "x" });
    await deny(sendStanding, { ...request, text: "🔭".repeat(7936) });
    assert.equal((await callResult(sendStanding, { ...request, text: "x".repeat(32768) })).status, 413);
    assert.equal((await standingAdmin.snapshot())._messages.length, originalCount);

    const manual = await call("echo_send", { recipient: "agent-a", text: longText });
    assert.equal(manual._status, "pending");
    assert.equal(manual.terms.text, longText);
    assert.equal((await call("echo_cancel_action", { action_id: manual.action_id })).status, "cancelled");
    const automatic = await call(sendStanding, request);
    assert.deepEqual(await call(sendStanding, request), automatic);
    await deny(sendStanding, { ...request, text: "A different message with the same key" });
    assert.equal((await standingAdmin.snapshot())._messages.length, originalCount + 1);

    const standingAgent = { ...agentEnv, XNET_ROUTER_URL: router.url };
    const replyOutput = (await execute(process.execPath, [agentPath("agent-a"), "receive-reply"], {
      env: standingAgent, timeout: 12_000,
    })).stdout;
    assert.ok(replyOutput.includes(JSON.stringify(longText)), "Agent A received the complete boundary-sized prompt");
    const agentReceipt = replyOutput.match(new RegExp(`acknowledged ${automatic.message_id} receipt ([0-9a-f-]+)`))?.[1];
    assert.ok(agentReceipt);
    const automaticReply = replyOutput.match(/accepted ([0-9a-f-]+) durably_accepted/)?.[1];
    assert.ok(automaticReply);
    assert.deepEqual(await call("echo_claim_inbox_standing"), { message_id: automaticReply });
    assert.deepEqual(await call("echo_read_inbox"), {
      messages: [{ message_id: automaticReply, sender: "agent-a", text: replyText }],
    });
    await deny("echo_ack_processed_standing", { message_id: randomUUID() });
    const echoReceipt = await call("echo_ack_processed_standing", { message_id: automaticReply });
    assert.equal(echoReceipt.delivery_state, "processed");
    for (const [id, receipt_id] of [[automatic.message_id, agentReceipt], [automaticReply, echoReceipt.receipt_id]]) {
      assert.deepEqual(await call("echo_delivery_status", { message_id: id }),
        { message_id: id, delivery_state: "processed", receipt_id });
    }

    // The Router can accept larger inbound envelopes than OAuth MCP admission accepts for sends.
    const inboundText = atBudget(summary, 63 * 1024);
    const inbound = (await execute(process.execPath, [agentPath("agent-a"), "send", "near-envelope-bound", inboundText],
      { env: standingAgent, timeout: 6000 })).stdout.match(/accepted ([0-9a-f-]+) durably_accepted/)?.[1];
    assert.ok(inbound);
    assert.deepEqual(await call("echo_claim_inbox_standing"), { message_id: inbound });
    assert.deepEqual(await call("echo_read_inbox"), { messages: [{ message_id: inbound, sender: "agent-a", text: inboundText }] });
    assert.equal((await call("echo_ack_processed_standing", { message_id: inbound })).delivery_state, "processed");
    assert.deepEqual(await call("echo_claim_inbox_standing"), { empty: true });

    await unlink(standingPath);
    await deny(sendStanding, { ...request, message_key: randomUUID() });
    await writePolicy();
    assert.equal((await fetch(`${router.viewerOrigin}${oauthPath}/revoke`, {
      method: "POST", headers: forwarded, body: new URLSearchParams({
        token: live.refresh_token, client_id: testClient, resource: profile._resource_url,
      }),
    })).status, 200);
    await deny(sendStanding, { ...request, message_key: randomUUID() });
    const lastSnapshot = await standingAdmin.snapshot();
    assert.equal(lastSnapshot._messages.length, originalCount + 3);
    assert.doesNotMatch(JSON.stringify(lastSnapshot), /Expand this structured test brief/);
  } finally {
    try {
      await router?.stop();
    } finally {
      await rm(workFolder, { recursive: true, force: true });
    }
  }
});
