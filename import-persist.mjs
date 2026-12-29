/**
* 	Contextual persistence and replay for asynchronous module functions
*
*	Browser-compatible fork of @codemax/persistent-promises: replaces node:crypto
*	with Web Crypto so the module can load in browsers. The hash function may be
*	synchronous or return a promise.
*
*	version	: 1.0 
*	author	: dr. G.Metaxas
*	Copyright 2026 Ambianti B.V.
*	
*	Permission is hereby granted, free of charge, to any person obtaining a copy of this software and 
*	associated documentation files (the "Software"), to deal in the Software without restriction, 
*	including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, 
*	and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, 
*	subject to the following conditions:
*	
*	The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
*	
*	THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, 
*	INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. 
*	IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, 
*	WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE 
*	SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*	
*/
import { sha256Hex } from "./hash.mjs";

export const sPersistentContext = Symbol.for("@codemax/persistent-promises.context");

async function hashSerializedValue(serialized) {
  if (typeof serialized !== "string") {
    throw new TypeError("serializer must return a string");
  }
  return sha256Hex(serialized);
}

function isErrorValue(value) {
  if (value instanceof Error) return true;
  return value !== null
    && typeof value === "object"
    && Object.prototype.toString.call(value) === "[object Error]"
    && typeof value.message === "string";
}

function serializePersistentError(error) {
  if (!isErrorValue(error)) {
    return { kind: "thrown-value", value: error };
  }

  return {
    kind: "error",
    className: error.constructor?.name || error.name,
    name: error.name,
    message: typeof error.message === "string" ? error.message : String(error.message),
    ...(error.stack === undefined ? {} : { stack: error.stack }),
  };
}

function globalErrorConstructor(name) {
  if (typeof name !== "string") return undefined;
  const candidate = Object.getOwnPropertyDescriptor(globalThis, name)?.value;
  if (typeof candidate !== "function") return undefined;
  if (candidate === Error || candidate.prototype instanceof Error) return candidate;
}

function deserializePersistentError(record) {
  if (record?.kind === "thrown-value") return record.value;
  if (record?.kind !== "error" || typeof record.message !== "string") {
    throw new TypeError("Persistent exception record has an invalid shape");
  }

  const ErrorType = globalErrorConstructor(record.className)
    ?? globalErrorConstructor(record.name)
    ?? Error;
  let error;
  try {
    error = ErrorType === AggregateError
      ? new AggregateError([], record.message)
      : new ErrorType(record.message);
  } catch {
    error = new Error(record.message);
  }
  if (typeof record.name === "string") error.name = record.name;
  if (typeof record.stack === "string") error.stack = record.stack;
  return error;
}

function resolveModuleUrl(moduleSpecifier) {
  if (moduleSpecifier instanceof URL) return moduleSpecifier.href;
  if (typeof import.meta.resolve === "function") return import.meta.resolve(String(moduleSpecifier));
  return new URL(String(moduleSpecifier), import.meta.url).href;
}

// Signature for hashing; different values can occasionally share a signature.
function jsSignature(value, path='this', refs=new WeakMap()){
	if (value === undefined) return "undefined";
	if (value === null) return "null";
	const vtype=typeof value;
	switch (vtype) {
		case "boolean":
			return `${value}`;
		case "number":
			return Object.is(value,-0)?"-0":`${value}`;
		case "bigint":
			return `${value}n`;
		case "string":
			return JSON.stringify(value);
		case "symbol": {
			const globalKey=Symbol.keyFor(value);
			if(globalKey !== undefined) return `Symbol.for(${JSON.stringify(globalKey)})`;
		}
	};

	if(refs.has(value)){
		return path;
	};
	refs.set(value,path);
	switch(vtype){
		case "symbol": {
			return `Symbol(${value.description === undefined ? "" : JSON.stringify(value.description)})`;
		}
		case "function":{
			const source = Function.prototype.toString.call(value);
			return `Function(${JSON.stringify(value.constructor?.name ?? "Function")},${JSON.stringify(value.name ?? "")},${JSON.stringify(source)})`;
		}
	};
	const list = (open, items, close) =>`${open}${items.join(',')}${close}`;
	const write = (item,itemPath) => jsSignature(item,itemPath,refs);
	const esc=(key)=> jsSignature(key);
	const dot=(key)=> `[${esc(key)}]`;
	
	if (Array.isArray(value)) return list("[", value.map((v,i)=>write(v,`${path}[${i}]`)), "]");
	const brand = Object.prototype.toString.call(value);
	const ownProps = () => list("{", Reflect.ownKeys(value)
				.filter(k=>Object.prototype.propertyIsEnumerable.call(value,k))
				.map(k=>[k,value[k]])
				.map(([k,v])=>
				dot(k)
				+':'+
				write(v,`${path}${dot(k)}`)), 
			"}");
	const objectPrefix = () => {
		const ctorName = JSON.stringify(value.constructor?.name ?? "Object");
		const toStringValue = typeof value.toString === "function"
			? JSON.stringify(String(value.toString()))
			: "undefined";
		return `${brand.slice(8,-1)}(${ctorName},${toStringValue}`;
	};
	if (ArrayBuffer.isView(value)) {
		if (globalThis.Buffer?.isBuffer?.(value)) return `Buffer(${JSON.stringify(value.toString("hex"))})`;
		const bytes = brand === "[object DataView]"
			? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
			: value;
		return list(`${brand.slice(8,-1)}([`, Array.from(bytes).map((v,i)=>write(v,`${path}[${i}]`)), "])");
	}
	switch (brand) {
		case "[object Map]":
			return list("Map([", [...value].map(([k, v],i) => `[${write(k,`${path}@${i}`)}, ${write(v,`${path}@${i}v`)}]`), "])");
		case "[object Set]":
			return list("Set(", [...value].map((v,i)=>write(v, `${path}[${i}]`)), ")");
		case "[object Date]":
			return `Date(${value.toUTCString()})`;
		case "[object RegExp]":
			return `/${JSON.stringify(value.source)}/${value.flags}`;
		case "[object ArrayBuffer]":
			return list("ArrayBuffer([", Array.from(new Uint8Array(value)).map((v,i)=>write(v,`${path}[${i}]`)), "])");
		case "[object Error]":
			return `Error(${JSON.stringify(value.constructor?.name ?? value.name ?? "Error")},${write(value.name,`${path}.name`)},${write(value.message,`${path}.message`)})`;
		case "[object WeakMap]":
			return "WeakMap()";
		case "[object Promise]":
			return "Promise()";
		case "[object Object]":
			return `${objectPrefix()},${ownProps()})`;
		default: {
			const hasProps = Reflect.ownKeys(value).some(k=>Object.prototype.propertyIsEnumerable.call(value,k));
			return `${objectPrefix()}${hasProps?','+ownProps():''})`;
		}
	}
}


/**
 * Raised when a call started but never settled (for example the process stopped
 * during it), and the operation is not marked idempotent. The outcome is unknown:
 * the caller must verify it and settle it with `resolveUnknownOutcome`.
 */
export class UnknownOutcomeError extends Error {
  constructor({ key, moduleUrl, operation, startedAt }) {
    super(`Outcome of ${operation} is unknown: it started at ${startedAt ?? "an unknown time"} and did not finish`);
    this.name = "UnknownOutcomeError";
    this.key = key;
    this.moduleUrl = moduleUrl;
    this.operation = operation;
    this.startedAt = startedAt;
  }
}

/**
 * Settles a call whose outcome was unknown. `outcome` is either
 * `{ done: value }` (the call took effect; later replays return `value`) or
 * `{ notDone: true }` (it did not take effect; the next call runs it again).
 * The storage adapter must provide `delete(key)` for the second form.
 * @param {UnknownOutcomeError} error The error thrown by the importer.
 * @param {{done: *}|{notDone: true}} outcome The verified outcome.
 * @param {Function} storageForModule The same accessor given to createPersistentImporter.
 */
export async function resolveUnknownOutcome(error, outcome, storageForModule) {
  if (!(error instanceof UnknownOutcomeError)) {
    throw new TypeError("resolveUnknownOutcome requires an UnknownOutcomeError");
  }
  const storage = storageForModule(error.moduleUrl);
  if (outcome && Object.hasOwn(outcome, "done")) {
    await storage.set(error.key, {
      status: "fulfilled",
      value: outcome.done,
      savedAt: new Date().toISOString(),
      resolvedFrom: "pending",
    });
    return;
  }
  if (outcome?.notDone === true) {
    if (typeof storage.delete !== "function") {
      throw new TypeError("The storage adapter must provide delete(key) to settle a call as not done");
    }
    await storage.delete(error.key);
    return;
  }
  throw new TypeError("outcome must be { done: value } or { notDone: true }");
}

/**
 * Creates an importer that wraps exported functions with result and error replay.
 *
 * `storageForModule(moduleUrl)` returns an adapter with `get(key)` and
 * `set(key, record)` methods. Persisted values must be serializable by the adapter.
 * Either method may return synchronously or return a promise.
 * `serializer(callIdentity)` produces the input passed to `hash(serialized)`.
 * `hash(serialized)` may return a string or a promise of a string.
 */
export function createPersistentImporter({
  storageForModule,
  serializer = jsSignature,
  hash = hashSerializedValue,
  resolve = resolveModuleUrl,
  idempotent = () => false,
} = {}) {
  if (typeof storageForModule !== "function") {
    throw new TypeError("Persistent importer must provide a storageForModule function");
  }
  if (typeof serializer !== "function") {
    throw new TypeError("serializer must be a function");
  }
  if (typeof hash !== "function") {
    throw new TypeError("hash must be a function");
  }
  if (typeof resolve !== "function") {
    throw new TypeError("resolve must be a function");
  }
  if (typeof idempotent !== "function") {
    throw new TypeError("idempotent must be a function of the operation name");
  }

  const inFlight = new Map();

  return async function importPersist(moduleSpecifier) {
	if(typeof moduleSpecifier === 'function'){
		moduleSpecifier={[moduleSpecifier.name]:moduleSpecifier};
	};
	const persistentContext=moduleSpecifier?.[sPersistentContext];
	if(persistentContext && Array.isArray(moduleSpecifier)){
		moduleSpecifier=Object.fromEntries(moduleSpecifier.map(f=>((typeof f==='function')&&f.name)?[f.name,f]:null).filter(f=>f));
		moduleSpecifier[sPersistentContext]=persistentContext;
	}
    const resolvedUrl =persistentContext??resolve(moduleSpecifier);
    const moduleUrl =persistentContext??(resolvedUrl instanceof URL ? resolvedUrl.href : String(resolvedUrl));
    const importedModule = persistentContext?moduleSpecifier:(await import(moduleUrl));
    const storage = storageForModule(moduleUrl);
    if (typeof storage?.get !== "function" || typeof storage?.set !== "function") {
      throw new TypeError("storageForModule must return an adapter with get and set methods");
    }

    return Object.fromEntries(
      Object.entries(importedModule).map(([name, exportedValue]) => {
        if (typeof exportedValue !== "function") {
          return [name, exportedValue];
        }

        return [
          name,
          new Proxy(exportedValue, {
            async apply(target, thisArg, args) {
              const receiver = thisArg ?? importedModule;
              const receiverContext = receiver?.[sPersistentContext];
              const callIdentity = {
                moduleUrl,
                operation: name,
                args,
                ...(receiverContext === undefined ? {} : { receiverContext }),
              };
              const hashInput = serializer(callIdentity);
              const key = await hash(hashInput);
              if (typeof key !== "string" || key.length === 0) {
                throw new TypeError("hash must return a non-empty string");
              }

              const pending = inFlight.get(key);
              if (pending) {
                return pending;
              }

              const execution = (async () => {
                const record = await storage.get(key);
                if (record?.status === "fulfilled") {
                  if (!Object.hasOwn(record, "value")) {
                    throw new TypeError("Persistent fulfilled record must contain a value property");
                  }
                  return record.value;
                }
                if (record?.status === "rejected") {
                  throw deserializePersistentError(record.error);
                }
                if (record?.status === "pending" && !idempotent(name)) {
                  throw new UnknownOutcomeError({ key, moduleUrl, operation: name, startedAt: record.startedAt });
                }
                if (record !== undefined && record !== null && record.status !== "pending") {
                  throw new TypeError("Persistent storage returned an invalid record");
                }

                // Written before the call, so a stop during the call leaves evidence of it.
                await storage.set(key, { status: "pending", startedAt: new Date().toISOString() });
                let result;
                try {
                  result = await Reflect.apply(target, receiver, args);
                } catch (error) {
                  try {
                    await storage.set(key, {
                      status: "rejected",
                      error: serializePersistentError(error),
                      savedAt: new Date().toISOString(),
                    });
                  } catch (persistenceError) {
                    throw new AggregateError(
                      [error, persistenceError],
                      "Operation failed and its exception could not be persisted",
                      { cause: error },
                    );
                  }
                  throw error;
                }

                await storage.set(key, {
                  status: "fulfilled",
                  value: result,
                  savedAt: new Date().toISOString(),
                });
                return result;
              })();

              inFlight.set(key, execution);
              try {
                return await execution;
              } finally {
                if (inFlight.get(key) === execution) {
                  inFlight.delete(key);
                }
              }
            },
          }),
        ];
      }),
    );
  };
}
