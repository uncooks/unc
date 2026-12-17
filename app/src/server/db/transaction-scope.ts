import { AsyncLocalStorage } from "node:async_hooks";
import type { PgAsyncPreparedQuery, PreparedQueryConfig } from "drizzle-orm/pg-core";
import type { Tx } from "@/server/task-state/tx";

interface TransactionScope {
  active: boolean;
  parent?: TransactionScope;
}

const registry = globalThis as typeof globalThis & {
  __unc_transactionScopes?: AsyncLocalStorage<TransactionScope>;
  __unc_transactionParents?: WeakMap<object, Tx>;
  __unc_releasedSavepoints?: WeakSet<Tx>;
};
const scopes = (registry.__unc_transactionScopes ??= new AsyncLocalStorage<TransactionScope>());
const transactionParents = (registry.__unc_transactionParents ??= new WeakMap<object, Tx>());
const releasedSavepoints = (registry.__unc_releasedSavepoints ??= new WeakSet<Tx>());

/** Register actual savepoints, rather than transactions nested only in the async call stack. */
export function registerTransactionParent(parent: Tx, child: Tx): void {
  transactionParents.set(child, parent);
}

export function getTransactionParent(tx: object): Tx | undefined {
  return transactionParents.get(tx);
}

/** Record successful RELEASE, not merely completion of a savepoint body. */
export function registerReleasedSavepoint(tx: Tx): void {
  releasedSavepoints.add(tx);
}

export function isReleasedSavepoint(parent: Tx, child: Tx): boolean {
  return getTransactionParent(child) === parent && releasedSavepoints.has(child);
}

/** Track the whole BEGIN/COMMIT or savepoint lifetime, including detached continuations. */
export async function withTransactionScope<T>(run: () => Promise<T>): Promise<T> {
  const scope: TransactionScope = { active: true, parent: scopes.getStore() };
  try {
    return await scopes.run(scope, run);
  } finally {
    scope.active = false;
  }
}

export class RuntimeIoInTransactionError extends Error {
  constructor(commandType: string) {
    super(`Cannot send runtime command ${commandType} inside an open database transaction`);
    this.name = "RuntimeIoInTransactionError";
  }
}

export function assertRuntimeIoOutsideTransaction(commandType: string): void {
  for (let scope = scopes.getStore(); scope !== undefined; scope = scope.parent) {
    if (scope.active) throw new RuntimeIoInTransactionError(commandType);
  }
}

/** Root session guard shared by every savepoint and every prepared query in that session. */
export interface TransactionSqlSeal {
  runFinalStatement<T>(run: () => Promise<T>): Promise<T>;
  handToDriver(): void;
}

const sealRegistry = globalThis as typeof globalThis & {
  __unc_transactionSqlPrepares?: WeakMap<object, Tx["_"]["session"]["prepareQuery"]>;
  __unc_finalStatementAuthority?: AsyncLocalStorage<object>;
};
const guards = (sealRegistry.__unc_transactionSqlPrepares ??= new WeakMap());
const finalStatementAuthority = (sealRegistry.__unc_finalStatementAuthority ??=
  new AsyncLocalStorage<object>());

/**
 * Guard execution, not just query construction: prepared builders can outlive the body.
 * Drizzle's own COMMIT/ROLLBACK is permitted only after the callback hands control back.
 */
export function installTransactionSqlSeal(tx: Tx): TransactionSqlSeal {
  const session = tx._.session;
  if (typeof session.prepareQuery !== "function")
    throw new Error("Transaction SQL seal requires a Drizzle session");
  const prepare = guards.get(session) ?? session.prepareQuery.bind(session);
  guards.set(session, prepare);
  let sealed = false;
  let driver = false;
  let issued = false;
  const authority = session;
  session.prepareQuery = <T extends PreparedQueryConfig>(
    ...args: Parameters<Tx["_"]["session"]["prepareQuery"]>
  ): PgAsyncPreparedQuery<T> => {
    const prepared = prepare<T>(...args);
    const execute = prepared.execute.bind(prepared);
    const query = args[0];
    prepared.execute = (...values) => {
      if (sealed) {
        if (finalStatementAuthority.getStore() === authority && !issued) {
          issued = true;
        } else if (!(driver && /^(?:begin(?:\s.*)?|commit|rollback)$/i.test(query.sql))) {
          throw new Error("SQL after the final card statement is forbidden");
        }
      }
      return execute(...values);
    };
    return prepared;
  };
  return {
    runFinalStatement(run) {
      if (sealed) throw new Error("Root final statement already started");
      sealed = true;
      return finalStatementAuthority.run(authority, run);
    },
    handToDriver() {
      driver = true;
    },
  };
}

/** Physical card execution is callable only from the wrapper's one-statement capability. */
export function assertFinalCardStatementScope(tx: Tx): void {
  if (finalStatementAuthority.getStore() !== tx._.session)
    throw new Error("Card SQL requires the root final-statement scope");
}
