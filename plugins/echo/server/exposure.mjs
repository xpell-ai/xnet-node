import { readFile } from "node:fs/promises";

import { MCPToolRegistry, toMCPToolError, toMCPToolResult } from "@xpell/mcp";
import { z } from "zod";

const id = z.string().uuid().max(36);
const name = z.string().min(1).max(64);
const messageText = z.string().min(1).max(1000);
const empty = z.strictObject({});
const messageRef = z.strictObject({ message_id: id });
const pending = z.strictObject({
  _status: z.literal("pending"), action_id: id, expires_at: z.number(),
  operation: z.enum(["send", "claim-inbox", "ack-processed"]),
  terms: z.strictObject({ recipient: name.optional(), text: messageText.optional(), message_id: id.optional() }),
});
const message = z.strictObject({ message_id: id, sender: name, text: z.string().max(1000).optional() });
const cardUri = "ui://xnet-echo/action.html";
const cardType = "text/html;profile=mcp-app";

export async function createEchoRegistry(module, prepare, decide) {
  const card = await readFile(new URL("./action-card.html", import.meta.url), "utf8");
  const definitions = [
    ["list-agents", "read", "List the agents Echo is configured to message.", empty,
      z.strictObject({ agents: z.array(name).max(1) })],
    ["read-inbox", "read", "Read Echo's approved inbox claim.", empty,
      z.strictObject({ messages: z.array(message).max(1) })],
    ["delivery-status", "read", "Check delivery and processing receipt for a message Echo sent or received.", messageRef,
      z.strictObject({ message_id: id, delivery_state: name, receipt_id: id.optional() })],
    ["send", "write", "Propose sending a message from Echo for owner review.",
      z.strictObject({ recipient: z.literal(module.recipient), text: messageText }), pending],
    ["claim-inbox", "write", "Propose claiming one message for Echo for owner review.", empty, pending],
    ["ack-processed", "write", "Propose acknowledging processing of Echo's claimed message for owner review.", messageRef, pending],
  ].map(([op, effect, description, input, output]) => ({
    op, effect, name: `echo_${op.replaceAll("-", "_")}`, description, input, output,
  }));

  const oauth = (effect) => [{ type: "oauth2", scopes: [`xpell:${effect}`] }];
  const registry = new class extends MCPToolRegistry {
    registerWithServer(server, view) {
      if (!view) return;
      const selected = new Set(this.select({}, view._context).map(({ _name }) => _name));
      for (const tool of definitions) {
        if (!selected.has(tool.name)) continue;
        const read = tool.effect === "read";
        // XMCP still validates and dispatches the tool. Register per-tool metadata for ChatGPT.
        server.registerTool(tool.name, {
          description: tool.description, inputSchema: tool.input, outputSchema: tool.output,
          annotations: { readOnlyHint: read, destructiveHint: false, openWorldHint: false },
          _meta: { securitySchemes: oauth(tool.effect), ...(!read && { ui: { resourceUri: cardUri } }) },
        }, async (args, ctx) => {
          try {
            return toMCPToolResult(await this.invoke(tool.name, args, { _auth: ctx.http?.authInfo?.extra }));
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
    registry.expose({
      _name: tool.name, _module: "xnet-echo", _op: tool.op, _effect: tool.effect,
      _permission: write ? "runtime:write" : "runtime:read",
      _description: tool.description,
      _input_schema: tool.input, _output_schema: tool.output,
      _authorize: (actor) => module.permits(actor, tool.effect),
      _project: write
        ? ({ _status, action_id, operation, expires_at, terms: { recipient, text, message_id } }) => ({
          _status, action_id, operation, expires_at,
          terms: { ...(recipient && { recipient }), ...(text && { text }), ...(message_id && { message_id }) },
        })
        : (result) => result,
      ...(write && { _prepare: ({ _arguments }) => prepare(tool.op, _arguments) }),
    });
  }
  registry.seal();
  return registry;
}
