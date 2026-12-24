import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  createPersistentImporter,
  sPersistentContext,
} from "../import-persist.mjs";

test("persistent wrapper supplies the source module as receiver", async () => {
  const records = new Map();
  const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  moduleUrl.searchParams.set("test-case", "module-receiver");
  const operations = await createPersistentImporter({
    storageForModule: () => ({
      get: key => records.get(key),
      set: (key, record) => records.set(key, structuredClone(record)),
    }),
  })(moduleUrl);
  const { getModuleMarker } = operations;

  assert.equal(await getModuleMarker(), "source module");
});

test("persistent wrapper preserves a caller-bound receiver", async () => {
  const records = new Map();
  const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  moduleUrl.searchParams.set("test-case", "bound-receiver");
  const operations = await createPersistentImporter({
    storageForModule: () => ({
      get: key => records.get(key),
      set: (key, record) => records.set(key, structuredClone(record)),
    }),
  })(moduleUrl);
  const firstReceiver = {
    [sPersistentContext]: "receiver-one",
    moduleMarker: "first bound receiver",
  };
  const secondReceiver = {
    [sPersistentContext]: "receiver-two",
    moduleMarker: "second bound receiver",
  };
  const replayReceiver = {
    [sPersistentContext]: "receiver-one",
    moduleMarker: "different object with the same identity",
  };
  const getFirstBoundModuleMarker = operations.getModuleMarker.bind(firstReceiver);
  const getSecondBoundModuleMarker = operations.getModuleMarker.bind(secondReceiver);
  const getReplayedBoundModuleMarker = operations.getModuleMarker.bind(replayReceiver);

  assert.equal(await getFirstBoundModuleMarker(), "first bound receiver");
  assert.equal(await getSecondBoundModuleMarker(), "second bound receiver");
  assert.equal(await getReplayedBoundModuleMarker(), "first bound receiver");
  assert.equal(records.size, 2);
});

test("default error restoration supports globally registered Error subclasses", async () => {
  class WorkflowError extends Error {
    constructor(message) {
      super(message);
      this.code = "WORKFLOW_STOPPED";
    }
  }

  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "WorkflowError");
  Object.defineProperty(globalThis, "WorkflowError", {
    value: WorkflowError,
    configurable: true,
    writable: true,
  });

  try {
    const records = new Map();
    const importerOptions = {
      storageForModule: () => ({
        get(key) {
          const record = records.get(key);
          return record === undefined ? undefined : structuredClone(record);
        },
        set(key, record) {
          records.set(key, structuredClone(record));
        },
      }),
    };
    const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
    moduleUrl.searchParams.set("test-case", "global-error-replay");
    const firstModule = await createPersistentImporter(importerOptions)(moduleUrl);
    const secondModule = await createPersistentImporter(importerOptions)(moduleUrl);

    await assert.rejects(firstModule.failWithGlobalError("workflow paused"), error =>
      error instanceof WorkflowError
      && error.message === "workflow paused 1"
      && error.code === "WORKFLOW_STOPPED");
    assert.ok([...records.values()].some(record =>
      record.status === "rejected" && record.error.className === "WorkflowError"));
    await assert.rejects(secondModule.failWithGlobalError("workflow paused"), error =>
      error instanceof WorkflowError
      && error.message === "workflow paused 1"
      && error.code === "WORKFLOW_STOPPED");

    const unknownErrorModuleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
    unknownErrorModuleUrl.searchParams.set("test-case", "unknown-error-replay");
    const unknownErrorImporter = createPersistentImporter(importerOptions);
    const firstUnknownErrorModule = await unknownErrorImporter(unknownErrorModuleUrl);
    const secondUnknownErrorModule = await unknownErrorImporter(unknownErrorModuleUrl);
    const isUnknownError = error => error instanceof Error
      && error.name === "WorkflowErrorWithoutGlobalConstructor"
      && error.message === "unknown error type 1";

    await assert.rejects(
      firstUnknownErrorModule.failWithUnknownError("unknown error type"),
      isUnknownError,
    );
    await assert.rejects(
      secondUnknownErrorModule.failWithUnknownError("unknown error type"),
      isUnknownError,
    );
  } finally {
    if (previousDescriptor) {
      Object.defineProperty(globalThis, "WorkflowError", previousDescriptor);
    } else {
      delete globalThis.WorkflowError;
    }
  }
});

test("persistent importer uses injected storage, serialization, and module scope", async () => {
  const records = new Map();
  const storageModuleUrls = [];
  const serializedCalls = [];
  const storageForModule = moduleUrl => {
    storageModuleUrls.push(moduleUrl);
    const tenant = new URL(moduleUrl).searchParams.get("tenant");
    return {
      async get(key) {
        const record = records.get(`${tenant}:${key}`);
        return record === undefined ? undefined : structuredClone(record);
      },
      async set(key, value) {
        records.set(`${tenant}:${key}`, structuredClone(value));
      },
    };
  };
  const importerOptions = {
    storageForModule,
    serializer(callIdentity) {
      serializedCalls.push(callIdentity);
      return JSON.stringify(callIdentity);
    },
  };
  const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  moduleUrl.searchParams.set("test-case", "generic-library");
  moduleUrl.searchParams.set("tenant", "tenant-a");

  const firstImporter = createPersistentImporter(importerOptions);
  const firstModule = await firstImporter(moduleUrl);
  const firstResult = await firstModule.execute({ value: "stored once" });

  const secondImporter = createPersistentImporter(importerOptions);
  const secondModule = await secondImporter(moduleUrl);
  const replayedResult = await secondModule.execute({ value: "stored once" });

  assert.deepEqual(firstResult, { executions: 1, input: { value: "stored once" } });
  assert.deepEqual(replayedResult, firstResult);
  await assert.rejects(firstModule.fail("temporary failure"), error =>
    error instanceof TypeError && error.message === "temporary failure 1");
  await assert.rejects(secondModule.fail("temporary failure"), error =>
    error instanceof TypeError && error.message === "temporary failure 1");
  await assert.rejects(firstModule.failWithForeignTypeError("foreign failure"), error =>
    Object.prototype.toString.call(error) === "[object Error]"
    && error.name === "TypeError"
    && error.message === "foreign failure 2");
  await assert.rejects(secondModule.failWithForeignTypeError("foreign failure"), error =>
    error instanceof TypeError && error.message === "foreign failure 2");
  assert.equal(serializedCalls.length, 6);
  assert.ok(storageModuleUrls.every(moduleUrl =>
    new URL(moduleUrl).searchParams.get("tenant") === "tenant-a"));
  assert.equal(records.size, 3);

  firstResult.input.value = "changed by the caller";
  const isolatedReplay = await secondModule.execute({ value: "stored once" });
  assert.equal(isolatedReplay.input.value, "stored once");
});

test("persistent importer accepts synchronous storage methods", async () => {
  const records = new Map();
  const storage = {
    get(key) {
      const record = records.get(key);
      return record === undefined ? undefined : structuredClone(record);
    },
    set(key, record) {
      records.set(key, structuredClone(record));
    },
  };
  const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  moduleUrl.searchParams.set("test-case", "synchronous-storage");
  const importPersist = createPersistentImporter({ storageForModule: () => storage });
  const operations = await importPersist(moduleUrl);

  const firstResult = await operations.execute({ value: "sync store" });
  const replayedResult = await operations.execute({ value: "sync store" });

  assert.deepEqual(firstResult, { executions: 1, input: { value: "sync store" } });
  assert.deepEqual(replayedResult, firstResult);
  assert.equal(records.size, 1);
});

test("persistent importer defaults to jsSignature serialization", async () => {
  const records = new Map();
  const hashInputs = [];
  const storage = {
    get(key) {
      const record = records.get(key);
      return record === undefined ? undefined : structuredClone(record);
    },
    set(key, record) {
      records.set(key, structuredClone(record));
    },
  };
  const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  moduleUrl.searchParams.set("test-case", "default-signature-serialization");
  const importPersist = createPersistentImporter({
    storageForModule: () => storage,
    hash(serialized) {
      hashInputs.push(serialized);
      return serialized;
    },
  });
  const operations = await importPersist(moduleUrl);

  const result = await operations.execute(true);

  assert.deepEqual(result, { executions: 1, input: true });
  assert.equal(records.size, 1);
  assert.equal(
    hashInputs[0],
    `Object("Object","[object Object]",{["moduleUrl"]:${JSON.stringify(moduleUrl.href)},["operation"]:"execute",["args"]:[true]})`,
  );
});

test("persistent importer validates the fulfilled record value property", async () => {
  const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  moduleUrl.searchParams.set("test-case", "missing-fulfilled-value");
  const missingValueOperations = await createPersistentImporter({
    storageForModule: () => ({
      get: () => ({ status: "fulfilled" }),
      set() {
        throw new Error("set must not be called for a stored record");
      },
    }),
  })(moduleUrl);

  await assert.rejects(
    missingValueOperations.execute({ value: "malformed record" }),
    /Persistent fulfilled record must contain a value property/,
  );

  const undefinedValueUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  undefinedValueUrl.searchParams.set("test-case", "explicit-undefined-result");
  const undefinedValueOperations = await createPersistentImporter({
    storageForModule: () => ({
      get: () => ({ status: "fulfilled", value: undefined }),
      set() {
        throw new Error("set must not be called for a stored record");
      },
    }),
  })(undefinedValueUrl);

  assert.equal(await undefinedValueOperations.execute({ value: "stored undefined" }), undefined);
});

test("persistent importer waits for promise-based writes before returning", async () => {
  const records = new Map();
  let finishWrite;
  let notifyWriteStarted;
  const writeStarted = new Promise(resolve => {
    notifyWriteStarted = resolve;
  });
  const storage = {
    get(key) {
      const record = records.get(key);
      return record === undefined ? undefined : structuredClone(record);
    },
    set(key, record) {
      notifyWriteStarted();
      return new Promise(resolve => {
        finishWrite = () => {
          records.set(key, structuredClone(record));
          resolve();
        };
      });
    },
  };
  const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  moduleUrl.searchParams.set("test-case", "async-write-wait");
  const importPersist = createPersistentImporter({ storageForModule: () => storage });
  const operations = await importPersist(moduleUrl);

  let operationReturned = false;
  const resultPromise = operations.execute({ value: "durable write" }).then(result => {
    operationReturned = true;
    return result;
  });
  await writeStarted;
  await Promise.resolve();
  assert.equal(operationReturned, false);

  finishWrite();
  assert.deepEqual(await resultPromise, {
    executions: 1,
    input: { value: "durable write" },
  });
});

test("persistent importer coalesces concurrent identical calls before storage lookup", async () => {
  const records = new Map();
  let getCalls = 0;
  let setCalls = 0;
  let releaseGet;
  let notifyGetStarted;
  const getGate = new Promise(resolve => {
    releaseGet = resolve;
  });
  const getStarted = new Promise(resolve => {
    notifyGetStarted = resolve;
  });
  const storage = {
    async get(key) {
      getCalls += 1;
      const snapshot = records.get(key);
      notifyGetStarted();
      await getGate;
      return snapshot === undefined ? undefined : structuredClone(snapshot);
    },
    set(key, record) {
      setCalls += 1;
      records.set(key, structuredClone(record));
    },
  };
  const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  moduleUrl.searchParams.set("test-case", "concurrent-before-storage-lookup");
  const importPersist = createPersistentImporter({
    storageForModule: () => storage,
    hash: serialized => serialized,
  });
  const operations = await importPersist(moduleUrl);

  const firstCall = operations.execute({ value: "shared" });
  await getStarted;
  const secondCall = operations.execute({ value: "shared" });
  await new Promise(resolve => setImmediate(resolve));
  releaseGet();

  const [firstResult, secondResult] = await Promise.all([firstCall, secondCall]);
  assert.deepEqual(firstResult, { executions: 1, input: { value: "shared" } });
  assert.deepEqual(secondResult, firstResult);
  assert.equal(getCalls, 1);
  assert.equal(setCalls, 1);
});

test("persistent importer coerces non-string error messages for replay", async () => {
  const records = new Map();
  const storage = {
    get(key) {
      const stored = records.get(key);
      return stored === undefined ? undefined : JSON.parse(stored);
    },
    set(key, record) {
      records.set(key, JSON.stringify(record));
    },
  };
  const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  moduleUrl.searchParams.set("test-case", "non-string-error-message");
  const importer = createPersistentImporter({ storageForModule: () => storage });

  const firstOperations = await importer(moduleUrl);
  await assert.rejects(
    firstOperations.failWithNonStringMessage(42),
    error => error instanceof TypeError && error.message === 42,
  );
  await assert.rejects(
    firstOperations.failWithNonStringMessage(undefined),
    error => error instanceof TypeError && error.message === undefined,
  );

  const replayOperations = await importer(moduleUrl);
  await assert.rejects(
    replayOperations.failWithNonStringMessage(42),
    error => error instanceof TypeError && error.message === "42",
  );
  await assert.rejects(
    replayOperations.failWithNonStringMessage(undefined),
    error => error instanceof TypeError && error.message === "undefined",
  );

  assert.equal(records.size, 2);
  const storedMessages = [...records.values()].map(stored => JSON.parse(stored).error.message).sort();
  assert.deepEqual(storedMessages, ["42", "undefined"]);
});

test("persistent importer reports a clear error when Web Crypto is unavailable", async () => {
  const previousCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", {
    value: undefined,
    configurable: true,
    writable: true,
  });

  try {
    const records = new Map();
    const storage = {
      get: key => records.get(key),
      set: (key, record) => records.set(key, record),
    };
    const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
    moduleUrl.searchParams.set("test-case", "missing-web-crypto");
    const importPersist = createPersistentImporter({ storageForModule: () => storage });
    const operations = await importPersist(moduleUrl);

    await assert.rejects(
      operations.execute({ value: "no crypto" }),
      /Web Crypto \(crypto\.subtle\) is unavailable/,
    );
  } finally {
    if (previousCrypto) {
      Object.defineProperty(globalThis, "crypto", previousCrypto);
    } else {
      delete globalThis.crypto;
    }
  }
});

test("persistent importer uses a custom hash when Web Crypto is unavailable", async () => {
  const previousCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", {
    value: undefined,
    configurable: true,
    writable: true,
  });

  try {
    const records = new Map();
    const storage = {
      get: key => records.get(key),
      set: (key, record) => records.set(key, structuredClone(record)),
    };
    const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
    moduleUrl.searchParams.set("test-case", "custom-hash-without-web-crypto");
    const importPersist = createPersistentImporter({
      storageForModule: () => storage,
      hash: serialized => `custom:${serialized}`,
    });
    const operations = await importPersist(moduleUrl);

    const result = await operations.execute({ value: "custom hash" });
    assert.deepEqual(result, { executions: 1, input: { value: "custom hash" } });
    assert.equal(records.size, 1);
  } finally {
    if (previousCrypto) {
      Object.defineProperty(globalThis, "crypto", previousCrypto);
    } else {
      delete globalThis.crypto;
    }
  }
});

test("jsSignature distinguishes supported value kinds", async () => {
  const captureArgsSignature = async (...args) => {
    let signature;
    const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
    moduleUrl.searchParams.set("test-case", `signature-${Math.random()}`);
    const importer = createPersistentImporter({
      storageForModule: () => ({ get: () => undefined, set() {} }),
      hash: serialized => {
        signature = serialized;
        return "k";
      },
    });
    const operations = await importer(moduleUrl);
    await operations.execute(...args);
    const argsStart = signature.indexOf(',["args"]:') + ',[\"args\"]:'.length;
    return signature.slice(argsStart, -2);
  };

  assert.equal(await captureArgsSignature(-0), "[-0]");
  assert.equal(await captureArgsSignature(0), "[0]");
  assert.equal(await captureArgsSignature(1n), "[1n]");
  assert.equal(await captureArgsSignature(new Map([["a", 1]])), '[Map([["a", 1]])]');
  assert.equal(await captureArgsSignature(new Set([1, 2])), "[Set(1,2)]");
  assert.equal(await captureArgsSignature(new Date(0)), "[Date(Thu, 01 Jan 1970 00:00:00 GMT)]");
  assert.equal(await captureArgsSignature(/a\/b/gi), '[/"a\\\\/b"/gi]');
  assert.equal(await captureArgsSignature(Buffer.from([1, 2])), '[Buffer("0102")]');
  assert.equal(await captureArgsSignature(new Uint8Array([1, 2])), "[Uint8Array([1,2])]");
  assert.equal(await captureArgsSignature(new TypeError("boom")), '[Error("TypeError","TypeError","boom")]');
  assert.equal(await captureArgsSignature(Promise.resolve(1)), "[Promise()]");
  assert.equal(await captureArgsSignature(new WeakMap()), "[WeakMap()]");
  assert.equal(await captureArgsSignature(class C {}), '[Function("Function","C","class C {}")]');
  assert.equal(
    await captureArgsSignature(function f(x) { return x; }),
    '[Function("Function","f","function f(x) { return x; }")]',
  );
  assert.equal(
    await captureArgsSignature({ a: 1, b: 2 }),
    '[Object("Object","[object Object]",{["a"]:1,["b"]:2})]',
  );
  assert.notEqual(await captureArgsSignature({ a: 1 }), await captureArgsSignature({ b: 1 }));

  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  assert.equal(
    await captureArgsSignature(cyclic),
    '[Object("Object","[object Object]",{["a"]:1,["self"]:this["args"][0]["self"]})]',
  );
});

test("jsSignature propagates throwing toString implementations", async () => {
  const importer = createPersistentImporter({
    storageForModule: () => ({ get: () => undefined, set() {} }),
  });
  const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  moduleUrl.searchParams.set("test-case", "signature-throwing-toString");
  const operations = await importer(moduleUrl);

  await assert.rejects(
    operations.execute({ toString() { throw new Error("bad toString"); } }),
    /bad toString/,
  );
});

test("persistent importer supports async custom hash and rejects invalid keys", async () => {
  const records = new Map();
  const storage = {
    get: key => records.get(key),
    set: (key, record) => records.set(key, structuredClone(record)),
  };
  const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  moduleUrl.searchParams.set("test-case", "async-hash");
  const importPersist = createPersistentImporter({
    storageForModule: () => storage,
    hash: async serialized => `async:${serialized.length}`,
  });
  const operations = await importPersist(moduleUrl);
  const result = await operations.execute({ value: "async hash" });
  assert.deepEqual(result, { executions: 1, input: { value: "async hash" } });
  assert.equal(records.size, 1);

  for (const badKey of ["", 42, undefined]) {
    const invalidUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
    invalidUrl.searchParams.set("test-case", `invalid-hash-${String(badKey)}`);
    const invalid = await createPersistentImporter({
      storageForModule: () => ({ get: () => undefined, set() {} }),
      hash: () => badKey,
    })(invalidUrl);
    await assert.rejects(invalid.execute(1), /hash must return a non-empty string/);
  }
});

test("persistent importer propagates serializer and storage failures", async () => {
  const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  moduleUrl.searchParams.set("test-case", "serializer-failure");
  const serializerFailure = await createPersistentImporter({
    storageForModule: () => ({ get: () => undefined, set() {} }),
    serializer() {
      throw new Error("serializer failed");
    },
  })(moduleUrl);
  await assert.rejects(serializerFailure.execute(1), /serializer failed/);

  const storageUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  storageUrl.searchParams.set("test-case", "storage-failure");
  const storageFailure = await createPersistentImporter({
    storageForModule: () => ({
      get() {
        throw new Error("get failed");
      },
      set() {
        throw new Error("set failed");
      },
    }),
  })(storageUrl);
  await assert.rejects(storageFailure.execute(1), /get failed/);

  const invalidRecordUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  invalidRecordUrl.searchParams.set("test-case", "invalid-record");
  const invalidRecord = await createPersistentImporter({
    storageForModule: () => ({
      get: () => ({ status: "bogus" }),
      set() {},
    }),
  })(invalidRecordUrl);
  await assert.rejects(invalidRecord.execute(1), /Persistent storage returned an invalid record/);

  const invalidAdapter = createPersistentImporter({
    storageForModule: () => ({}),
  });
  await assert.rejects(invalidAdapter(invalidRecordUrl), /storageForModule must return an adapter/);
});

test("package publishes the hash module imported by the importer", async () => {
  const packageJson = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.ok(packageJson.files.includes("hash.mjs"));
});
