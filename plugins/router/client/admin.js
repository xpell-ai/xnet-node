import { Wormholes, XUI, _xd, _xem } from "@xpell/ui";

import "./admin.css";

export function adminViewerOptions(app) {
  const source = { source: "xnet-admin" };
  const ackTime = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "medium" });
  let ready = false;
  let loading = false;
  let pending = false;
  let connection = "Connecting…";

  function showConnection() {
    XUI.getObject("xnet-admin-viewer-status")?.setText(connection);
  }

  async function refresh() {
    if (!ready) return;
    if (loading) {
      pending = true;
      return;
    }
    loading = true;
    try {
      do {
        pending = false;
        const snapshot = await Wormholes.sendXcmd({ _module: "xnet-admin", _op: "get-snapshot" });
        if (!ready) return;
        const status = { ready: "Ready", not_ready: "Unavailable", disabled: "Disabled" };
        XUI.getObject("xnet-admin-router-status")?.setText(status[snapshot._router._status] ?? "Unknown");
        _xd.set("xnet-admin.agents", snapshot._agents, source);
        _xd.set("xnet-admin.messages", snapshot._messages.map((message) => ({
          ...message,
          _state: message._state.replaceAll("_", " "),
          _receipt_id: message._receipt_id ?? "—",
          _acknowledged_at: message._acknowledged_at == null ? "—" : ackTime.format(message._acknowledged_at),
        })), source);
      } while (pending && ready);
    } catch {
      XUI.getObject("xnet-admin-router-status")?.setText("Snapshot unavailable");
    } finally {
      loading = false;
    }
  }

  _xem.on("xvm:server-subscription-ready", (event) => {
    if (event._app_id !== app._app_id || event._env !== app._env) return;
    ready = event._ready;
    if (ready) {
      connection = "Connected";
      showConnection();
      void refresh();
    }
  });
  _xem.on("xnet-admin.changed", refresh);

  return {
    onViewRendered: showConnection,
    onConnectionChange({ _status }) {
      if (!ready) {
        connection = _status === "error" || _status === "disconnected" ? "Disconnected" : "Connecting…";
        showConnection();
      }
    },
  };
}
