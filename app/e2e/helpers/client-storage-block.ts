import type { Page } from "@playwright/test";

/** Self-contained so Playwright can serialize it into the browser. */
export function setCommandStorageWriteBlock(blocked: boolean): void {
  const host = globalThis as typeof globalThis & {
    __uncE2eCommandStorageBlock?: {
      put: typeof IDBObjectStore.prototype.put;
      add: typeof IDBObjectStore.prototype.add;
    };
  };
  const prototype = IDBObjectStore.prototype;
  if (!blocked) {
    const originals = host.__uncE2eCommandStorageBlock;
    if (originals) {
      prototype.put = originals.put;
      prototype.add = originals.add;
      delete host.__uncE2eCommandStorageBlock;
    }
    return;
  }
  if (host.__uncE2eCommandStorageBlock) return;
  // Originals are restored by identity and invoked with the object store via .call.
  // oxlint-disable-next-line typescript/unbound-method
  const originals = { put: prototype.put, add: prototype.add };
  host.__uncE2eCommandStorageBlock = originals;
  prototype.put = function (value, key) {
    if (this.transaction.db.name === "unc-client-cache" && this.name === "commands") {
      throw new DOMException(
        "Command storage writes are blocked by the test",
        "QuotaExceededError",
      );
    }
    return originals.put.call(this, value, key);
  };
  prototype.add = function (value, key) {
    if (this.transaction.db.name === "unc-client-cache" && this.name === "commands") {
      throw new DOMException(
        "Command storage writes are blocked by the test",
        "QuotaExceededError",
      );
    }
    return originals.add.call(this, value, key);
  };
}

/** Call after hydration. Use the returned restore function in finally. */
export async function blockCommandStorageWrites(page: Page): Promise<() => Promise<void>> {
  await page.evaluate(setCommandStorageWriteBlock, true);
  return () => page.evaluate(setCommandStorageWriteBlock, false);
}
