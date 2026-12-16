import { eq } from "drizzle-orm";
import type { AppDb } from "./client";
import { accounts } from "./schema";
import type { Tx } from "@/server/task-state/tx";

const admittedAccounts = new WeakMap<object, Set<string>>();
const heldAccounts = new WeakMap<object, Set<string>>();

export interface AccountDeletionAuthority {
  id: string;
  deletionStartedAt: Date | null;
}

export class AccountDeletionStartedError extends Error {
  readonly code = "account_deletion_started";

  constructor() {
    super("Account is being deleted");
    this.name = "AccountDeletionStartedError";
  }
}

/** Discovery only; normal admission must retain the shared account lock until commit. */
export async function readAccountDeletionAuthority(
  db: AppDb | Tx,
  accountId: string,
): Promise<AccountDeletionAuthority | null> {
  const [account] = await db
    .select({ id: accounts.id, deletionStartedAt: accounts.deletionStartedAt })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1);
  return account ?? null;
}

/** Acquire after all Canvas advisory prelocks, before any provider/member/project/task owners. */
export async function lockAccountDeletionAuthority(
  tx: Tx,
  accountId: string,
  mode: "share" | "update" | "key share" = "share",
  options: { noWait?: true } = {},
): Promise<AccountDeletionAuthority> {
  const [account] = await tx
    .select({ id: accounts.id, deletionStartedAt: accounts.deletionStartedAt })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1)
    .for(mode, options.noWait ? { noWait: true } : undefined);
  if (!account) throw new Error("Account not found");
  const held = heldAccounts.get(tx) ?? new Set<string>();
  held.add(accountId);
  heldAccounts.set(tx, held);
  return account;
}

/** This exact transaction holds the account lock; the caller reads the row in its own statement. */
export function assertAccountDeletionAuthorityHeldSync(tx: AppDb | Tx, accountId: string): void {
  if (!heldAccounts.get(tx)?.has(accountId))
    throw new Error("Account deletion authority is not held");
}

/** Purpose-neutral evidence of an account lock held by this exact transaction. */
export async function assertAccountDeletionAuthorityHeld(
  tx: AppDb | Tx,
  accountId: string,
): Promise<AccountDeletionAuthority> {
  if (!heldAccounts.get(tx)?.has(accountId))
    throw new Error("Account deletion authority is not held");
  const account = await readAccountDeletionAuthority(tx, accountId);
  if (!account) throw new Error("Account not found");
  return account;
}

export function assertAccountNotDeleting(account: AccountDeletionAuthority): void {
  if (account.deletionStartedAt !== null) throw new AccountDeletionStartedError();
}

/** Normal create/bind admission; SHARE conflicts with the logical-deletion starter's UPDATE. */
export async function lockAccountNotDeleting(
  tx: Tx,
  accountId: string,
): Promise<AccountDeletionAuthority> {
  const account = await lockAccountDeletionAuthority(tx, accountId);
  assertAccountNotDeleting(account);
  let admitted = admittedAccounts.get(tx);
  if (!admitted) {
    admitted = new Set();
    admittedAccounts.set(tx, admitted);
  }
  admitted.add(accountId);
  return account;
}

/** Constructors require admission from this exact transaction, never acquire it after owner locks. */
export async function assertAccountNotDeletingAuthorityHeld(
  tx: AppDb | Tx,
  accountId: string,
): Promise<void> {
  if (!admittedAccounts.get(tx)?.has(accountId)) {
    throw new Error("Account deletion admission is not held");
  }
  // The retained SHARE lock protects this read; also reject a clock set by this transaction.
  const account = await readAccountDeletionAuthority(tx, accountId);
  if (!account) throw new Error("Account not found");
  assertAccountNotDeleting(account);
}
