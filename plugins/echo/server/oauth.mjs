import { randomBytes } from "node:crypto";

import {
  XAuthModule, XAUTH_ERR, XError, get_oauth_mcp_access_token_jwt_config,
  hash_secret, sign_jwt, verify_jwt, verify_secret, withActiveXAuthOAuthGrant,
} from "@xpell/node";

export const chatGPTClient = "https://chatgpt.com/oauth/client.json";
export const chatGPTRedirect = "https://chatgpt.com/connector_platform_oauth_redirect";
export const echoOAuthNamespace = Object.freeze({ _issuer_path: "/xnet", _session_cookie: "xnet_oauth_session" });
export const writeScope = "xpell:write";

export function echoIdentity(actor, profile) {
  return actor?._auth_type === "jwt" && actor._clearance_level === 0
    && actor._user_id === profile._user_id && actor._account_id === profile._account_id;
}

export function createEchoAuth(profiles) {
  const dummyHash = hash_secret(randomBytes(32).toString("hex"));
  return new class extends XAuthModule {
    async _login(command) {
      const { email, password } = command._params ?? {};
      const profile = typeof email === "string"
        ? profiles.find(({ _login_email }) => email.trim().toLowerCase() === _login_email)
        : undefined;
      const valid = typeof password === "string" && password.length <= 128
        && verify_secret(password, profile?._login_password_hash ?? dummyHash);
      if (!profile || !valid) throw new XError(XAUTH_ERR.INVALID_CREDENTIALS, "Invalid credentials.");
      const identity = {
        _auth_type: "jwt", _user_id: profile._user_id, _account_id: profile._account_id, _clearance_level: 0,
      };
      const token = sign_jwt({ ...identity, jti: randomBytes(16).toString("base64url") });
      const { iat, exp } = verify_jwt(token);
      const user = { _id: identity._user_id, email: profile._login_email, _clearance_level: 0 };
      const account = { _id: identity._account_id };
      return {
        _ok: true, _authenticated: true, _token: token, _user: user, _account: account,
        _session: { ...identity, _authenticated: true, _token: token, _user: user, _account: account,
          _issued_at: iat, _expires_at: exp },
      };
    }

    async _authorize_req(command) {
      const actor = await super._authorize_req(command);
      const profile = actor._authenticated && profiles.find((entry) => echoIdentity(actor, entry));
      return profile?._display_name ? { ...actor, _oauth_profile_label: profile._display_name } : actor;
    }

    async _create_oauth_authorization_code(command) {
      const params = command._params;
      const profile = profiles.find((entry) => echoIdentity(command._ctx?._auth, entry));
      if (!profile || params?.client_id !== profile._client_id
        || params.resource !== profile._resource_url || params.issuer !== profile._issuer_url
        || (profile._client_id === chatGPTClient && params.redirect_uri !== chatGPTRedirect)) {
        throw new XError(XAUTH_ERR.UNAUTHORIZED, "Echo authorization denied.");
      }
      return super._create_oauth_authorization_code(command);
    }
  }();
}

export function readEchoAccess(token, profile) {
  return verify_jwt(token, get_oauth_mcp_access_token_jwt_config(profile._issuer_url));
}

export function matchesEchoAccess(access, profile) {
  return echoIdentity(access, profile) && access._token_purpose === "mcp" && access._audience === "mcp"
    && access.sub === profile._user_id && access.aud === profile._resource_url
    && access.resource === profile._resource_url && access.client_id === profile._client_id;
}

export function echoGrant(access, profile, requiredScope = writeScope) {
  if (!matchesEchoAccess(access, profile) || typeof access.scope !== "string"
    || !access.scope.split(/\s+/).includes(requiredScope)
    || !access.grant_id || !access.family_id) return null;
  return { grant_id: access.grant_id, family_id: access.family_id };
}

export function withEchoWriteGrant(profile, grant, work) {
  return withEchoGrant(profile, grant, writeScope, work);
}

export function withEchoGrant(profile, grant, requiredScope, work) {
  if (!grant) return undefined;
  return withActiveXAuthOAuthGrant({
    ...grant,
    client_id: profile._client_id, resource: profile._resource_url, issuer: profile._issuer_url,
    user_id: profile._user_id, account_id: profile._account_id, required_scope: requiredScope,
  }, work);
}
