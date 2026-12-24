# `@codemax/persistent-promises`

`@codemax/persistent-promises` is a small, browser-compatible ES module for adding
durable result replay to ordinary asynchronous module exports. It uses Web Crypto for
hashing and has no other runtime dependencies. It supplies the execution wrapper.
Applications supply contextual storage and can replace the serializer or hash policy.

## Install

```sh
npm install git+https://github.com/codemax-net/persistent-promises.git
```

After installation, the package name is `@codemax/persistent-promises`.

The core has no dependency on a particular database, REST server, tenant model, or
business domain.

## How it works

A call is identified by a stable key built from the resolved module URL (including its
query string), the exported function name, the call arguments, and an optional
receiver context token. By default the serializer `jsSignature` turns that identity into a
signature string, and SHA-256 hashes it into a storage key. Change the module URL query
parameters, the arguments, or the receiver token when you want a fresh execution.

When a wrapped function is called, the importer:

1. Builds the call identity and key.
2. If the same key is already running in this importer instance, waits for that promise.
3. Reads the record from storage. A fulfilled record returns its saved value; a rejected
   record rethrows the saved error. Neither calls the original function.
4. Otherwise invokes the function with the caller's receiver (or the source module), then
   stores either a fulfilled record with the result or a rejected record with the
   serialized error, and only then returns or rethrows.

Function exports are wrapped in a `Proxy`; non-function exports pass through unchanged.
A record is written once per identity and replayed thereafter, so the same call gives the
same result across restarts without re-running the work. The in-flight map only coalesces
overlapping calls inside one importer instance.

Persistence is deliberately delegated to the storage adapter. A typical application uses
an adapter backed by a durable store with its own cross-process locking and transactions —
for example a `@codemax/storage`-style backend — so cooperating workers can coordinate the
same key without the library needing a distributed lock. A plain in-memory or
lock-free adapter provides single-process replay only; with several workers, each may
execute the same missing call concurrently unless the storage layer or the operation
provides its own coordination.

## Basic use

```js
import {
  createPersistentImporter,
  sPersistentContext,
} from "@codemax/persistent-promises";

const records = new Map();
const storage = {
  async get(key) {
    return records.get(key);
  },
  async set(key, record) {
    records.set(key, structuredClone(record));
  },
};

const importPersist = createPersistentImporter({
  storageForModule: () => storage,
});
const moduleUrl = new URL("./operations.mjs?workflow=monthly-close", import.meta.url);
const operations = await importPersist(moduleUrl);
const result = await operations.buildSummary(input);
```

The base call identity uses the resolved module URL, export name, and arguments. A
receiver's optional `sPersistentContext` token also contributes to identity. Change the
module URL when the module's behavior or execution context should produce a new
identity.

## Execution behavior

- Function exports are wrapped in a `Proxy`. Other exports are returned unchanged.
- A fulfilled record is returned without calling the original function.
- A rejected record rethrows the saved error without calling the original function.
- Identical calls already in progress in the same importer instance share one promise.
- Failed calls are stored as rejected records and replayed on later calls with the same
  identity. Clear or replace that record, or use a different identity, to retry a
  recorded failure.
- The in-flight map is local to one importer instance. Cross-process and multi-worker
  coordination belongs to the storage adapter, for example a `@codemax/storage`-style
  backend with locking; a lock-free adapter still lets separate workers execute the same
  missing call concurrently.
- Storage owns the persistence copy. A fulfilled call returns its original result, while
  replay returns the caller-owned value supplied by `storage.get`.

Concurrent callers that share one in-flight operation receive the same result object
reference. Treat results as immutable when using in-flight coalescing.

Durable replay does not capture an unfinished JavaScript stack. If a process stops
before a fulfilled or rejected record is stored, the next call starts the function
again. External side effects should use idempotency keys or another coordination
mechanism when repeating the effect would be unsafe.

### Serialization and hashing

The serializer receives the call identity object described above. By default, it is
`jsSignature`, a compact structural signature serializer, and the default hash computes
SHA-256 over its output. Both are replaceable. A custom serializer chooses the identity
representation, and a custom hash chooses how that representation becomes a storage key.

`jsSignature` is a compact structural signature serializer intended for call identity and
hashing. For ordinary values it distinguishes primitives (including `-0` and `BigInt`),
arrays, `Map`, `Set`, `Date`, `RegExp`, `ArrayBuffer`, `Buffer` and typed arrays, `Error`,
`Promise`, `WeakMap`, functions (by constructor name, function name, and source text),
symbols, circular or shared references, and other objects by brand, constructor name,
`toString()` output, and own enumerable string and symbol properties. It is not a lossless
or general-purpose serialization format, so there are a few caveats: object key order is
significant; signing reads `toString()` and own property values, so a throwing `toString()`,
getter, or `Symbol.toStringTag` propagates as a serialization error; and, as with any
structural signature, distinct values can occasionally produce the same signature. Supply
a custom serializer when the default equivalence does not match the operation's semantics.

The default `hash` is asynchronous, so a custom hash may return either a string or a
promise of a string. Web Crypto (`crypto.subtle`) requires a secure context (HTTPS or
localhost in browsers). If it is unavailable, the default hash throws a clear error;
supply a custom `hash` to run in other contexts.

Each wrapped function is invoked with the caller's `thisArg` when it is non-nullish.
Otherwise, the source module namespace is used as `this`. This lets a caller bind a
wrapper to another receiver while keeping standalone calls associated with their source
module.

The persistent identity includes the module URL, export name, and arguments. It does
not include the full `thisArg`. When a custom receiver changes an operation's result,
give it a stable identity using the exported `sPersistentContext` symbol, or represent
its relevant context in the arguments or module URL.

```js
const receiver = {
  [sPersistentContext]: "account:42",
  accountId: "42",
};
const loadAccount = operations.loadAccount.bind(receiver);
const account = await loadAccount();
```

The symbol value is included as `receiverContext` in the call identity. Choose a value
supported by the configured serializer and hash function. Receivers without this
symbol still affect execution through `thisArg`, but do not distinguish persistent
identities.

## Storage contract

Provide a `storageForModule(moduleUrl)` function that returns an adapter with `get(key)`
and `set(key, record)` methods. The importer calls this factory once per
`importPersist(moduleSpecifier)` call, so the returned adapter can close over contextual
values from the resolved module URL. Either storage method may return a value
synchronously or return a promise. `get` returns a fulfilled record, a rejected record,
or an absent value. `set` stores one of these record shapes:

```js
{
  status: "fulfilled",
  value: result,
  savedAt: "ISO-8601 timestamp"
}

{
  status: "rejected",
  error: serializedError,
  savedAt: "ISO-8601 timestamp"
}
```

`get` must return a record object owned by the caller, or otherwise isolated from
storage's internal mutable state. `set` must take a snapshot of the record before it
returns or resolves so later mutations by the caller cannot alter the stored value. The
REST adapter meets this contract through JSON serialization and parsing. A fulfilled
record must include its own `value` property after retrieval. JSON-based storage cannot
preserve an `undefined` property value without an explicit encoding.

The module URL is already part of the call identity. The factory can use it to choose a
tenant or database partition. Storage methods then receive only the call key and record
value.

The importer awaits both `get` and `set`, which works with synchronous stores such as
`Map` adapters as well as promise-based stores. `set` should resolve only after the
record is committed to the durability level promised by the adapter. The importer
returns the result or rethrows the operation's exception only after that write completes.
If a write fails, the importer reports the persistence failure to the caller.

An adapter that resolves `set` as soon as it queues a write provides only a queue-accepted
guarantee. A low-latency, write-behind mode has weaker guarantees and needs explicit
failure and retry semantics. It should not silently replace the default wait-for-commit
behavior.

## Configurable policies

```js
const importPersist = createPersistentImporter({
  storageForModule,
  serializer: serializeCallIdentity,
  hash: hashSerializedCall,
  resolve: resolveModuleSpecifier,
});
```

All options other than `storageForModule` have defaults. `serializer` defaults to
`jsSignature` and receives an identity object with `moduleUrl`, `operation`, and `args`,
plus `receiverContext` when present. Its result is passed to `hash`, which defaults to
Web Crypto SHA-256 and may return a non-empty string or a promise of one. Thrown values are
always stored and replayed for the same call identity. The library's built-in error
serializer and deserializer handle error records.

`resolve` synchronously converts a module specifier to its resolved URL. The default
resolver uses `import.meta.resolve` when available and otherwise resolves the specifier
against this module's URL, so callers can pass absolute URLs or supply a resolver for
their own resolution base.

Thrown `Error` values are restored with their constructor, `name`, `message`, and `stack`.
During restoration, the deserializer uses a matching global constructor when it inherits
from `Error`, with special handling for `AggregateError`. Custom error classes must be
available as an own property of `globalThis`, keyed by the constructor name, and accept
the message as their first constructor argument. In the less common cases, the
reconstruction falls back gracefully: if constructing a matched class throws, or if no
matching constructor is available, replay produces an `Error` and restores the saved
`name` and `stack`. Additional properties, `cause`, and `AggregateError.errors` are not
serialized. Thrown non-`Error` values are also supported when the storage adapter can
persist them.


## Tests

Package tests live in `test/` and run with `npm test` from this directory or the
repository root. The suite includes remote-storage integration cases using the
development-only `@codemax/rest` dependency. One exercises `Prefer: respond-async` and
shows the importer returning after the REST acknowledgement while the backing store is
still waiting for its deferred save.
