import { parentPort } from "node:worker_threads";
import tools, { createToolDefinitions } from "./tool-definitions.js";

parentPort.on("message", async ({ id, tool, args, context: workerContext, options }) => {
  try {
    const context = { ...workerContext, metadata: () => {} };
    const definitions = options ? createToolDefinitions(options) : tools;
    const definition = definitions[tool];
    if (!definition) throw new Error(`Unknown work-context tool: ${tool}`);
    const result = await definition.execute(args, context);
    const payload = JSON.parse(JSON.stringify({ id, result }));
    parentPort.postMessage(payload);
  } catch (error) {
    parentPort.postMessage({
      id,
      error: {
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }
});

parentPort.postMessage({ ready: true });
