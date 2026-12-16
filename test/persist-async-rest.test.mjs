import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createPersistentImporter } from "../import-persist.mjs";

const require = createRequire(import.meta.url);
const express = require("express");
const restInit = require("@codemax/rest");
const memoryStorage = require("@codemax/rest/storage/memory-storage.js");

test("persistent importer replays a result through remote @codemax/rest storage", async t => {
  const app = express();
  app.use(express.json({ strict: false }));
  app.use(express.text({ type: "text/*" }));

  const datasetName = `persistent-promises-${randomUUID()}`;
  const router = await restInit(
    memoryStorage(datasetName, JSON.stringify({})),
    () => 0,
  );
  app.use("/records", router);

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));

  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}/records`;
  const storageForModule = () => ({
    async get(key) {
      const response = await fetch(`${endpoint}/${encodeURIComponent(key)}`);
      if (response.status === 404) return undefined;
      assert.equal(response.status, 200, "REST storage should return the record");
      return response.json();
    },
    async set(key, record) {
      const response = await fetch(`${endpoint}/${encodeURIComponent(key)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(record),
      });
      assert.ok(response.ok, `REST storage write failed with ${response.status}`);
    },
  });

  const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  moduleUrl.searchParams.set("test-case", "remote-rest-storage");
  const firstOperations = await createPersistentImporter({ storageForModule })(moduleUrl);
  const firstResult = await firstOperations.execute({ source: "remote REST" });

  const replayOperations = await createPersistentImporter({ storageForModule })(moduleUrl);
  const replayedResult = await replayOperations.execute({ source: "remote REST" });

  assert.deepEqual(firstResult, {
    executions: 1,
    input: { source: "remote REST" },
  });
  assert.deepEqual(replayedResult, firstResult);
});

test("respond-async storage acknowledges a write before its backing save", async t => {
  const app = express();
  app.use(express.json({ strict: false }));
  app.use(express.text({ type: "text/*" }));

  const datasetName = `persistent-promises-async-${randomUUID()}`;
  const backingStorage = memoryStorage(datasetName, JSON.stringify({}));
  const router = await restInit(backingStorage, () => 0);
  app.use("/records", router);

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));

  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}/records`;
  let savedKey;
  let savedRecord;
  let setResponseReceived = false;
  const storageForModule = () => ({
    async get(key) {
      const response = await fetch(`${endpoint}/${encodeURIComponent(key)}`);
      if (response.status === 404) return undefined;
      assert.equal(response.status, 200);
      return response.json();
    },
    async set(key, record) {
      const response = await fetch(`${endpoint}/${encodeURIComponent(key)}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Prefer: "respond-async, wait=5",
        },
        body: JSON.stringify(record),
      });
      assert.ok(response.ok, `REST storage write failed with ${response.status}`);
      assert.equal(response.headers.get("preference-applied"), "respond-async");
      savedKey = key;
      savedRecord = record;
      setResponseReceived = true;
    },
  });

  const moduleUrl = new URL("./fixtures/persistent-operation.mjs", import.meta.url);
  moduleUrl.searchParams.set("test-case", "remote-respond-async");
  const operations = await createPersistentImporter({ storageForModule })(moduleUrl);
  const result = await operations.execute({ source: "respond-async storage" });

  assert.deepEqual(result, {
    executions: 1,
    input: { source: "respond-async storage" },
  });
  assert.equal(setResponseReceived, true);

  const visibleRecord = await fetch(`${endpoint}/${encodeURIComponent(savedKey)}`);
  assert.equal(visibleRecord.status, 200);
  assert.deepEqual(await visibleRecord.json(), savedRecord);
  assert.equal(Object.hasOwn(JSON.parse(backingStorage.data.toString()), savedKey), false);

  const resetSaveDelay = await fetch(`${endpoint}/${encodeURIComponent(savedKey)}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Prefer: "respond-async, wait=0.01",
    },
    body: JSON.stringify(savedRecord),
  });
  assert.ok(resetSaveDelay.ok);

  const deadline = Date.now() + 2000;
  let persistedRecord;
  while (Date.now() < deadline) {
    const persistedRecords = JSON.parse(backingStorage.data.toString());
    if (Object.hasOwn(persistedRecords, savedKey)) {
      persistedRecord = persistedRecords[savedKey];
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.deepEqual(persistedRecord, savedRecord);
});
