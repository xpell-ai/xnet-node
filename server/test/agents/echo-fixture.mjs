import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hash_secret } from "@xpell/node";
import { echoOAuthNamespace } from "../../../plugins/echo/server/oauth.mjs";

export async function writeEchoFixture(folder, origin, clientId, password) {
  if (!password || password.length < 16 || password.length > 128) {
    throw new Error("Supply a demo login password of 16 to 128 characters");
  }
  const router = JSON.parse(await readFile(new URL("./config.json", import.meta.url), "utf8"));
  const { endpoints, grants, routes, tenants } = router._provisioning;
  const endpoint = { ...endpoints[0], _id: "10000000-0000-4000-8000-000000000008", _name: "echo" };
  endpoint._address = { _tenant_id: tenants[0], _endpoint_id: endpoint._id };
  const principal = { _tenant_id: tenants[0], _principal_id: "10000000-0000-4000-8000-000000000009" };
  const token = randomBytes(32).toString("hex");
  const source = { _kind: "endpoint", _address: endpoint._address };

  endpoints.push(endpoint);
  router._credentials.push({ _token: token, _principal: principal, _expires_at: 4102444800000 });
  grants.push({ ...grants[0], ...principal, _source: source, _receive_endpoint_ids: [endpoint._id] });
  routes[0]._destination = endpoint._address;
  routes.push({
    ...routes[0], _id: "10000000-0000-4000-8000-000000000010", _source: source,
    _destination: endpoints[0]._address, _updated_by: principal._principal_id,
  });

  const profile = {
    _user_id: "synthetic-echo-operator", _account_id: "synthetic-xnet-development",
    _client_id: clientId, _resource_url: `${origin}/xnet-mcp`, _issuer_url: origin + echoOAuthNamespace._issuer_path,
    _principal_id: principal._principal_id, _router_token: token,
    _login_email: "echo@example.invalid", _login_password_hash: hash_secret(password),
  };
  const routerPath = join(folder, "router.json");
  const profilePath = join(folder, "echo.json");
  await writeFile(routerPath, JSON.stringify(router, null, 2), { mode: 0o600, flag: "wx" });
  await writeFile(profilePath, JSON.stringify(profile, null, 2), { mode: 0o600, flag: "wx" });
  return { profile, profilePath, routerPath };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [folder, origin, clientId] = process.argv.slice(2);
  if (!folder || !origin || !clientId) throw new Error("Usage: echo-fixture.mjs <folder> <origin-url> <client-metadata-url>");
  await writeEchoFixture(folder, origin, clientId, process.env.XNET_ECHO_FIXTURE_PASSWORD);
}
