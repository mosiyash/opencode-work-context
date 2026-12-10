import path from "node:path";
import { Worker, isMainThread } from "node:worker_threads";
import { ERROR_CODES } from "./errors.js";

const workerUrl = new URL("./tool-worker.js", import.meta.url);
const projectSchedulers = new Map();

const workerContext = (context) => ({
  directory: context.directory,
  worktree: context.worktree,
  sessionID: context.sessionID,
});

const failure = (message = "Work-context worker execution failed", code = ERROR_CODES.STORAGE_ERROR) => {
  const result = { ok: false, error: { code, message, details: {} } };
  return { title: "work-context", output: JSON.stringify(result), metadata: { ok: false, code: result.error.code } };
};

const projectKey = (context) => path.resolve(context.worktree === "/" ? context.directory : (context.worktree || context.directory));

const cancelled = () => {
  const error = new Error("Tool execution was cancelled before it started");
  error.cancelled = true;
  return error;
};

const schedulerFor = (project) => {
  const existing = projectSchedulers.get(project);
  if (existing) return existing;
  const created = { tail: Promise.resolve(), generation: 0, disposing: false, workerExits: new Set() };
  projectSchedulers.set(project, created);
  return created;
};

const trackWorker = (scheduler, worker) => {
  let resolveExit;
  const exit = new Promise((resolve) => { resolveExit = resolve; });
  scheduler.workerExits.add(exit);
  return () => {
    scheduler.workerExits.delete(exit);
    resolveExit();
  };
};

const executeInWorker = (scheduler, tool, args, context, options) => new Promise((resolve, reject) => {
  let worker;
  try {
    worker = new Worker(workerUrl, {
      workerData: { tool, args, context: workerContext(context), ...(options ? { options } : {}) },
    });
  } catch (error) {
    reject(error);
    return;
  }
  const untrack = trackWorker(scheduler, worker);
  let settled = false;
  worker.once("message", (message) => {
    settled = true;
    if (message.error) {
      const error = new Error(message.error.message);
      error.outcomeUnknown = true;
      reject(error);
      return;
    }
    resolve(message);
    try { Promise.resolve(worker.terminate()).catch(() => {}); } catch {}
  });
  worker.once("error", (error) => {
    settled = true;
    error.outcomeUnknown = true;
    reject(error);
  });
  worker.once("exit", (code) => {
    untrack();
    if (!settled) {
      const error = new Error(`Work-context worker exited without a result (code ${code})`);
      error.outcomeUnknown = true;
      reject(error);
    }
  });
});

const schedule = (context, execute) => {
  const project = projectKey(context);
  const scheduler = schedulerFor(project);
  const signal = context.abort;
  if (scheduler.disposing || signal?.aborted) return Promise.reject(cancelled());
  const generation = scheduler.generation;
  const previous = scheduler.tail;
  let started = false;
  const operation = previous.catch(() => {}).then(() => {
    if (scheduler.disposing || scheduler.generation !== generation || signal?.aborted) throw cancelled();
    started = true;
    return execute(scheduler);
  });
  scheduler.tail = operation.catch(() => {});
  if (!signal) return operation;
  return new Promise((resolve, reject) => {
    const onAbort = () => { if (!started) reject(cancelled()); };
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
};

export async function disposeToolWorkers(context) {
  const project = projectKey(context);
  const scheduler = projectSchedulers.get(project);
  if (!scheduler) return;
  scheduler.disposing = true;
  scheduler.generation += 1;
  await scheduler.tail;
  while (scheduler.workerExits.size > 0) await Promise.allSettled([...scheduler.workerExits]);
  if (projectSchedulers.get(project) === scheduler) projectSchedulers.delete(project);
}

export function offloadToolDefinitions(definitions, { workerOptions } = {}) {
  if (!isMainThread) return definitions;
  return Object.fromEntries(Object.entries(definitions).map(([name, definition]) => [name, {
    ...definition,
    execute: async (args, context) => {
      try {
        const options = workerOptions?.(name, context);
        const { result } = await schedule(context, (scheduler) => executeInWorker(scheduler, name, args, context, options));
        return result;
      } catch (error) {
        if (error?.cancelled) return failure("Tool execution was cancelled before it started", ERROR_CODES.TOOL_EXECUTION_CANCELLED);
        if (name === "work_context_doctor_delivery") return failure("Delivery doctor could not complete safely");
        if (error?.outcomeUnknown) return failure(
          "Tool execution outcome is unknown; inspect work-context state before retrying",
          ERROR_CODES.TOOL_EXECUTION_OUTCOME_UNKNOWN,
        );
        return failure();
      }
    },
  }]));
}
