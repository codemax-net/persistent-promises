# Durable asynchronous operations with `importPersist`

`importPersist` provides a reusable boundary for running ordinary asynchronous functions
with durable result replay. The application describes its work as normal JavaScript
modules and functions. The wrapper supplies a stable identity for each call, checks
durable storage before execution, and records successful results for later reuse.

The idea applies to workflow engines, scheduled jobs, data pipelines, report generation,
provisioning, content processing, and other applications where completed work should
survive a process restart.

## Why this boundary matters

Business code often needs to make remote requests, perform expensive calculations, or
coordinate several steps. Persistence logic mixed into every operation makes those
functions harder to reuse and harder to understand. A wrapper at the module boundary
keeps the business operation focused on its inputs and result while a shared execution
layer handles replay.

The caller still writes ordinary asynchronous code:

```js
const operations = await importPersist(moduleUrl);
const summary = await operations.buildSummary(records);
```

The same call can return a previously fulfilled result or rethrow a previously recorded
exception after a restart. The operation itself does not need to know how records are
stored or how the storage key is constructed.

## How a call is identified

`importPersist` resolves the module specifier to a module URL, imports the module, and
wraps each function export in a `Proxy`. Non-function exports pass through unchanged.
For a wrapped call, the current implementation builds an identity from:

- The resolved module URL, including its query string
- The exported function name
- The call arguments
- An optional receiver context token

By default, `serializer` is `jsSignature`, a compact structural signature serializer, and
the default hash computes SHA-256 over the resulting string. `jsSignature` is intended
for call identity and hashing rather than as a lossless serialization format. It covers
primitives (including `-0` and `BigInt`), arrays, `Map`, `Set`, `Date`, `RegExp`,
`ArrayBuffer`, `Buffer` and typed arrays, `Error`, `Promise`, `WeakMap`, functions,
symbols, circular and shared references, and generic objects (by brand, constructor name,
`toString()` output, and own enumerable properties). Object key order is significant. A
throwing `toString()`, getter, or `Symbol.toStringTag` propagates as a serialization
error. As with any structural signature, distinct values can occasionally share a
signature, so supply a custom serializer when a different equivalence is required.

Callers can supply a different serializer and hash function when they need another
identity policy. For example, a serializer can normalize object keys if the application
considers their order irrelevant. Preserving key order by default matters because a
function can inspect it:

```js
Object.keys({ first: 1, second: 2 });  // ["first", "second"]
Object.keys({ second: 2, first: 1 });  // ["second", "first"]
```

Those objects produce different identities. The representation is based on serialized
structural data rather than full JavaScript object identity. Separate objects with the
same signature share an identity, so functions should not rely on reference equality
unless a custom serializer represents that distinction explicitly.

The module URL can carry stable execution context. A generic example might look like
this:

```js
const moduleUrl = new URL(
  "./report-operations.mjs?workflow=monthly-close&account=account-42",
  import.meta.url,
).href;

const reports = await importPersist(moduleUrl);
const summary = await reports.buildSummary(sourceRecords);
```

Calls with the same resolved module URL, export name, serialized arguments, and receiver
context token share an identity. Different workflow or account parameters produce
separate identities. A behavior change that should create fresh results needs a new
module URL or an explicit version component in that URL.

The full call receiver (`thisArg`) is not part of the identity. A receiver can provide a
stable token through the exported `sPersistentContext` symbol. Functions whose output
depends on other receiver state should represent that state in the token, explicit
arguments, or module URL.

## What happens during execution

For a wrapped call, the execution layer follows this sequence:

1. Build the call identity and read the corresponding storage record.
2. If `rerunNeeded({ moduleUrl, operation, args, receiverContext })` returns true, skip
   the stored-record checks below and continue at step 7, so the operation runs again
   and a fresh outcome replaces the stored record.
3. If the record is fulfilled, return its caller-owned value.
4. If the record is rejected, rethrow its saved exception.
5. If an identical call is already running in this process, wait for that promise and
   return its result.
6. If the record is pending, the outcome of an earlier run is unknown. The pending
   record stores the `isIdempotent({ moduleUrl, operation, args, receiverContext })`
   decision made when it was written. If that recorded decision is true, the call may
   run again; otherwise throw `UnknownOutcomeError`.
7. Write a `pending` record (including the `isIdempotent` decision), then invoke the
   original function with its call-site receiver or source module namespace, along with
   the original arguments.
8. If it succeeds, store a fulfilled record before returning the result. If it throws,
   serialize and store a rejected record before rethrowing the original exception.

Storing the result before returning means the caller only observes success after the
persistence write succeeds. Writing the pending record first means an interrupted call
leaves evidence, so a later process raises `UnknownOutcomeError` rather than silently
repeating non-idempotent work. The error carries the key, call identity, and pending
record so the caller can verify the outcome and update the storage record directly.
Storing a rejected record before rethrowing lets later calls reproduce the failure
without executing the function again. The in-flight map avoids duplicate execution for
identical calls that overlap inside one process. Durable storage lets a later process
replay completed calls without invoking their functions again.

## A function result is a checkpoint

Each wrapped function call forms a checkpoint at its function boundary. When execution
restarts, the wrapper checks for that call's fulfilled or rejected record. A fulfilled
record returns its result. A rejected record throws its saved exception. A pending record
means the previous attempt started but did not finish; if the pending record was not marked
idempotent, the wrapper raises `UnknownOutcomeError` until the caller verifies the outcome
and updates the storage record. If no record exists, it invokes the function from its
beginning.

This records completed function results. It does not capture a JavaScript stack, local
variables, or the position of an unfinished function between `await` statements. Long
workflows can be structured as smaller operations so each completed step becomes an
independently replayable checkpoint.

For example, a data workflow might persist `loadSource`, `normalizeRecords`, and
`publishReport` as separate calls. If normalization completed and its result was stored,
a later run can reuse that result and continue with the next operation.

## Guarantees and limits

Replay depends on the storage adapter being durable and available. Storage `get` and
`set` methods may be synchronous or return promises. The importer awaits either form,
and an asynchronous `set` should resolve only after the record is durable. The adapter
must return records owned by the caller and take a snapshot before its `set` method
returns or resolves. The REST adapter uses JSON serialization and parsing to provide
that ownership. Other adapters can use a faster or richer representation. Concurrent
callers sharing one in-flight operation receive the same result object reference, so
callers should treat such results as immutable.

Thrown errors are stored as rejected records and replayed on later calls with the same
identity. This means transient failures remain cached until the record is cleared or the
identity changes. Error records preserve the constructor name, `name`, `message`, and
`stack`. Custom error constructors must be registered on `globalThis` by constructor
name. Additional properties, `cause`, and `AggregateError.errors` are not preserved. A
process crash after an external side effect succeeds but before its result or error is
stored leaves a pending record; the next call raises `UnknownOutcomeError` instead of
silently repeating the side effect, unless that pending record was marked idempotent by
`isIdempotent`. Operations that change external systems should use the same durable call
identity as an idempotency key where the external service supports it. A transactional
outbox or a transaction shared with the effect can provide stronger coordination when
needed.

The in-flight map exists only in one process. Multiple workers can still execute the
same missing call at the same time unless the storage adapter or the operation provides
cross-process coordination. The library was designed with `@codemax/storage`-style
backends in mind, where cross-process locking and atomic writes belong to the storage
layer. A durable fulfilled or rejected record prevents later re-execution after it has
been written, but the library itself does not create a distributed lock.

Because identity is based on the module URL, export name, and arguments, reusing an
identity means intentionally reusing its prior result. A function that reads changing
external data will not refresh that data for the same identity after a result has been
fulfilled. Include a meaningful revision, input version, or other freshness boundary
when the data should be read again.

## Design guidelines

- Keep every value that changes an operation's result in its explicit arguments or
  module URL context.
- Use stable, non-secret URL parameters to separate tenants, workflows, or execution
  stages.
- Change the module URL version when changed behavior should invalidate earlier results.
- Prefer functions with explicit inputs and JSON-compatible outputs.
- Give external side effects idempotency keys derived from the durable call identity
  when supported.
- Divide long workflows at meaningful operation boundaries so completed steps can be
  replayed independently.
- Choose storage scope and durability to match the application's isolation and recovery
  requirements.