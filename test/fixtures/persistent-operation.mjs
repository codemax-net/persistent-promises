import { runInNewContext } from "node:vm";

let executions = 0;
let failures = 0;

export const moduleMarker = "source module";

export async function execute(input) {
  executions += 1;
  return { executions, input };
}

export function getModuleMarker(suffix = "") {
  return `${this.moduleMarker}${suffix}`;
}

export async function fail(message) {
  failures += 1;
  throw new TypeError(`${message} ${failures}`);
}

export async function failWithNonStringMessage(message) {
  failures += 1;
  const error = new TypeError("placeholder");
  error.message = message;
  throw error;
}

export async function failWithForeignTypeError(message) {
  failures += 1;
  throw runInNewContext("new TypeError(message)", {
    message: `${message} ${failures}`,
  });
}

export async function failWithGlobalError(message) {
  failures += 1;
  throw new globalThis.WorkflowError(`${message} ${failures}`);
}

export async function failWithUnknownError(message) {
  failures += 1;
  const error = new Error(`${message} ${failures}`);
  error.name = "WorkflowErrorWithoutGlobalConstructor";
  throw error;
}
