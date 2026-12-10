import { readFile } from "node:fs/promises";

import { MCPToolRegistry, toMCPToolError, toMCPToolResult } from "@xpell/mcp";
import { z } from "zod";

const id = z.string().uuid().max(36);
const name = z.string().min(1).max(64);
const sendTextBytes = 31 * 1024;
const receiveOutputBytes = 64 * 1024;
const messageText = z.string().min(1).max(sendTextBytes - 2);
const empty = z.strictObject({});
const messageRef = z.strictObject({ message_id: id });
const pending = z.strictObject({
  _status: z.literal("pending"), action_id: id, expires_at: z.number(),
  operation: z.enum(["send", "claim-inbox", "ack-processed"]),
  terms: z.strictObject({ recipient: name.optional(), text: messageText.optional(), message_id: id.optional() }),
});
const pendingInbox = pending.extend({ terms: z.strictObject({ message_id: id.optional() }) });
const message = z.strictObject({ message_id: id, sender: name, text: z.string().max(receiveOutputBytes).optional() });
const executed = {
  send: z.strictObject({ message_id: id }),
  "claim-inbox": z.strictObject({ message_id: id.optional(), empty: z.literal(true).optional() }),
  "ack-processed": z.strictObject({ message_id: id, receipt_id: id, delivery_state: z.literal("processed") }),
};
const cardUri = "ui://xnet-echo/action.html";
const cardType = "text/html;profile=mcp-app";

export async function createEchoRegistry(module, { prepare, decide, standing }) {
  const card = await readFile(new URL("./action-card.html", import.meta.url), "utf8");
  const actorName = module.identity?.name ?? "Echo";
  const recipients = module.recipients;
  const definitions = [
    ["list-agents", "read", `List the agents ${actorName} is configured to message.`, empty,
      z.strictObject({ agents: z.array(name).max(recipients.length) })],
    ["read-inbox", "read", `Read ${actorName}'s approved inbox claim.`, empty,
      z.strictObject({ messages: z.array(message).max(1) })],
    ["delivery-status", "read", `Check delivery and processing receipt for a message ${actorName} sent or received.`, messageRef,
      z.strictObject({ message_id: id, delivery_state: name, receipt_id: id.optional() })],
    ["send", "write", `Propose sending a message from ${actorName} for owner review.`,
      z.strictObject({ recipient: recipients.length === 1 ? z.literal(recipients[0]) : z.enum(recipients), text: messageText }), pending],
    ["claim-inbox", "write", `Propose claiming one message for ${actorName} for owner review.`, empty, pendingInbox],
    ["ack-processed", "write", `Propose acknowledging processing of ${actorName}'s claimed message for owner review.`, messageRef, pendingInbox],
  ].map(([op, effect, description, input, output]) => ({
    op, effect, name: `echo_${op.replaceAll("-", "_")}`, description, input, output, standing: false,
  }));
  if (module.identity) {
    definitions.push({
      op: "profile", effect: "read", name: "xnet_profile",
      description: "Return the XNet profile for the authenticated connection.",
      input: empty, output: z.strictObject({ id, name: z.string().min(1).max(128) }),
    });
  }
  if (standing) {
    for (const tool of definitions.filter(({ effect }) => effect === "write")) {
      definitions.push({
        ...tool,
        standing: true,
        name: `${tool.name}_standing`,
        description: `Run Echo ${tool.op} under an owner-configured standing messaging grant. Transport only.`
          + (tool.op === "send" ? " Reuse the same message_key UUID when retrying the same send." : ""),
        input: tool.op === "send" ? tool.input.extend({ recipient: z.literal(standing.recipient), message_key: id }) : tool.input,
      });
    }
  }

  const oauth = (effect) => [{ type: "oauth2", scopes: [`xpell:${effect}`] }];
  const registry = new class extends MCPToolRegistry {
    registerWithServer(server, view) {
      if (!view) return;
      const selected = new Set(this.select({}, view._context).map(({ _name }) => _name));
      for (const tool of definitions) {
        if (!selected.has(tool.name)) continue;
        const read = tool.effect === "read";
        const review = !read && !tool.standing;
        // XMCP still validates and dispatches the tool. Register per-tool metadata for ChatGPT.
        server.registerTool(tool.name, {
          description: tool.description, inputSchema: tool.input,
          outputSchema: tool.standing ? executed[tool.op] : tool.output,
          annotations: { readOnlyHint: read, destructiveHint: false, openWorldHint: false },
          _meta: {
            securitySchemes: oauth(tool.effect),
            ...(tool.op === "profile" && { "openai/profile": true }),
            ...(review && { ui: { resourceUri: cardUri } }),
          },
        }, async (args, ctx) => {
          try {
            const actor = { _auth: ctx.http?.authInfo?.extra };
            if (tool.standing && !await standing.permits(tool.op)) {
              throw new Error("An active standing messaging grant is required for this operation.");
            }
            const result = await this.invokeResult(tool.name, args, actor);
            if (!tool.standing) return result;

            // XMCP only prepares. The host rechecks standing authority before deciding the exact Action.
            const action = await standing.confirm(result.structuredContent.action_id);
            if (action?.status !== "executed") {
              throw new Error("Standing Action did not complete. Check delivery status before retrying.");
            }
            const projected = executed[tool.op].safeParse(action.result);
            if (!projected.success) throw new Error("Standing Action result is unavailable. Check delivery status.");
            return toMCPToolResult(projected.data);
          } catch (error) {
            return toMCPToolError(error);
          }
        });
      }

      if (!selected.has("echo_send")) return;
      server.registerResource("echo-action", cardUri, { mimeType: cardType }, async () => ({
        contents: [{ uri: cardUri, mimeType: cardType, text: card }],
      }));
      for (const decision of ["confirm", "cancel"]) {
        server.registerTool(`echo_${decision}_action`, {
          description: `Apply the ${decision} button decision to the stored Echo Action.`,
          inputSchema: z.strictObject({ action_id: id }),
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          _meta: { ui: { visibility: ["app"] }, securitySchemes: oauth("write") },
        }, async ({ action_id }, ctx) => {
          try {
            if (module.permits(ctx.http?.authInfo?.extra, "write")) {
              const result = await decide(action_id, decision);
              if (result) return toMCPToolResult({
                action_id, status: result.status, result: result.result,
              });
            }
            throw new Error("No matching pending Echo Action for this grant.");
          } catch (error) {
            return toMCPToolError(error);
          }
        });
      }
    }
  }();

  for (const tool of definitions) {
    const write = tool.effect === "write";
    const largeSend = tool.op === "send";
    const largeRead = tool.op === "read-inbox";
    const recipient = recipients.reduce((longest, current) =>
      Buffer.byteLength(JSON.stringify(current)) > Buffer.byteLength(JSON.stringify(longest)) ? current : longest);
    const sendWrapper = { recipient, text: "",
      ...(tool.standing && { message_key: "00000000-0000-4000-8000-000000000000" }) };
    registry.expose({
      _name: tool.name, _module: module._name, _op: tool.op, _effect: tool.effect,
      _permission: write ? "runtime:write" : "runtime:read",
      _description: tool.description,
      _input_schema: tool.input, _output_schema: tool.output,
      _authorize: (actor) => module.permits(actor, tool.effect),
      ...((largeSend || largeRead) && {
        _limits: {
          _max_output_bytes: receiveOutputBytes,
          _max_string_chars: largeRead ? receiveOutputBytes : sendTextBytes,
          ...(largeSend && { _max_input_bytes: sendTextBytes + Buffer.byteLength(JSON.stringify(sendWrapper)) - 2 }),
        },
      }),
      _project: write
        ? ({ _status, action_id, operation, expires_at, terms: { recipient, text, message_id } }) => ({
          _status, action_id, operation, expires_at,
          terms: { ...(recipient && { recipient }), ...(text && { text }), ...(message_id && { message_id }) },
        })
        : (result) => result,
      ...(write && { _prepare: ({ _arguments }) => prepare(tool.op, _arguments, tool.standing) }),
    });
  }
  registry.seal();
  return registry;
}
