import { kbsTrustAnchorSchema, kbsUrlSchema, type SealingKey } from "@/lib/kbs-account-key";
import { KbsKeyPendingError } from "./key-pending";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/server/db/client";
import { accountKeys, accounts, type AccountKeyStatus } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { publicKeySchema } from "@/lib/sealed-secret";
import {
  generateAccountKeyPair,
  releaseAccountKey,
  unwrapPrivateKey,
  wrapPrivateKey,
} from "./hpke-node";
import { requireMasterKey } from "./master-key";
export { KbsUnavailableError } from "./master-key";

export interface PublicAccountKey {
  accountId: string;
  kid: string;
  publicKey: string;
  status: AccountKeyStatus;
  authority?: SealingKey["authority"];
}
export interface ReleasedAccountKey extends PublicAccountKey {
  enc: string;
  ct: string;
}
interface OpenedAccountKey extends PublicAccountKey {
  privateKey: Uint8Array<ArrayBuffer>;
}
export interface RuntimeAttestation {
  kind: "runtime";
  runtimePublicKey: string;
}
export interface KeyBroker {
  provisionAccount(tx: AppDbOrTx, accountId: string): Promise<PublicAccountKey>;
  rotateAccountKey(tx: AppDbOrTx, accountId: string): Promise<PublicAccountKey>;
  publicKey(accountId: string): Promise<PublicAccountKey>;
  release(accountId: string, attestation: RuntimeAttestation): Promise<ReleasedAccountKey[]>;
}

function publicProjection(
  row: Pick<typeof accountKeys.$inferSelect, "id" | "accountId" | "publicKey" | "status">,
): PublicAccountKey {
  return { accountId: row.accountId, kid: row.id, publicKey: row.publicKey, status: row.status };
}

/** Minting and rotation serialize on the account row in the caller's transaction. */
export class LocalKbsBroker implements KeyBroker {
  constructor(private readonly db: AppDbOrTx = getDb()) {}

  private async assertLocal(db: AppDbOrTx, accountId: string): Promise<void> {
    const [account] = await db
      .select({ url: sql<string | null>`to_jsonb(${accounts})->>'kbs_url'` })
      .from(accounts)
      .where(eq(accounts.id, accountId));
    if (account?.url) throw new RemoteKbsUnsupportedError();
  }

  private async lockAccount(tx: AppDbOrTx, accountId: string): Promise<void> {
    const [account] = await tx
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.id, accountId))
      .for("update");
    if (!account) throw new Error("Account not found");
  }

  private async mint(tx: AppDbOrTx, accountId: string, master: Buffer): Promise<PublicAccountKey> {
    const kid = randomUUID();
    const pair = await generateAccountKeyPair();
    try {
      // Backfill runs at the expansion prefix: name only the local-custody columns.
      await tx.execute(sql`
        INSERT INTO account_keys (id, account_id, public_key, private_key_wrapped, status)
        VALUES (${kid}, ${accountId}, ${pair.publicKey},
          ${wrapPrivateKey(master, accountId, kid, pair.privateKey)}, 'active')
      `);
      return { accountId, kid, publicKey: pair.publicKey, status: "active" };
    } finally {
      pair.privateKey.fill(0);
    }
  }

  async provisionAccount(tx: AppDbOrTx, accountId: string): Promise<PublicAccountKey> {
    await this.assertLocal(tx, accountId);
    const master = requireMasterKey();
    try {
      const activeKey = () =>
        tx
          .select({
            id: accountKeys.id,
            accountId: accountKeys.accountId,
            publicKey: accountKeys.publicKey,
            status: accountKeys.status,
          })
          .from(accountKeys)
          .where(and(eq(accountKeys.accountId, accountId), eq(accountKeys.status, "active")))
          .limit(1);
      const [existing] = await activeKey();
      if (existing) return publicProjection(existing);
      await this.lockAccount(tx, accountId);
      const [rechecked] = await activeKey();
      return rechecked ? publicProjection(rechecked) : await this.mint(tx, accountId, master);
    } finally {
      master.fill(0);
    }
  }

  async rotateAccountKey(tx: AppDbOrTx, accountId: string): Promise<PublicAccountKey> {
    await this.assertLocal(tx, accountId);
    const master = requireMasterKey();
    try {
      await this.lockAccount(tx, accountId);
      await tx
        .update(accountKeys)
        .set({ status: "retiring" })
        .where(and(eq(accountKeys.accountId, accountId), eq(accountKeys.status, "active")));
      return await this.mint(tx, accountId, master);
    } finally {
      master.fill(0);
    }
  }

  async publicKey(accountId: string): Promise<PublicAccountKey> {
    await this.assertLocal(this.db, accountId);
    const [row] = await this.db
      .select({
        id: accountKeys.id,
        accountId: accountKeys.accountId,
        publicKey: accountKeys.publicKey,
        status: accountKeys.status,
      })
      .from(accountKeys)
      .where(and(eq(accountKeys.accountId, accountId), eq(accountKeys.status, "active")))
      .limit(1);
    if (!row) throw new Error("Account key is not provisioned");
    return publicProjection(row);
  }

  async release(accountId: string, attestation: RuntimeAttestation): Promise<ReleasedAccountKey[]> {
    await this.assertLocal(this.db, accountId);
    publicKeySchema.parse(attestation.runtimePublicKey);
    const master = requireMasterKey();
    const opened: OpenedAccountKey[] = [];
    try {
      const rows = await this.db
        .select({
          id: accountKeys.id,
          accountId: accountKeys.accountId,
          publicKey: accountKeys.publicKey,
          privateKeyWrapped: accountKeys.privateKeyWrapped,
          status: accountKeys.status,
        })
        .from(accountKeys)
        .where(
          and(
            eq(accountKeys.accountId, accountId),
            inArray(accountKeys.status, ["active", "retiring"]),
          ),
        )
        .orderBy(asc(accountKeys.id));
      if (rows.filter((row) => row.status === "active").length !== 1)
        throw new Error("Account must have exactly one active key for runtime release");
      for (const row of rows) {
        if (row.privateKeyWrapped === null)
          throw new Error("Account key has no local private half");
        opened.push({
          ...publicProjection(row),
          privateKey: unwrapPrivateKey(master, row.accountId, row.id, row.privateKeyWrapped),
        });
      }
      const released: ReleasedAccountKey[] = [];
      for (const key of opened) {
        released.push({
          accountId: key.accountId,
          kid: key.kid,
          status: key.status,
          publicKey: key.publicKey,
          ...(await releaseAccountKey(attestation.runtimePublicKey, key.kid, key.privateKey)),
        });
      }
      return released;
    } finally {
      master.fill(0);
      for (const key of opened) key.privateKey.fill(0);
    }
  }
}

export class RemoteKbsUnsupportedError extends Error {
  constructor() {
    super("remote_kbs_account");
    this.name = "RemoteKbsUnsupportedError";
  }
}

export class RemoteKbsBroker implements KeyBroker {
  constructor(
    private readonly db: AppDbOrTx,
    private readonly accountId: string,
  ) {}
  provisionAccount(): Promise<PublicAccountKey> {
    return Promise.reject(new RemoteKbsUnsupportedError());
  }
  rotateAccountKey(): Promise<PublicAccountKey> {
    return Promise.reject(new RemoteKbsUnsupportedError());
  }
  release(): Promise<ReleasedAccountKey[]> {
    return Promise.reject(new RemoteKbsUnsupportedError());
  }
  async publicKey(accountId: string): Promise<PublicAccountKey> {
    if (accountId !== this.accountId) throw new RemoteKbsUnsupportedError();
    const [account] = await this.db.select().from(accounts).where(eq(accounts.id, accountId));
    if (!account?.kbsUrl || account.kbsAuthorityType !== "trustee")
      throw new RemoteKbsUnsupportedError();
    const trustAnchor = kbsTrustAnchorSchema.parse(account.kbsTrustAnchor);
    const url = kbsUrlSchema.parse(account.kbsUrl);
    const [key] = await this.db
      .select()
      .from(accountKeys)
      .where(and(eq(accountKeys.accountId, accountId), eq(accountKeys.status, "active")))
      .limit(1);
    if (!key) throw new KbsKeyPendingError();
    if (!key.authoritySignature || key.privateKeyWrapped !== null)
      throw new Error("Invalid remote key custody");
    publicKeySchema.parse(key.publicKey);
    return {
      ...publicProjection(key),
      authority: { type: "trustee", url, trustAnchor, signature: key.authoritySignature },
    };
  }
}

export async function brokerFor(db: AppDbOrTx, accountId: string): Promise<KeyBroker> {
  const [account] = await db
    .select({ url: accounts.kbsUrl })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!account) throw new Error("Account not found");
  return account.url ? new RemoteKbsBroker(db, accountId) : new LocalKbsBroker(db);
}
