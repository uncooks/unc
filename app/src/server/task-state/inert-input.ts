import { types as nodeUtilTypes } from "node:util";

export const MAX_DECLARATIVE_VALUES = 4_000;
export const MAX_DECLARATIVE_DEPTH = 32;
export const MAX_DECLARATIVE_JSON_BYTES = 2_000_000;
export const MAX_OWNER_MUTATIONS = 128;
export const MAX_EFFECT_INTENTS = 128;

export const DECLARATIVE_INPUT_LIMITS = {
  maxValues: MAX_DECLARATIVE_VALUES,
  maxDepth: MAX_DECLARATIVE_DEPTH,
  maxBytes: MAX_DECLARATIVE_JSON_BYTES,
} as const;

export interface InertInputLimits {
  maxValues: number;
  maxDepth: number;
  maxBytes: number;
}

// Recursive data cannot use Record here: TypeScript rejects that alias as circular.
export interface InertInputRecord {
  [key: string]: InertInputValue;
}

export type InertInputValue =
  | null
  | string
  | number
  | boolean
  | Date
  | InertInputValue[]
  | InertInputRecord;

export type RuntimeInputValue =
  | object
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined;

export class TaskStateInputSafetyError extends TypeError {
  readonly code = "INVALID_TASK_STATE_INPUT";

  constructor(readonly detail: string) {
    super(detail);
    this.name = "TaskStateInputSafetyError";
  }
}

function rejectProxy(value: RuntimeInputValue, path: string): void {
  if (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    nodeUtilTypes.isProxy(value)
  ) {
    throw new TaskStateInputSafetyError(`${path} must not be a Proxy`);
  }
}

function assertOnlyEnumeratedStringKeys(
  value: object,
  path: string,
  enumerableStringKeyCount: number,
): void {
  /*
   * ECMAScript exposes no lazy iterator over every own key. Semantic enumerable
   * data has already passed the incremental budgets before this single strict
   * audit allocates an own-key list. That keeps ordinary hostile input bounded;
   * this final operation exists solely to reject hidden and symbol metadata.
   */
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length === enumerableStringKeyCount) return;
  if (ownKeys.some((key) => typeof key === "symbol")) {
    throw new TaskStateInputSafetyError(`${path} must not contain symbol keys`);
  }
  throw new TaskStateInputSafetyError(`${path} must not contain non-enumerable properties`);
}

/**
 * Read an explicitly allowlisted shallow control record without invoking
 * caller-owned accessors. Nested declarative values must still pass through
 * {@link cloneInertInput}.
 */
export function readOwnDataRecord(
  value: RuntimeInputValue,
  path: string,
  allowedKeys: readonly string[],
): Record<string, RuntimeInputValue> {
  rejectProxy(value, path);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TaskStateInputSafetyError(`${path} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TaskStateInputSafetyError(`${path} must be a plain object`);
  }
  const record = Object.create(null) as Record<string, RuntimeInputValue>;

  let presentKeyCount = 0;
  for (const key of allowedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined) continue;
    presentKeyCount += 1;
    if (!("value" in descriptor)) {
      throw new TaskStateInputSafetyError(`${path} must contain only own data properties`);
    }
    if (!descriptor.enumerable) {
      throw new TaskStateInputSafetyError(`${path} must not contain non-enumerable properties`);
    }
    Object.defineProperty(record, key, {
      value: descriptor.value as RuntimeInputValue,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (!allowedKeys.includes(key)) {
      throw new TaskStateInputSafetyError(`${path} contains unrecognized property: ${key}`);
    }
  }

  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== presentKeyCount) {
    for (const key of ownKeys) {
      if (typeof key === "symbol") {
        throw new TaskStateInputSafetyError(`${path} must not contain symbol keys`);
      }
      if (!allowedKeys.includes(key)) {
        throw new TaskStateInputSafetyError(`${path} contains unrecognized property: ${key}`);
      }
    }
    throw new TaskStateInputSafetyError(`${path} must not contain non-enumerable properties`);
  }
  return record;
}

export function assertSafeControlFunction(value: RuntimeInputValue, path: string): void {
  rejectProxy(value, path);
  if (typeof value !== "function") {
    throw new TaskStateInputSafetyError(`${path} must be a function`);
  }
}

interface AuditState {
  values: number;
  bytes: number;
  ancestors: WeakSet<object>;
}

function addValue(state: AuditState, limits: InertInputLimits, path: string): void {
  state.values += 1;
  if (state.values > limits.maxValues) {
    throw new TaskStateInputSafetyError(
      `${path} exceeds the ${String(limits.maxValues)} value limit`,
    );
  }
}

function addBytes(state: AuditState, limits: InertInputLimits, value: string, path: string): void {
  state.bytes += Buffer.byteLength(value, "utf8");
  if (state.bytes > limits.maxBytes) {
    throw new TaskStateInputSafetyError(
      `${path} exceeds the ${String(limits.maxBytes)} UTF-8 byte limit`,
    );
  }
}

function cloneValue(
  value: RuntimeInputValue,
  path: string,
  depth: number,
  limits: InertInputLimits,
  state: AuditState,
): InertInputValue {
  if (depth > limits.maxDepth) {
    throw new TaskStateInputSafetyError(
      `${path} exceeds the ${String(limits.maxDepth)} nesting-depth limit`,
    );
  }
  addValue(state, limits, path);
  rejectProxy(value, path);

  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    addBytes(state, limits, value, path);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TaskStateInputSafetyError(`${path} must contain only finite numbers`);
    }
    return value;
  }
  if (typeof value !== "object") {
    throw new TaskStateInputSafetyError(`${path} contains a non-data value`);
  }

  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype === Date.prototype) {
    const timestamp = Date.prototype.getTime.call(value);
    if (!Number.isFinite(timestamp)) {
      throw new TaskStateInputSafetyError(`${path} must be a valid Date`);
    }
    const cloned = new Date(timestamp);
    addBytes(state, limits, cloned.toISOString(), path);
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !("value" in descriptor)) {
        throw new TaskStateInputSafetyError(`${path} must contain only own data properties`);
      }
      throw new TaskStateInputSafetyError(`${path} must not contain Date properties`);
    }
    if (Reflect.ownKeys(value).length !== 0) {
      throw new TaskStateInputSafetyError(`${path} must not contain Date properties`);
    }
    return cloned;
  }

  if (state.ancestors.has(value)) {
    throw new TaskStateInputSafetyError(`${path} must not contain cycles`);
  }
  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (prototype !== Array.prototype) {
        throw new TaskStateInputSafetyError(`${path} must be an exact plain array`);
      }
      const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
      if (
        lengthDescriptor === undefined ||
        !("value" in lengthDescriptor) ||
        typeof lengthDescriptor.value !== "number" ||
        !Number.isSafeInteger(lengthDescriptor.value) ||
        lengthDescriptor.value < 0
      ) {
        throw new TaskStateInputSafetyError(`${path} has an invalid array length`);
      }
      const length = lengthDescriptor.value;
      if (length * 2 > limits.maxValues - state.values) {
        throw new TaskStateInputSafetyError(
          `${path} exceeds the ${String(limits.maxValues)} value limit`,
        );
      }
      const clone: InertInputValue[] = [];
      for (let index = 0; index < length; index += 1) {
        const indexKey = String(index);
        addValue(state, limits, `${path}[index]`);
        addBytes(state, limits, indexKey, `${path}[index]`);
        const descriptor = Object.getOwnPropertyDescriptor(value, indexKey);
        if (descriptor === undefined || !("value" in descriptor) || !descriptor.enumerable) {
          throw new TaskStateInputSafetyError(`${path} must contain only dense data elements`);
        }
        clone.push(
          cloneValue(
            descriptor.value as RuntimeInputValue,
            `${path}[${String(index)}]`,
            depth + 1,
            limits,
            state,
          ),
        );
      }
      const arrayRecord = value as object as Record<string, RuntimeInputValue>;
      for (const key in arrayRecord) {
        if (!Object.hasOwn(value, key)) continue;
        const index = Number(key);
        if (!Number.isSafeInteger(index) || index < 0 || index >= length || String(index) !== key) {
          throw new TaskStateInputSafetyError(`${path} must not contain extra array keys`);
        }
      }
      const keys = Reflect.ownKeys(value);
      if (keys.length !== length + 1) {
        if (keys.some((key) => typeof key === "symbol")) {
          throw new TaskStateInputSafetyError(`${path} must not contain symbol keys`);
        }
        throw new TaskStateInputSafetyError(`${path} must be a dense array without extra keys`);
      }
      return clone;
    }

    if (prototype !== Object.prototype && prototype !== null) {
      throw new TaskStateInputSafetyError(`${path} must be a plain object`);
    }
    const clone = Object.create(null) as Record<string, InertInputValue>;
    let enumerableStringKeyCount = 0;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      addValue(state, limits, `${path}.{key}`);
      addBytes(state, limits, key, `${path}.{key}`);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !("value" in descriptor) || !descriptor.enumerable) {
        throw new TaskStateInputSafetyError(`${path} must contain only own data properties`);
      }
      enumerableStringKeyCount += 1;
      const child = cloneValue(
        descriptor.value as RuntimeInputValue,
        `${path}.{value}`,
        depth + 1,
        limits,
        state,
      );
      Object.defineProperty(clone, key, {
        value: child,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    assertOnlyEnumeratedStringKeys(value, path, enumerableStringKeyCount);
    return clone;
  } finally {
    state.ancestors.delete(value);
  }
}

/** Clone untrusted values without property reads or caller-code execution. */
export function cloneInertInput(
  value: RuntimeInputValue,
  path: string,
  limits: InertInputLimits = DECLARATIVE_INPUT_LIMITS,
): InertInputValue {
  return cloneValue(value, path, 0, limits, {
    values: 0,
    bytes: 0,
    ancestors: new WeakSet<object>(),
  });
}

export function assertExactJsonBytes(
  value: object | string | number | boolean | null,
  path: string,
  maxBytes = MAX_DECLARATIVE_JSON_BYTES,
): void {
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded, "utf8") > maxBytes) {
    throw new TaskStateInputSafetyError(
      `${path} exceeds the ${String(maxBytes)} serialized UTF-8 byte limit`,
    );
  }
}
