import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { WHWSClient, XResponseOK } from "@xpell/node";
import { createXNetClient } from "@xpell/xnet/client";
import { assertXNetAcceptance, assertXNetContract } from "@xpell/xnet/shared";
import Database from "better-sqlite3";

const messageType = "test.message.v1";
const fixture = new URL("./config.json", import.meta.url);

function usage(name) {
  console.log(`Usage: ${name}.mjs connect | send <message-key> <text> | receive | status <message-id>`);
  if (name === "agent-a") console.log("Agent A also supports receive-reply with the Echo fixture.");
}

function targetReceiptId(binding) {
  const digest = createHash("sha256").update(JSON.stringify(binding)).digest("hex");
  // Derive a UUIDv8 for the same endpoint and message on every attempt.
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

async function receive({ name, address, token, url, getStatus, log, reply }) {
  const defaultLedger = fileURLToPath(new URL(`../../work/${name}.sqlite`, import.meta.url));
  const ledgerPath = resolve(process.env.XNET_AGENT_LEDGER ?? defaultLedger);
  await mkdir(dirname(ledgerPath), { recursive: true });
  const ledger = new Database(ledgerPath);
  let client;
  try {
    ledger.pragma("journal_mode = WAL");
    ledger.pragma("synchronous = FULL");
    ledger.exec(`CREATE TABLE IF NOT EXISTS processed_message (
      tenant_id TEXT NOT NULL, endpoint_id TEXT NOT NULL, message_id TEXT NOT NULL,
      receipt_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, processed_at INTEGER NOT NULL,
      text TEXT NOT NULL, PRIMARY KEY (tenant_id, endpoint_id, message_id)
    )`);
    const insert = ledger.prepare("INSERT INTO processed_message VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
    const find = ledger.prepare("SELECT * FROM processed_message WHERE tenant_id = ? AND endpoint_id = ? AND message_id = ?");
    const awaitingAck = new Map();

    client = createXNetClient({
      _url: url,
      _address: address,
      _credential: () => token,
      _handlers: { [messageType]: { _module: "test-agent", _op: "process-message" } },
      _call_timeout_ms: 2000,
      _connect_timeout_ms: 2000,
      _execute: ({ _params: { envelope } }) => {
        const text = envelope._payload._data?.text;
        const source = envelope._source;
        if (typeof text !== "string" || (reply && (source._kind !== "endpoint"
          || source._address._endpoint_id !== reply.endpoint._endpoint_id))) {
          return new XResponseOK({ _outcome: "permanent_failure" }).toXData();
        }
        const binding = [envelope._tenant_id, address._endpoint_id, envelope._message_id];
        const result = insert.run(...binding, targetReceiptId(binding), envelope._idempotency_key, Date.now(), text);
        const row = find.get(...binding);
        awaitingAck.set(row.message_id, row.receipt_id);
        if (result.changes) log(`received ${row.message_id} ${JSON.stringify(row.text)}`);
        return new XResponseOK({
          _id: row.receipt_id,
          _tenant_id: row.tenant_id,
          _endpoint_id: row.endpoint_id,
          _message_id: row.message_id,
          _idempotency_key: row.idempotency_key,
          _processed_at: row.processed_at,
          _outcome: "processed",
        }).toXData();
      },
    });
    await client.start();
    if (!client.get_readiness()._ready) throw new Error("Endpoint registration failed");
    log(`registered ${address._endpoint_id}`);

    // This finite test driver lets the CLI be started before or after a sender.
    const deadline = performance.now() + 10_000;
    let acknowledged = false;
    while (performance.now() < deadline) {
      await client.advance();
      for (const [messageId, receiptId] of awaitingAck) {
        const status = await getStatus(messageId);
        if (status._state !== "processed") continue;
        if (status._receipt_id !== receiptId) throw new Error(`Receipt mismatch for ${messageId}`);
        log(`acknowledged ${messageId} receipt ${receiptId}`);
        if (reply) await reply.send(messageId);
        acknowledged = true;
        awaitingAck.delete(messageId);
      }
      if (acknowledged && !awaitingAck.size) return;
      await delay(50);
    }
    throw new Error("Timed out waiting for a processed message and its ACK");
  } finally {
    client?.stop();
    ledger.close();
  }
}

export async function runAgent(name, args) {
  const [command, messageKey, text] = args;
  if (args.length === 0 || command === "--help") {
    usage(name);
    return;
  }
  const log = (message) => console.log(`[${name}] ${message}`);
  let transport;
  try {
    const arity = { connect: 1, send: 3, receive: 1, status: 2, ...(name === "agent-a" && { "receive-reply": 1 }) };
    if (!Object.hasOwn(arity, command) || arity[command] !== args.length) {
      usage(name);
      throw new Error("Invalid command arguments");
    }

    const config = JSON.parse(await readFile(process.env.XNET_AGENT_CONFIG ?? fixture, "utf8"));
    const endpoint = config._provisioning.endpoints.find((entry) => entry._name === name);
    const address = endpoint?._address;
    const grant = address && config._provisioning.grants.find((entry) => entry._tenant_id === address._tenant_id
      && entry._receive_endpoint_ids.includes(address._endpoint_id));
    const credential = grant && config._credentials.find(({ _principal }) => _principal._principal_id === grant._principal_id
      && _principal._tenant_id === grant._tenant_id);
    if (!credential) throw new Error(`Missing credentials for ${name}`);
    const token = process.env.XNET_AGENT_TOKEN ?? credential._token;
    const url = process.env.XNET_ROUTER_URL ?? "ws://127.0.0.1:3031/wh/v2";

    // XNetClient owns registration, receiving and ACKs. Submit and status use
    // the public Wormholes client because XNetClient exposes no sender methods.
    transport = new WHWSClient({ _url: url, _log: false, _connect_timeout_ms: 2000, _call_timeout_ms: 2000 });
    const auth = await transport.auth({ _token: token });
    if (!auth._ok || auth._result._user_id !== grant._principal_id) throw new Error("Authentication failed");
    log(`authenticated at ${url}`);

    async function request(_op, _params) {
      const result = await transport.call({ _module: "xnet", _op, _params });
      return result._result;
    }
    async function getStatus(messageId) {
      const status = await request("get-message-status", { message_id: messageId });
      assertXNetContract("status", status);
      return status;
    }

    async function send(messageKey, text, terms = {}) {
      const result = await request("submit", {
        message_type: messageType,
        idempotency_key: messageKey,
        payload: { _mode: "inline", _content_type: "application/json", _schema_id: messageType, _data: { text } },
        ...terms,
      });
      assertXNetAcceptance(result);
      log(`accepted ${result._message_id} ${result._stage}${result._duplicate ? " (duplicate)" : ""}`);
    }

    if (command === "send") {
      await send(messageKey, text);
    } else if (command === "status") {
      const status = await getStatus(messageKey);
      log(`${status._state} ${status._message_id}${status._receipt_id ? ` receipt ${status._receipt_id}` : ""}`);
    } else if (command === "receive" || command === "receive-reply") {
      let reply;
      if (command === "receive-reply") {
        const echo = config._provisioning.endpoints.find((entry) => entry._name === "echo"
          && entry._address._tenant_id === address._tenant_id)?._address;
        if (!echo) throw new Error("Agent A reply mode requires the Echo fixture");
        reply = {
          endpoint: echo,
          send: (messageId) => send(`echo-reply:${messageId}`, "Hello Echo, Agent A processed your message.", {
            destination: echo, causation_id: messageId,
          }),
        };
      }
      await receive({ name, address, token, url, getStatus, log, reply });
    }
  } catch (error) {
    console.error(`[${name}] ${error?.message ?? error?._code ?? "XNet request failed"}`);
    process.exitCode = 1;
  } finally {
    transport?.close();
  }
}
