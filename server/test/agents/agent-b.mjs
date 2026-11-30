import { runAgent } from "./test-agent.mjs";

await runAgent("agent-b", process.argv.slice(2));
