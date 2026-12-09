import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";

/** Exercise the producer's real transaction, then inspect its writes before rollback. */
export function rollbackBeforeCommit(
  db: AppDb,
  inspect: ((tx: Tx) => Promise<void>) | ((tx: Tx) => Promise<boolean>),
): AppDb {
  return new Proxy(db, {
    get(target, key, receiver): AppDb[keyof AppDb] {
      if (key !== "transaction") return Reflect.get(target, key, receiver) as AppDb[keyof AppDb];
      return (<T>(body: (tx: Tx) => Promise<T>): Promise<T> =>
        db.transaction(async (tx) => {
          const result = await body(tx);
          if ((await inspect(tx)) === false) return result;
          throw new Error("producer rollback");
        })) as AppDb["transaction"];
    },
  });
}
