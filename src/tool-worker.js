import { parentPort, workerData } from "node:worker_threads";
import tools, { createToolDefinitions } from "./tool-definitions.js";

const metadataCalls = [];
const context = {
  ...workerData.context,
  metadata: async (payload) => { metadataCalls.push(payload); },
};

try {
  const definitions = workerData.options ? createToolDefinitions(workerData.options) : tools;
  const definition = definitions[workerData.tool];
  if (!definition) throw new Error(`Unknown work-context tool: ${workerData.tool}`);
  const result = await definition.execute(workerData.args, context);
  parentPort.postMessage({ result, metadataCalls });
} catch (error) {
  parentPort.postMessage({
    error: {
      message: error instanceof Error ? error.message : String(error),
    },
  });
} finally {
  parentPort.close();
}
