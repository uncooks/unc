/** Zero-argument opt-in observation; no secret material crosses this seam. */
const key = Symbol.for("unc.app-secret-decrypt-observer");
const registry = globalThis as typeof globalThis & { [key]?: { current?: () => void } };
export const appSecretDecryptObserver = (registry[key] ??= {});
