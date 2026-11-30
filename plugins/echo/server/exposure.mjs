import { z } from "zod";

const id = z.string().uuid().max(36);
const name = z.string().min(1).max(64);
const messageText = z.string().min(1).max(1000);
const empty = z.strictObject({});
const messageRef = z.strictObject({ message_id: id });
const pending = z.strictObject({ _status: z.literal("pending"), action_id: id, expires_at: z.number() });
const message = z.strictObject({ message_id: id, sender: name, text: z.string().max(1000).optional() });

export function exposeEcho(registry, module, actions) {
  const definitions = [
    ["list-agents", "read", "List the agents Echo is configured to message.", empty,
      z.strictObject({ agents: z.array(name).max(1) })],
    ["read-inbox", "read", "Read Echo's current approved inbox claim. Prepare a claim to check for a new message.", empty,
      z.strictObject({ messages: z.array(message).max(1) })],
    ["delivery-status", "read", "Check delivery and processing receipt for a message Echo sent or received.", messageRef,
      z.strictObject({ message_id: id, delivery_state: name, receipt_id: id.optional() })],
    ["send", "write", "Prepare an owner Action to send a text message from Echo. Report the pending Action ID.",
      z.strictObject({ recipient: z.literal(module.recipient), text: messageText }), pending],
    ["claim-inbox", "write", "Prepare an owner Action to claim one message for Echo's inbox. Report the pending Action ID.", empty, pending],
    ["ack-processed", "write", "Prepare an owner Action to acknowledge Echo processed its claimed message. Report the pending Action ID.",
      messageRef, pending],
  ];

  for (const [op, effect, description, input, output] of definitions) {
    const write = effect === "write";
    registry.expose({
      _name: `echo_${op.replaceAll("-", "_")}`,
      _module: "xnet-echo",
      _op: op,
      _effect: effect,
      _permission: write ? "runtime:write" : "runtime:read",
      _description: description,
      _input_schema: input,
      _output_schema: output,
      _authorize: (actor) => module.permits(actor, effect),
      _project: write
        ? ({ _status, action_id, expires_at }) => ({ _status, action_id, expires_at })
        : (result) => result,
      ...(write && { _prepare: ({ _arguments, _actor }) => {
        if (!module.permits(_actor, "write")) throw new Error("Echo write scope required");
        if (op === "ack-processed") {
          const claim = module.currentClaim();
          if (!claim || claim.message_id !== _arguments.message_id) throw new Error("No current Echo claim");
          return actions.prepare(op, {
            ..._arguments, attempt_id: claim.dispatch._attempt_id, receipt_id: claim.receipt_id,
          }, claim.dispatch._claim_expires_at);
        }
        return actions.prepare(op, _arguments);
      } }),
    });
  }
  registry.seal();
}
