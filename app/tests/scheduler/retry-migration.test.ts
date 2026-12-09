import fs from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { expect, it } from "vitest";
import { createPgliteDb } from "../helpers/pglite-db";
import { backfillLegacySecrets } from "@/server/kbs/backfill";
import { LocalKbsBroker } from "@/server/kbs/key-broker";
import { KBS_EXPAND_MIGRATION } from "../../scripts/db-migrate";

it("replays retry DDL and arms only unclaimed NULL safety deadlines", async () => {
  const pg = new PGlite({ extensions: { vector } });
  try {
    const root = path.resolve("drizzle/migrations");
    for (const name of (await fs.readdir(root)).sort()) {
      if (name === "20261013073343_chilly_prima") {
        await pg.exec(`INSERT INTO accounts (id, slug, created_at)
          VALUES ('retry-account', 'retry-account', now());
          INSERT INTO users (id, name, email) VALUES ('u', 'retry-user', 'retry@example.test');
          INSERT INTO members (id, user_id, organization_id, role, created_at)
          VALUES ('retry-member', 'u', 'retry-account', 'owner', now());
          INSERT INTO runtimes (id, owner_type, owner_id, name, api_key_hash, status,
          safety_check_at, claim_token, claim_until) VALUES
          ('idle', 'user', 'u', 'idle', 'idle-hash', 'disconnected', NULL, NULL, NULL),
          ('claimed', 'user', 'u', 'claimed', 'claimed-hash', 'disconnected', NULL, 'lease', now() - interval '1 second');`);
      }
      const contents = await fs.readFile(path.join(root, name, "migration.sql"), "utf8");
      await pg.exec(contents);
      if (name === KBS_EXPAND_MIGRATION) {
        const db = createPgliteDb(pg);
        await db.transaction(async (tx) => {
          await backfillLegacySecrets(tx);
        });
        await expect(new LocalKbsBroker(db).publicKey("retry-account")).resolves.toMatchObject({
          accountId: "retry-account",
          status: "active",
        });
      }
    }
    const rows = await pg.query<{
      id: string;
      armed: boolean;
      attempts: number;
      account_id: string;
      assignee_user_id: string;
    }>(`SELECT id, safety_check_at IS NOT NULL AS armed, safety_retry_attempts AS attempts,
        account_id, assignee_user_id FROM runtimes ORDER BY id`);
    expect(rows.rows).toEqual([
      {
        id: "claimed",
        armed: false,
        attempts: 0,
        account_id: "retry-account",
        assignee_user_id: "u",
      },
      { id: "idle", armed: true, attempts: 0, account_id: "retry-account", assignee_user_id: "u" },
    ]);
    await pg.exec(`INSERT INTO runtimes (id, account_id, assignee_user_id, name, api_key_hash, status)
      VALUES ('new', 'retry-account', 'u', 'new', 'new-hash', 'disconnected');`);
    expect(
      (
        await pg.query<{ armed: boolean }>(
          `SELECT safety_check_at IS NOT NULL AS armed FROM runtimes WHERE id='new'`,
        )
      ).rows[0]?.armed,
    ).toBe(true);
    await expect(
      pg.exec(`INSERT INTO runtimes (id, assignee_user_id, name, api_key_hash, status)
        VALUES ('no-account', 'u', 'no-account', 'synthetic-no-account-hash', 'disconnected')`),
    ).rejects.toMatchObject({ code: "23502", column: "account_id" });
  } finally {
    await pg.close();
  }
}, 60_000);
