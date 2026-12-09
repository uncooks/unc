import type { Page } from "@playwright/test";
import type { CommandRow } from "@/lib/command-contract";

export type LegacyAcceptedCommandRow = Omit<CommandRow, "state" | "outcome"> & {
  state: "accepted";
  outcome: Omit<NonNullable<CommandRow["outcome"]>, "settleBy">;
};

/** Uses the hydrated schema and resolves only after the command write commits. */
export function seedLegacyAcceptedCommandInBrowser(serializedRow: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const row = JSON.parse(serializedRow) as LegacyAcceptedCommandRow;
    const open = indexedDB.open("unc-client-cache");
    open.onupgradeneeded = () => {
      open.transaction?.abort();
      reject(new Error("Hydrate the client-cache database before seeding a command"));
    };
    open.onerror = () => {
      reject(open.error ?? new Error("Could not open the client-cache database"));
    };
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains("commands")) {
        db.close();
        reject(new Error("Hydrate the commands store before seeding a command"));
        return;
      }
      const transaction = db.transaction("commands", "readwrite");
      transaction.oncomplete = () => {
        db.close();
        resolve();
      };
      transaction.onabort = () => {
        db.close();
        reject(transaction.error ?? new Error("Legacy command write aborted"));
      };
      try {
        // Strip runtime extras too, so a current outcome can supply the fixture.
        const outcome = Object.fromEntries(
          Object.entries(row.outcome).filter(([key]) => key !== "settleBy"),
        );
        transaction.objectStore("commands").put({ ...row, state: "accepted", outcome });
      } catch (error) {
        transaction.abort();
        db.close();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
  });
}

/** Seed while the sender is paused, then reload to exercise legacy accepted-row recovery. */
export async function seedLegacyAcceptedCommand(page: Page, row: LegacyAcceptedCommandRow) {
  await page.evaluate(seedLegacyAcceptedCommandInBrowser, JSON.stringify(row));
}
