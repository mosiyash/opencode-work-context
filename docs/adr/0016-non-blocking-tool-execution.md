# ADR-0016: Non-blocking tool execution boundary

- Status: Proposed
- Date: 2026-12-10
- Deciders: OpenCode

## Context

The filesystem domain core intentionally uses synchronous filesystem and Git
operations to keep transaction, recovery, and lock ordering explicit. OpenCode
previously invoked that core directly on the plugin event loop. A storage scan,
projection rebuild, or Git publication could therefore pause input and rendering
for every session hosted by the same OpenCode process.

Converting the domain core and all transaction callbacks to asynchronous APIs
would touch every operation and materially increase the risk of changing atomicity
or lock behavior. Optimizing individual heavy tools would also leave the shared
execution path vulnerable when storage size or Git latency increases.

## Proposed decision

Server-plugin tool descriptors execute in a worker thread. The worker imports the
same tool definitions and runs the existing synchronous domain operation there.
Only structured tool arguments, project/session context, runtime evidence, and
the structured result cross the worker boundary.

The filesystem locks, transaction journal, Git index guards, stable result shape,
and domain error codes remain owned by the existing domain implementation.
Tool output carries the complete structured result for the model. Returned tool
metadata is deliberately bounded to success state and stable error code; the
complete result is not duplicated into metadata or sent through an additional
metadata callback. Calls for one project are queued to retain same-process
serialization; filesystem locks continue to protect against other processes.
Equivalent project paths use one normalized queue. Calls cancelled before worker
startup never mutate state. Plugin disposal invalidates queued calls and waits for
an already running mutation and worker cleanup to reach a safe domain boundary;
it does not terminate in-flight domain work.

Worker startup failure is reported as `STORAGE_ERROR`. A failure after a worker
starts is reported as `TOOL_EXECUTION_OUTCOME_UNKNOWN` because a mutation may
already be durable; callers must inspect state before retrying. Neither case falls
back to synchronous execution on the plugin event loop.

## Consequences

- Slow work-context operations no longer block input or rendering in other
  sessions hosted by the same OpenCode process.
- Domain methods remain synchronous and continue to support direct library use.
- Each tool call pays worker startup and module-loading overhead; this favors UI
  responsiveness over minimum latency for very small operations.
- Same-project calls retain their prior serialization while different projects
  may execute concurrently.
- Plugin hooks outside tool execution remain separate optimization boundaries.

## Alternatives considered

### Convert the domain core to asynchronous APIs

Deferred because it changes transaction composition throughout the package and
is substantially harder to verify without altering semantics.

### Optimize only known heavy operations

Rejected because all tools share synchronous storage initialization and because
future tools could reintroduce event-loop stalls.

### Fall back to inline execution when a worker fails

Rejected because a fallback would restore the exact UI-freezing failure mode that
the boundary is intended to prevent.
