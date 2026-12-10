import { Worker, isMainThread } from "node:worker_threads";
import { ERROR_CODES } from "./errors.js";

const workerUrl = new URL("./tool-worker.js", import.meta.url);

const workerContext = (context) => ({
  directory: context.directory,
  worktree: context.worktree,
  sessionID: context.sessionID,
});

const failure = (message = "Work-context worker execution failed") => {
  const result = { ok: false, error: { code: ERROR_CODES.STORAGE_ERROR, message, details: {} } };
  return { output: JSON.stringify(result), metadata: { code: result.error.code } };
};

const executeInWorker = (tool, args, context, options) => new Promise((resolve, reject) => {
  const worker = new Worker(workerUrl, {
    workerData: { tool, args, context: workerContext(context), ...(options ? { options } : {}) },
  });
  let settled = false;
  worker.once("message", (message) => {
    settled = true;
    if (message.error) reject(new Error(message.error.message));
    else resolve(message);
  });
  worker.once("error", (error) => {
    settled = true;
    reject(error);
  });
  worker.once("exit", (code) => {
    if (!settled) reject(new Error(`Work-context worker exited without a result (code ${code})`));
  });
});

export function offloadToolDefinitions(definitions, { workerOptions } = {}) {
  if (!isMainThread) return definitions;
  return Object.fromEntries(Object.entries(definitions).map(([name, definition]) => [name, {
    ...definition,
    execute: async (args, context) => {
      try {
        const options = workerOptions?.(name, context);
        const { result, metadataCalls } = await executeInWorker(name, args, context, options);
        for (const payload of metadataCalls) {
          try { await context.metadata(payload); } catch {}
        }
        return result;
      } catch {
        return failure(name === "work_context_doctor_delivery" ? "Delivery doctor could not complete safely" : undefined);
      }
    },
  }]));
}
