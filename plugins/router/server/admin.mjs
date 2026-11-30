import { XError, XModule, XResponseOK, wsBroadcastScoped, wsGetConn } from "@xpell/node";
import { SQLiteXNetStore, XNET_SCHEMA_VERSION } from "@xpell/xnet/server";
import Database from "better-sqlite3";

import app from "../xvm/xnet-admin/app.json" with { type: "json" };

const changeEvent = "xnet-admin.changed";
const emptySnapshot = { _router: { _status: "disabled" }, _agents: [], _messages: [] };

export class XNetAdminModule extends XModule {
  #snapshot;

  constructor(snapshot) {
    super({ _name: "xnet-admin" });
    this.#snapshot = snapshot;
  }

  _get_snapshot() {
    try {
      return new XResponseOK(this.#snapshot() ?? emptySnapshot).toXData();
    } catch {
      throw new XError("E_XNET_ADMIN_SNAPSHOT", "XNet Admin snapshot is unavailable");
    }
  }
}

// Notify only after the existing store operations have committed.
export class RouterMailbox extends SQLiteXNetStore {
  #observedSockets = new WeakSet();
  #notificationPending = false;

  #changed() {
    if (this.#notificationPending) return;
    this.#notificationPending = true;
    queueMicrotask(() => {
      this.#notificationPending = false;
      wsBroadcastScoped(app._app_id, app._env, { _name: changeEvent });
    });
  }

  acceptBatch(principal, intents) {
    const accepted = super.acceptBatch(principal, intents);
    if (accepted.some((entry) => !entry._duplicate)) this.#changed();
    return accepted;
  }

  registerEndpoint(principal, address) {
    const registration = super.registerEndpoint(principal, address);
    const socket = wsGetConn(registration._connection_id)?._ws;
    if (socket && !this.#observedSockets.has(socket)) {
      this.#observedSockets.add(socket);
      socket.once("close", () => this.#changed());
    }
    this.#changed();
    return registration;
  }

  renewRegistration(...params) {
    const registration = super.renewRegistration(...params);
    this.#changed();
    return registration;
  }

  unregisterEndpoint(...params) {
    super.unregisterEndpoint(...params);
    this.#changed();
  }

  markDispatched(...params) {
    super.markDispatched(...params);
    this.#changed();
  }

  acknowledge(...params) {
    const status = super.acknowledge(...params);
    this.#changed();
    return status;
  }

  advance(...params) {
    const changed = super.advance(...params);
    if (changed) this.#changed();
    return changed;
  }
}

export function openAdminMailbox(mailbox) {
  const reader = new Database(mailbox, { readonly: true, fileMustExist: true });
  try {
    if (XNET_SCHEMA_VERSION !== 2 || reader.pragma("user_version", { simple: true }) !== XNET_SCHEMA_VERSION) {
      throw new Error("Unsupported XNet mailbox schema for the Admin Console");
    }

    const agents = reader.prepare(`
      SELECT e.name AS _name, e.id AS _endpoint_id, registration.active, registration.expires_at,
        json_extract(registration.definition, '$._connection_id') AS connection_id
      FROM xnet_endpoint AS e
      LEFT JOIN xnet_registration AS registration ON registration.tenant_id = e.tenant_id
        AND registration.id = (
          SELECT id FROM xnet_registration WHERE tenant_id = e.tenant_id AND endpoint_id = e.id
          ORDER BY epoch DESC LIMIT 1
        )
      WHERE e.kind = 'agent' ORDER BY e.name, e.tenant_id, e.id LIMIT 100
    `);
    const messages = reader.prepare(`
      SELECT m.id AS _message_id, json_extract(m.envelope, '$._message_type') AS _type,
        coalesce(source.name, json_extract(m.envelope, '$._source._kind')) AS _source,
        target.name AS _destination, d.state AS _state, ack.receipt_id AS _receipt_id,
        ack.observed_at AS _acknowledged_at
      FROM xnet_message AS m
      JOIN xnet_delivery AS d ON d.tenant_id = m.tenant_id AND d.message_id = m.id
      JOIN xnet_endpoint AS target ON target.tenant_id = m.tenant_id AND target.id = m.endpoint_id
      LEFT JOIN xnet_endpoint AS source ON source.tenant_id = m.tenant_id
        AND source.id = json_extract(m.envelope, '$._source._address._endpoint_id')
      LEFT JOIN xnet_ack AS ack ON ack.tenant_id = d.tenant_id AND ack.receipt_id = d.receipt_id
      ORDER BY m.accepted_at DESC, m.id DESC LIMIT 50
    `);

    return {
      snapshot(router) {
        const now = Date.now();
        return {
          _router: { _status: router._status },
          _agents: agents.all().map(({ _name, _endpoint_id, active, expires_at, connection_id }) => ({
            _name,
            _endpoint_id,
            _registration_state: active && expires_at > now ? "Registered" : "Unregistered",
            _connection_state: wsGetConn(connection_id)?._ws.readyState === 1 ? "Connected" : "Offline",
          })),
          _messages: messages.all(),
        };
      },
      close() { reader.close(); },
    };
  } catch (error) {
    reader.close();
    throw error;
  }
}
