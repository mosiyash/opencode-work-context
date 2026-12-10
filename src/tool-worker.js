import { parentPort, workerData } from "node:worker_threads";
import tools, { createToolDefinitions } from "./tool-definitions.js";

const context = {
  ...workerData.context,
  metadata: () => {},
};

try {
  const definitions = workerData.options ? createToolDefinitions(workerData.options) : tools;
  const definition = definitions[workerData.tool];
  if (!definition) throw new Error(`Unknown work-context tool: ${workerData.tool}`);
  const result = await definition.execute(workerData.args, context);
  const payload = JSON.parse(JSON.stringify({ result }));
  parentPort.postMessage(payload);
} catch (error) {
  parentPort.postMessage({
    error: {
      message: error instanceof Error ? error.message : String(error),
    },
  });
} finally {
  parentPort.close();
}
