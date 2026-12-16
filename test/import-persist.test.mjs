import assert from "node:assert/strict";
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

test("persistent importer defaults to JSON.stringify serialization", async () => {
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
  moduleUrl.searchParams.set("test-case", "default-json-serialization");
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
  assert.equal(hashInputs[0], JSON.stringify({
    moduleUrl: moduleUrl.href,
    operation: "execute",
    args: [true],
  }));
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
