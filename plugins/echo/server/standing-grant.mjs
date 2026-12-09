import { constants } from "node:fs";
import { open } from "node:fs/promises";

import { z } from "zod";

const operations = z.enum(["send", "claim-inbox", "ack-processed"]);
const uuid = z.uuid();
const oauthId = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const schema = z.strictObject({
  _grant_id: oauthId,
  _family_id: oauthId,
  _echo_endpoint_id: uuid,
  _recipient_endpoint_id: uuid,
  _expires_at: z.number().int().positive(),
  _operations: z.array(operations).min(1).max(3),
});
const scopedSchema = schema.extend({
  _principal_id: uuid,
  _tenant_id: uuid,
  _message_type: z.string().min(1),
});
const maxPolicyBytes = 2048;

export function sameEchoGrant(left, right) {
  return Boolean(left?.grant_id && left.family_id && right
    && left.grant_id === right.grant_id && left.family_id === right.family_id);
}

export async function permitsStandingGrant(path, grant, route, operation, principalId) {
  if (!path || !grant) return false;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) return false;

      const bytes = Buffer.alloc(maxPolicyBytes + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead > maxPolicyBytes) return false;
        const policy = (principalId ? scopedSchema : schema).parse(JSON.parse(bytes.toString("utf8", 0, bytesRead)));
      if (principalId && (policy._principal_id !== principalId || policy._tenant_id !== route.address._tenant_id
        || policy._message_type !== route.messageType || route.destination._tenant_id !== policy._tenant_id)) {
        return false;
      }
      return policy._grant_id === grant.grant_id && policy._family_id === grant.family_id
        && policy._echo_endpoint_id === route.address._endpoint_id
        && policy._recipient_endpoint_id === route.destination._endpoint_id
        && policy._operations.includes(operation) && policy._expires_at > Date.now();
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}
