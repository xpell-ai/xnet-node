import { createHash, randomUUID } from "node:crypto";

import Database from "better-sqlite3";

const actionLifetime = 5 * 60_000;

export function openEchoActions(path, binding) {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = FULL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS echo_action (
      id TEXT PRIMARY KEY, binding TEXT NOT NULL, op TEXT NOT NULL,
      terms TEXT NOT NULL, hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', result TEXT, oauth_grant TEXT
    );
  `);
  if (!db.pragma("table_info(echo_action)").some(({ name }) => name === "oauth_grant")) {
    db.exec("ALTER TABLE echo_action ADD COLUMN oauth_grant TEXT");
  }
  const find = db.prepare("SELECT * FROM echo_action WHERE id = ? AND binding = ?");
  const update = db.prepare(`UPDATE echo_action SET state = ?, result = ?
    WHERE id = ? AND binding = ? AND state = ?`);
  // An interruption after approval may have committed an XNet operation.
  db.prepare("UPDATE echo_action SET state = 'uncertain' WHERE state = 'executing' AND binding = ?").run(binding);

  function inspect(id) {
    const row = find.get(id, binding);
    if (!row) return null;
    return {
      action_id: row.id, operation: row.op, terms: JSON.parse(row.terms),
      approval: row.hash, expires_at: row.expires_at,
      status: row.state === "pending" && row.expires_at <= Date.now() ? "expired" : row.state,
      result: row.result && JSON.parse(row.result),
    };
  }

  return {
    inspect,
    grant(id) {
      const row = find.get(id, binding);
      return row?.oauth_grant ? JSON.parse(row.oauth_grant) : null;
    },
    prepare(op, terms, grant, expiresAt = Date.now() + actionLifetime) {
      const id = randomUUID();
      const encoded = JSON.stringify(terms);
      const hash = createHash("sha256").update(JSON.stringify([binding, id, op, terms, grant, expiresAt])).digest("hex");
      db.prepare("INSERT INTO echo_action (id, binding, op, terms, hash, expires_at, oauth_grant) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, binding, op, encoded, hash, expiresAt, JSON.stringify(grant));
      return { _state: "pending", _status: "pending", action_id: id, operation: op, terms, expires_at: expiresAt };
    },
    cancel(id, approval) {
      const action = inspect(id);
      if (!action || action.approval !== approval || action.status !== "pending") return null;
      return update.run("cancelled", null, id, binding, "pending").changes ? inspect(id) : null;
    },
    async confirm(id, approval, execute) {
      const action = inspect(id);
      if (!action || action.approval !== approval || action.status !== "pending") return null;
      if (!update.run("executing", null, id, binding, "pending").changes) return null;
      try {
        const result = await execute(action);
        update.run("executed", JSON.stringify(result), id, binding, "executing");
      } catch {
        update.run("uncertain", null, id, binding, "executing");
      }
      return inspect(id);
    },
    close: () => db.close(),
  };
}
