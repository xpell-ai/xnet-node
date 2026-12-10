import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, timingSafeEqual } from "node:crypto";
import { chmod, open, readFile } from "node:fs/promises";
import { join } from "node:path";

import { _x, Settings, WHWSClient, XModule } from "@xpell/node";
import {
  createXpellMCPProtectedResourceMetadata, createXpellMCPRequestHandler,
  createXpellMCPWWWAuthenticateChallenge, getXpellMCPProtectedResourceMetadataPath, readBearerToken,
  resolveXpellMCPRequestOrigin,
} from "@xpell/mcp";
import { assertXNetAcceptance, assertXNetContract, assertXNetDispatch } from "@xpell/xnet/shared";
import { z } from "zod";

import { openEchoActions } from "./actions.mjs";
import { createEchoRegistry } from "./exposure.mjs";
import { matchesStandingEnvelope, permitsStandingGrant, sameEchoGrant } from "./standing-grant.mjs";
import {
  chatGPTClient, createEchoAuth, echoGrant, echoIdentity, echoOAuthNamespace, matchesEchoAccess, readEchoAccess,
  withEchoGrant, withEchoWriteGrant,
} from "./oauth.mjs";

const path = "/xnet-mcp";
const messageType = "test.message.v1";
const actorId = z.string().min(1).max(128);
const profileSchema = z.strictObject({
  _user_id: actorId,
  _account_id: actorId,
  _client_id: z.url().max(512),
  _resource_url: z.url().max(512),
  _issuer_url: z.url().max(512),
  _principal_id: z.uuid(),
  _router_token: z.string().min(1),
  _login_email: z.email().max(254),
  _login_password_hash: z.string().regex(/^scrypt\.v1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/),
});
const multiProfileSchema = z.strictObject({
  _profiles: z.array(profileSchema.extend({
    _profile_id: z.uuid(),
    _display_name: actorId,
    _standing_grant_file: z.string().min(1).optional(),
    _standing_peer: z.strictObject({
      _name: z.string().min(1).max(64),
      _receive_message_type: z.string().min(1).max(128),
    }).optional(),
    _peers: z.array(z.strictObject({
      _name: z.string().min(1).max(64),
      _message_type: z.string().min(1).max(128),
    })).min(1),
  })).min(2),
});

class EchoModule extends XModule {
  #allowedCommands = new WeakMap();
  #session;
  #connecting;
  #registration;
  #claim;
  #closed = false;

  constructor(profile, route, standingRoute, permitsStanding, withStandingClaim) {
    super({ _name: profile._profile_id ? `xnet-echo-${profile._profile_id}` : "xnet-echo" });
    this.profile = profile;
    this.route = route;
    this.standingRoute = standingRoute;
    this.permitsStanding = permitsStanding;
    this.withStandingClaim = withStandingClaim;
    this.recipients = route.destinations.map(({ recipient }) => recipient);
    this.identity = profile._profile_id ? { id: profile._profile_id, name: profile._display_name } : undefined;
  }

  permits(actor, effect) {
    return actor?._authenticated === true && echoIdentity(actor, this.profile)
      && actor.sub === this.profile._user_id
      && actor.client_id === this.profile._client_id && actor.resource === this.profile._resource_url
      && actor.scope?.split(/\s+/).includes(`xpell:${effect}`) === true;
  }

  async #connect() {
    if (this.#closed) throw new Error("Echo is stopped");
    if (this.#session?.isOpen()) return this.#session;
    this.#registration = undefined;
    this.#claim = undefined;
    this.#connecting ??= (async () => {
      const transport = new WHWSClient({
        _url: this.url, _log: false, _connect_timeout_ms: 1500, _call_timeout_ms: 1500,
      });
      try {
        const auth = await transport.auth({ _token: this.profile._router_token });
        if (!auth._ok || auth._result._user_id !== this.profile._principal_id || this.#closed) {
          throw new Error("Echo Router authentication failed");
        }
        this.#session = transport;
        return transport;
      } catch (error) {
        transport.close();
        throw error;
      } finally {
        this.#connecting = undefined;
      }
    })();
    return this.#connecting;
  }

  async #call(op, params, transport = null) {
    const session = transport ?? await this.#connect();
    const response = await session.call({ _module: "xnet", _op: op, _params: params });
    if (!response._ok) throw new Error("Echo Router operation failed");
    return response._result;
  }

  #read(command) {
    if (!this.permits(command._ctx?._auth, "read")) throw new Error("Echo read scope required");
  }

  _list_agents(command) {
    this.#read(command);
    return { agents: this.recipients };
  }

  _profile(command) {
    this.#read(command);
    return this.identity;
  }

  currentClaim() {
    const claim = this.#claim;
    if (claim?.dispatch._claim_expires_at > Date.now() && this.#session?.isOpen()
      && claim.dispatch._registration_id === this.#registration?._id) return claim;
    return null;
  }

  _read_inbox(command) {
    this.#read(command);
    const claim = this.currentClaim();
    if (!claim) return { messages: [] };
    const envelope = claim.dispatch._envelope;
    const source = envelope._source._address?._endpoint_id;
    const peer = this.route.destinations.find(({ destination }) => destination._endpoint_id === source);
    const sender = peer?.recipient ?? source ?? "provider account";
    const text = envelope._payload._data?.text;
    return { messages: [{
      message_id: claim.message_id, sender, ...(typeof text === "string" && { text }),
    }] };
  }

  async _delivery_status(command) {
    this.#read(command);
    return this.#status(command._params.message_id);
  }

  async #status(messageId) {
    const status = await this.#call("get-message-status", { message_id: messageId });
    assertXNetContract("status", status);
    return { message_id: status._message_id, delivery_state: status._state,
      ...(status._receipt_id && { receipt_id: status._receipt_id }) };
  }

  #confirmed(command) {
    const action = this.#allowedCommands.get(command);
    if (!action) throw new Error("Echo operation requires an approved owner Action");
    return action;
  }

  async executeApproved(action, grant) {
    const command = { _module: this._name, _op: action.operation, _params: {} };
    this.#allowedCommands.set(command, { ...action, grant });
    try {
      return await _x.execute(command);
    } finally {
      this.#allowedCommands.delete(command);
    }
  }

  #authorizeDispatch(action) {
    if (action.grant.standing && this.standingRoute && !this.permitsStanding(action.grant, action.operation)) {
      throw new Error("An active standing messaging grant is required for dispatch");
    }
  }

  async _send(command) {
    const action = this.#confirmed(command);
    const recipient = this.route.destinations.find((entry) => entry.recipient === action.terms.recipient);
    if (!recipient || (action.terms._route
      ? action.terms._route !== JSON.stringify(recipient)
      : recipient !== this.route.destinations[0])) {
      throw new Error("The approved peer route is no longer available");
    }
    const { destination, messageType } = recipient;
    const session = await this.#connect();
    this.#authorizeDispatch(action);
    if (action.grant.standing && recipient.recipient !== (this.standingRoute ?? this.route).recipient) {
      throw new Error("The approved standing peer changed");
    }
    const accepted = await this.#call("submit", {
      message_type: messageType, destination,
      idempotency_key: action.grant.standing ? `echo-standing:${action.terms.message_key}` : action.action_id,
      payload: {
        _mode: "inline", _content_type: "application/json", _schema_id: messageType,
        _data: { text: action.terms.text },
      },
    }, session);
    assertXNetAcceptance(accepted);
    return { message_id: accepted._message_id };
  }

  async _claim_inbox(command) {
    const action = this.#confirmed(command);
    const session = await this.#connect();
    this.#authorizeDispatch(action);
    const scoped = action.grant.standing && this.standingRoute;
    const prior = this.currentClaim();
    if (prior) {
      if (action.grant.standing && (!sameEchoGrant(prior.grant, action.grant)
        || (scoped && (!prior.grant.standing || !matchesStandingEnvelope(prior.dispatch._envelope, scoped))))) {
        throw new Error("Current Echo claim belongs to another grant");
      }
      return { message_id: prior.message_id };
    }
    // Register or renew only within an approved receive Action.
    const registration = this.#registration;
    this.#registration = registration?._lease_expires_at > Date.now()
      ? await this.#call("renew-registration", {
        registration_id: registration._id, owner_epoch: registration._owner_epoch,
      }, session)
      : await this.#call("register-endpoint", { address: this.route.address }, session);
    this.#authorizeDispatch(action);
    const registrationId = this.#registration._id;
    const receive = (key) => this.#call("receive-next", { registration_id: registrationId, request_key: key }, session);
    const dispatched = scoped
      ? await this.withStandingClaim({
        actionId: action.action_id, principalId: this.profile._principal_id, registrationId,
        tenantId: scoped.address._tenant_id,
        authorize: (now) => this.permitsStanding(action.grant, "claim-inbox", now),
      }, receive)
      : await receive(action.action_id);
    if (dispatched._empty === true) return { empty: true };
    assertXNetDispatch(dispatched);
    const envelope = dispatched._envelope;
    if (scoped && !matchesStandingEnvelope(envelope, scoped)) throw new Error("Inbound message is outside the standing grant");
    const messageId = envelope._message_id;
    // Use the same target receipt for the same Echo delivery across claims and restarts.
    const digest = createHash("sha256").update(JSON.stringify([
      this.route.address._tenant_id, this.route.address._endpoint_id, messageId,
    ])).digest("hex");
    const receiptId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
    this.#claim = { message_id: messageId, receipt_id: receiptId, dispatch: dispatched, grant: action.grant };
    return { message_id: messageId };
  }

  async _ack_processed(command) {
    const action = this.#confirmed(command);
    const { message_id, attempt_id, receipt_id } = action.terms;
    const claim = this.currentClaim();
    if (!claim || claim.message_id !== message_id || claim.receipt_id !== receipt_id
      || claim.dispatch._attempt_id !== attempt_id) {
      throw new Error("Echo claim changed or expired");
    }
    const dispatch = claim.dispatch;
    this.#authorizeDispatch(action);
    const status = await this.#call("ack-processed", {
      delivery_id: dispatch._delivery_id, message_id, attempt_id,
      registration_id: dispatch._registration_id, owner_epoch: dispatch._owner_epoch,
      claim_token: dispatch._claim_token, outcome: "processed", receipt_id,
    }, this.#session);
    assertXNetContract("status", status);
    if (status._state !== "processed" || status._message_id !== message_id || status._receipt_id !== receipt_id) {
      throw new Error("Echo receipt mismatch");
    }
    this.#claim = undefined;
    return { message_id, receipt_id, delivery_state: status._state };
  }

  async close() {
    this.#closed = true;
    await this.#connecting?.catch(() => {});
    this.#session?.close();
  }
}

async function openIdentity(profile, route, settings, workFolder, standingPath, standingRoute, router) {
  const ledgerPath = join(workFolder, "xnet-echo-actions.sqlite");
  const ledgerFile = await open(ledgerPath, "a", 0o600);
  await ledgerFile.close();
  await chmod(ledgerPath, 0o600);
  const actions = openEchoActions(ledgerPath, JSON.stringify([
    profile._user_id, profile._account_id, profile._client_id, profile._resource_url,
    profile._principal_id, route.address, route.recipient, route.destination, messageType,
  ]));
  const module = new EchoModule(profile, route, standingRoute, permitsStanding, router.withStandingClaim);
  const requestGrant = new AsyncLocalStorage();
  let handler;
  let deciding;
  const scopedPrincipal = standingRoute ? profile._principal_id : undefined;

  function permitsStanding(grant, operation, now = Date.now()) {
    if (!permitsStandingGrant(standingPath, grant, standingRoute ?? route, operation, scopedPrincipal)) return false;
    if (!standingRoute || operation === "send") return true;
    if (!router.hasStandingInbound(standingRoute)) return false;
    const current = module.currentClaim();
    if (current || operation === "ack-processed") {
      return Boolean(current?.grant.standing && sameEchoGrant(current.grant, grant)
        && matchesStandingEnvelope(current.dispatch._envelope, standingRoute));
    }
    const next = router.nextStandingEnvelope(standingRoute, now);
    return !next || matchesStandingEnvelope(next, standingRoute);
  }

  async function prepare(op, args, standing) {
    const grant = requestGrant.getStore();
    const proposal = await withEchoWriteGrant(profile, grant, async () => {
      if (standing && !permitsStanding(grant, op)) return null;
      const binding = standing ? { ...grant, standing: true } : grant;
      if (op === "ack-processed") {
        const claim = module.currentClaim();
        if (!claim || claim.message_id !== args.message_id || (standing && !sameEchoGrant(claim.grant, binding))) {
          throw new Error("No current Echo claim for this grant");
        }
        return actions.prepare(op, {
          ...args, attempt_id: claim.dispatch._attempt_id, receipt_id: claim.receipt_id,
        }, binding, claim.dispatch._claim_expires_at);
      }
      if (op === "send") {
        const peer = route.destinations.find(({ recipient }) => recipient === args.recipient);
        if (!peer || (standing && peer.recipient !== (standingRoute ?? route).recipient)) return null;
        return actions.prepare(op, { ...args, _route: JSON.stringify(peer) }, binding);
      }
      return actions.prepare(op, args, binding);
    });
    if (!proposal) throw new Error("An active Echo OAuth write grant is required");
    return proposal;
  }

  async function decide(id, decision, grant, { expectedApproval, standing = false } = {}) {
    if (!handler || deciding || !grant) return null;
    const action = actions.inspect(id);
    const bound = actions.grant(id);
    if (!action || action.status !== "pending" || !sameEchoGrant(grant, bound)
      || (bound.standing === true) !== standing
      || (expectedApproval !== undefined && expectedApproval !== action.approval)) return null;
    deciding = withEchoWriteGrant(profile, grant, async () => {
      if (standing && !permitsStanding(grant, action.operation)) return null;
      if (decision === "cancel") return actions.cancel(id, action.approval);
      return actions.confirm(id, action.approval, (approved) => module.executeApproved(approved, bound));
    });
    try {
      return await deciding;
    } finally {
      deciding = undefined;
    }
  }


  return {
    module,
    actions,
    decide,
    handle(req, res, access) {
      if (!handler) return res.sendStatus(503);
      return requestGrant.run(echoGrant(access, profile), () => handler(req, res, req.body));
    },
    async start(routerUrl) {
      module.url = routerUrl;
      const registry = await createEchoRegistry(module, {
        prepare,
        decide: (id, decision) => decide(id, decision, requestGrant.getStore()),
        ...(standingPath && {
          standing: {
            recipient: (standingRoute ?? route).recipient,
            permits: (op) => permitsStanding(requestGrant.getStore(), op),
            confirm: (id) => decide(id, "confirm", requestGrant.getStore(), { standing: true }),
          },
        }),
      });
      handler = createXpellMCPRequestHandler({ _registry: registry, _settings: { ...settings, enabled: true } });
    },
    async stop() {
      handler = undefined;
      await deciding;
      await module.close();
      actions.close();
    },
  };
}

export async function createEcho({ configPath, router, workFolder }) {
  if (!router) throw new Error("XNET_ECHO_CONFIG requires XNET_ROUTER_CONFIG");
  const operatorToken = process.env.XNET_ECHO_OPERATOR_TOKEN;
  if (!operatorToken || operatorToken.length < 32 || (process.env.XAUTH_JWT_SECRET?.length ?? 0) < 32
    || operatorToken === process.env.XAUTH_JWT_SECRET) {
    throw new Error("Echo requires independent XNET_ECHO_OPERATOR_TOKEN and XAUTH_JWT_SECRET values of at least 32 characters");
  }

  const config = JSON.parse(await readFile(configPath, "utf8"));
  const parsed = z.union([profileSchema, multiProfileSchema]).safeParse(config);
  if (!parsed.success) throw new Error("Invalid messaging identity configuration");
  const multiple = "_profiles" in parsed.data;
  const profiles = multiple ? parsed.data._profiles : [parsed.data];
  const first = profiles[0];
  const issuer = new URL(first._issuer_url);
  const client = new URL(first._client_id);
  const local = (url) => url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  const localIssuer = local(issuer);
  if ((!localIssuer && issuer.protocol !== "https:")
    || first._issuer_url !== issuer.origin + echoOAuthNamespace._issuer_path
    || first._resource_url !== issuer.origin + path
    || (first._client_id !== chatGPTClient && !(localIssuer && local(client)))
    || client.username || client.password || client.search || client.hash) {
    throw new Error("Invalid messaging resource or metadata client");
  }

  for (const profile of profiles) {
    profile._login_email = profile._login_email.toLowerCase();
    if (profile._issuer_url !== first._issuer_url || profile._resource_url !== first._resource_url
      || profile._client_id !== first._client_id || profile._router_token === operatorToken
      || profile._router_token === process.env.XAUTH_JWT_SECRET) {
      throw new Error("Each identity must use the existing OAuth resource and a separate machine credential");
    }
  }
  for (const field of ["_profile_id", "_login_email", "_user_id", "_account_id", "_principal_id", "_router_token"]) {
    if (new Set(profiles.map((profile) => profile[field])).size !== profiles.length) {
      throw new Error("Messaging identity configuration has a duplicate " + field);
    }
  }

  const bindings = profiles.map((profile) => {
    const requested = profile._peers ?? [{ _message_type: messageType }];
    const binding = router.messagingBinding(profile._principal_id, profile._router_token, requested);
    if (new Set(binding.destinations.map(({ recipient }) => recipient)).size !== requested.length) {
      throw new Error("Each messaging identity needs distinct configured peers");
    }
    const configured = profile._standing_peer;
    if (configured && !profile._standing_grant_file) throw new Error("A standing peer requires a private grant file");
    let standingRoute;
    if (profile._standing_grant_file) {
      const peer = configured
        ? binding.destinations.find(({ recipient }) => recipient === configured._name)
        : binding.destinations.length === 1 ? binding.destinations[0] : undefined;
      if (!peer) throw new Error("Standing messaging requires one explicit reviewed peer");
      standingRoute = {
        ...peer, address: binding.address, explicitPeer: Boolean(configured),
        receiveMessageType: configured?._receive_message_type ?? peer.messageType,
      };
      if (configured && !router.hasStandingInbound(standingRoute)) {
        throw new Error("Standing messaging requires its exact enabled inbound route");
      }
    }
    return { ...binding, ...binding.destinations[0], standingRoute };
  });
  if (bindings[0].endpointName !== "echo") {
    throw new Error("The existing Echo inbox must remain the primary operator profile");
  }
  const inboxes = bindings.map(({ address }) => address._tenant_id + "/" + address._endpoint_id);
  if (new Set(inboxes).size !== bindings.length) {
    throw new Error("Messaging identities cannot share an inbox");
  }

  const settings = {
    transport: "streamable-http", path, require_auth: true, allow_unauthenticated_localhost: false,
    resource_url: first._resource_url, issuer_url: first._issuer_url,
    authorization_server_url: first._issuer_url, scopes_supported: ["xpell:read", "xpell:write"],
  };
  const origins = new Set([issuer.origin, client.origin]);
  const operatorDigest = createHash("sha256").update(operatorToken).digest();
  const identities = [];
  try {
    for (const [index, profile] of profiles.entries()) {
      const standingPath = multiple ? profile._standing_grant_file : process.env.XNET_ECHO_STANDING_GRANT_FILE;
      identities.push(await openIdentity(profile, bindings[index], settings, workFolder, standingPath,
        bindings[index].standingRoute, router));
    }
  } catch (error) {
    await Promise.all(identities.map((identity) => identity.stop()));
    throw error;
  }

  const auth = createEchoAuth(profiles);
  const operatorIdentity = identities[0];
  const owner = (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const host = req.hostname;
    const token = readBearerToken(req) ?? "";
    if ((host !== "127.0.0.1" && host !== "localhost")
      || !timingSafeEqual(createHash("sha256").update(token).digest(), operatorDigest)) {
      res.sendStatus(403);
      return;
    }
    next();
  };
  let authLoading;

  return {
    configureOAuth(web) {
      web.protectOAuthMCP(path, echoOAuthNamespace);
    },
    modules: identities.map(({ module }) => module),
    routes(app, web) {
      // XNode loads modules after route composition. Core preserves the first XAuth registration.
      authLoading = _x.loadModuleAsync(auth);
      void authLoading.catch(() => {});
      const existing = Settings.get("mcp");
      if (existing.enabled || existing.path !== "/mcp") {
        throw new Error("Echo requires XNode's default, disabled /mcp route");
      }
      Settings.set("mcp", { ...existing, ...settings, path: "/mcp", enabled: false });
      app.get(getXpellMCPProtectedResourceMetadataPath(path), (_req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.json(createXpellMCPProtectedResourceMetadata(settings));
      });
      app.all(path, web.wrapOAuthMCP(async (req, res) => {
        if (req.path !== path || resolveXpellMCPRequestOrigin(req) !== issuer.origin) return res.sendStatus(404);
        if (req.headers.origin !== undefined && !origins.has(req.headers.origin)) return res.sendStatus(403);
        const unauthorized = () => {
          res.setHeader("WWW-Authenticate", createXpellMCPWWWAuthenticateChallenge(settings, req));
          return res.sendStatus(401);
        };
        let access;
        try {
          access = readEchoAccess(readBearerToken(req) ?? "", first);
        } catch {
          return unauthorized();
        }

        if (!multiple) return operatorIdentity.handle(req, res, access);
        const index = profiles.findIndex((profile) => matchesEchoAccess(access, profile));
        if (index < 0) return unauthorized();
        const profile = profiles[index];
        const scope = typeof access.scope === "string" && access.scope.split(/\s+/).includes("xpell:read")
          ? "xpell:read" : "xpell:write";
        const grant = echoGrant(access, profile, scope);
        // Release the grant transaction before MCP dispatch. Write Actions recheck under their own transaction.
        const active = await withEchoGrant(profile, grant, scope, () => true);
        if (!active) return unauthorized();
        return identities[index].handle(req, res, access);
      }));
      const { actions, decide } = operatorIdentity;
      app.get("/xnet-mcp-actions/:id", owner, (req, res) => {
        const action = actions.inspect(req.params.id);
        if (!action) return res.sendStatus(404);
        res.json(action);
      });
      app.post("/xnet-mcp-actions/:id/confirm", owner, async (req, res) => {
        if (typeof req.body?.approval !== "string") return res.sendStatus(409);
        const id = req.params.id;
        const action = await decide(id, "confirm", actions.grant(id), { expectedApproval: req.body.approval });
        if (!action) return res.sendStatus(409);
        res.status(action.status === "executed" ? 200 : 502).json(action);
      });
      app.post("/xnet-mcp-actions/:id/cancel", owner, async (req, res) => {
        if (typeof req.body?.approval !== "string") return res.sendStatus(409);
        const id = req.params.id;
        const action = await decide(id, "cancel", actions.grant(id), { expectedApproval: req.body.approval });
        if (!action) return res.sendStatus(409);
        res.json(action);
      });
    },
    async start(routerUrl) {
      await authLoading;
      if (_x.getModule("xauth") !== auth) throw new Error("Echo XAuth was not registered");
      await Promise.all(identities.map((identity) => identity.start(routerUrl)));
    },
    async stop() {
      await Promise.all(identities.map((identity) => identity.stop()));
    },
  };
}
