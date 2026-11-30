import { Wormholes, XUI, XUIRuntime } from "@xpell/ui";
import "animate.css";
import "@xpell/ui/xui.css";
import "./style.css";

import app from "../../plugins/bootstrap/xvm/xnet-node/app.json";

const protocol = location.protocol === "https:" ? "wss:" : "ws:";
const client = await XUIRuntime.loadApp({
  _app_id: app._app_id,
  _env: app._env,
  _wormhole_url: `${protocol}//${location.host}/wh/v2`,
  _allow_edit: false,
  _runtime: {
    _load_flow: false,
    _load_auth_client: false,
    _load_entity_client: false,
    _load_studio: false,
    _load_xai_client: false,
    _load_project_memory_client: false,
    _load_file_client: false,
  },
});

const status = XUI.getObject("wormholes-status");
if (status) {
  try {
    if (!client.isServerReady()) throw new Error("Viewer is offline");
    const response = await Wormholes.sendXcmd({ _module: "ping", _op: "ping" });
    if (response?._reply !== "pong") {
      throw new Error("Unexpected XNode ping response");
    }
    status.setText("Wormholes v2 received pong from XNode.");
  } catch (error) {
    status.setText("Wormholes v2 ping failed.");
    console.error(error);
  }
}
