import { existsSync } from "node:fs";
import { link, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

import { SQLiteXNetStore, createXNetWormholesHost } from "@xpell/xnet/server";
import { RouterMailbox, openAdminMailbox } from "./admin.mjs";

export async function createRouter({ configPath, workFolder, port }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("XNET_ROUTER_PORT must be an integer from 0 to 65535.");
  }

  const config = JSON.parse(await readFile(configPath, "utf8"));
  const key = Buffer.from(config._claim_key, "hex");
  const credentials = new Map(config._credentials.map(({ _token, _principal, _expires_at }) => [
    _token, { _principal, _expires_at },
  ]));
  const mailbox = join(workFolder, "xnet-mailbox.sqlite");

  if (!existsSync(mailbox)) {
    // Publish the initialized mailbox only after provisioning has committed.
    const staging = await mkdtemp(join(workFolder, ".xnet-provision-"));
    const stagedMailbox = join(staging, "mailbox.sqlite");
    try {
      const initialStore = new SQLiteXNetStore({ _db_path: stagedMailbox, _claim_key: key });
      try {
        initialStore.initialize();
        initialStore.provision(config._provisioning);
      } finally {
        initialStore.close();
      }
      await link(stagedMailbox, mailbox);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  const store = new RouterMailbox({ _db_path: mailbox, _claim_key: key });
  const host = createXNetWormholesHost({ _store: store, _verify_credential: (token) => credentials.get(token) });
  const listener = createServer((_request, response) => response.writeHead(404).end());
  store.open();
  let admin;
  try {
    admin = openAdminMailbox(mailbox);
  } catch (error) {
    store.close();
    throw error;
  }

  return {
    modules: host.nodeOptions()._modules,
    snapshot: () => admin.snapshot(host._module.get_readiness()),
    hasStandingInbound: admin.hasStandingInbound,
    nextStandingEnvelope: admin.nextStandingEnvelope,
    withStandingClaim: store.withStandingClaim.bind(store),
    messagingBinding(principalId, token, peers) {
      const identity = credentials.get(token);
      const principal = identity?._principal;
      if (principal?._principal_id !== principalId || !Number.isFinite(identity._expires_at)
        || identity._expires_at <= Date.now()) {
        throw new Error("Each messaging profile requires its own active XNet credential");
      }
      const { grants, endpoints, routes } = config._provisioning;
      const grant = grants.find((entry) => entry._tenant_id === principal._tenant_id
        && entry._principal_id === principalId);
      const address = grant?._source?._address;
      const endpoint = endpoints.find((entry) => entry._id === address?._endpoint_id
        && entry._address._tenant_id === principal._tenant_id);
      if (!grant?._enabled || grant._source?._kind !== "endpoint" || !endpoint?._enabled
        || endpoint._kind !== "agent" || grant._receive_endpoint_ids.length !== 1
        || grant._receive_endpoint_ids[0] !== endpoint._id) {
        throw new Error("A messaging profile must have exactly its own agent inbox");
      }
      for (const permission of ["submit", "receive", "ack", "status"]) store.authorizePrincipal(principal, permission);
      const destinations = peers.map(({ _name, _message_type }) => {
        const route = routes.find((entry) => entry._tenant_id === principal._tenant_id && entry._enabled
          && entry._source._kind === "endpoint" && entry._source._address._endpoint_id === endpoint._id
          && entry._message_type === _message_type);
        const agent = endpoints.find((entry) => entry._id === route?._destination._endpoint_id
          && entry._address._tenant_id === principal._tenant_id);
        if (!agent?._enabled || agent._kind !== "agent" || agent._id === endpoint._id || agent._name.length > 64
          || (_name !== undefined && agent._name !== _name)) {
          throw new Error("Each messaging peer must match an enabled route in the profile's tenant");
        }
        return { recipient: agent._name, destination: route._destination, messageType: _message_type };
      });
      return { address, endpointName: endpoint._name, destinations };
    },
    async start() {
      await host.start(listener);
      await new Promise((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(port, "127.0.0.1", () => {
          listener.off("error", reject);
          resolve();
        });
      });
      return `ws://127.0.0.1:${listener.address().port}/wh/v2`;
    },
    async stop() {
      try {
        await host.stop();
      } finally {
        admin.close();
        if (listener.listening) {
          await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
        }
      }
    },
  };
}
