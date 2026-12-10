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
  const created = { tail: Promise.resolve(), generation: 0, disposing: false, disposePromise: null, leases: 0, worker: null, workerReady: null, workerExits: new Set(), nextRequestId: 1, pending: new Map() };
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

const rejectPending = (scheduler, message) => {
  for (const { reject } of scheduler.pending.values()) {
    const error = new Error(message);
    error.outcomeUnknown = true;
    reject(error);
  }
  scheduler.pending.clear();
};

const createProjectWorker = (scheduler) => {
  let worker;
  try {
    worker = new Worker(workerUrl);
  } catch (error) {
    return Promise.reject(error);
  }
  scheduler.worker = worker;
  const untrack = trackWorker(scheduler, worker);
  let readyResolve;
  let readyReject;
  let ready = false;
  scheduler.workerReady = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  worker.on("message", (message) => {
    if (message.ready) {
      ready = true;
      worker.unref();
      readyResolve();
      return;
    }
    const pending = scheduler.pending.get(message.id);
    if (!pending) return;
    scheduler.pending.delete(message.id);
    if (scheduler.pending.size === 0) worker.unref();
    if (message.error) {
      const error = new Error(message.error.message);
      error.outcomeUnknown = true;
      pending.reject(error);
    } else pending.resolve(message);
  });
  worker.once("error", (error) => {
    if (ready) error.outcomeUnknown = true;
    readyReject(error);
    if (ready) rejectPending(scheduler, error.message);
  });
  worker.once("exit", (code) => {
    untrack();
    if (scheduler.worker === worker) {
      scheduler.worker = null;
      scheduler.workerReady = null;
    }
    const message = `Work-context worker exited without a result (code ${code})`;
    const error = new Error(message);
    if (ready) error.outcomeUnknown = true;
    readyReject(error);
    if (ready) rejectPending(scheduler, message);
  });
  return scheduler.workerReady;
};

const ensureProjectWorker = async (scheduler) => {
  if (!scheduler.worker) await createProjectWorker(scheduler);
  else await scheduler.workerReady;
  return scheduler.worker;
};

const executeInWorker = async (scheduler, tool, args, context, options) => {
  const worker = await ensureProjectWorker(scheduler);
  const id = scheduler.nextRequestId;
  scheduler.nextRequestId += 1;
  return new Promise((resolve, reject) => {
    scheduler.pending.set(id, { resolve, reject });
    try {
      worker.ref();
      worker.postMessage({ id, tool, args, context: workerContext(context), ...(options ? { options } : {}) });
    } catch (error) {
      scheduler.pending.delete(id);
      if (scheduler.pending.size === 0) worker.unref();
      reject(error);
    }
  });
};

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

const disposeScheduler = (project, scheduler) => {
  if (scheduler.disposePromise) return scheduler.disposePromise;
  scheduler.disposing = true;
  scheduler.generation += 1;
  scheduler.disposePromise = (async () => {
    await scheduler.tail;
    let terminationError;
    try {
      if (scheduler.worker) await scheduler.worker.terminate();
    } catch (error) {
      terminationError = error;
    } finally {
      while (scheduler.workerExits.size > 0) await Promise.allSettled([...scheduler.workerExits]);
      if (projectSchedulers.get(project) === scheduler) projectSchedulers.delete(project);
    }
    if (terminationError) throw terminationError;
  })();
  return scheduler.disposePromise;
};

export async function disposeToolWorkers(context) {
  const project = projectKey(context);
  const scheduler = projectSchedulers.get(project);
  if (!scheduler) return;
  scheduler.leases = 0;
  await disposeScheduler(project, scheduler);
}

export async function warmToolWorkers(context) {
  const project = projectKey(context);
  let scheduler = schedulerFor(project);
  if (scheduler.disposing) {
    await scheduler.disposePromise;
    scheduler = schedulerFor(project);
  }
  scheduler.leases += 1;
  try {
    await ensureProjectWorker(scheduler);
  } catch (error) {
    scheduler.leases -= 1;
    throw error;
  }
  let released = false;
  return {
    async dispose() {
      if (released) return;
      released = true;
      scheduler.leases = Math.max(0, scheduler.leases - 1);
      if (scheduler.leases === 0) await disposeScheduler(project, scheduler);
    },
  };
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
