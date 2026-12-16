import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  projects,
  projectGitRemotes as remotes,
  secrets,
  tasks,
} from "@/server/db/schema";
import { decryptAppSecret, encryptAppSecret } from "@/server/app-secrets/aead";
import { assertAppSecretsKeyring } from "@/server/app-secrets/keyring";
import { SECRET_NAMES } from "@/server/kbs/secret-names";
import {
  BackfillBlock,
  evidenceSchema,
  planPins,
  requireEvidence,
  validateRoot,
  type Evidence,
  type Tx,
} from "./backfill-evidence";
import { checkPending, fence, fenceForgeAdoption, frozenInventory } from "./backfill-fence";
import { patProofExpired, planPat } from "./backfill-pat";
import { digest, legacyOriginId, matchesClone } from "./legacy-authority";
import { planForgeAdoption } from "./backfill-forge";
import { planLegacyHook } from "./backfill-hook";

const INVENTORY_VERSION = 2;

function aad(table: "projects" | "project_git_remotes", rowId: string) {
  return { table, column: "webhook_secret_ciphertext", rowId };
}

async function prepare(tx: Tx, evidence: Evidence) {
  const { projectId, accountId, current } = evidence;
  const [p] = await tx
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.accountId, accountId)));
  requireEvidence(p, "missing or foreign project", projectId);
  const root = current && validateRoot(current, p.defaultBranch ?? "", projectId);
  const settings = {
    webhookId: p.webhookId,
    webhookCutoverIntegrationId: p.webhookCutoverIntegrationId,
    webhookEventsVersion: p.webhookEventsVersion,
    webhookIntegrationId: p.webhookIntegrationId,
    webhookReplacementPendingAt: p.webhookReplacementPendingAt,
    webhookBotDenied: p.webhookBotDenied,
    webhookSetupFailure: p.webhookSetupFailure,
    forgeAutomation: p.forgeAutomation,
  };
  requireEvidence(!p.webhookReplacementPendingAt, "unresolved hook replacement", projectId);
  if (root) {
    requireEvidence(
      p.repoUrl &&
        p.gitProvider &&
        matchesClone(root, p.repoUrl, p.gitProvider) &&
        (p.forgeRepoId === null || p.forgeRepoId === root.forgeRepoId),
      "project identity mismatch",
      projectId,
    );
    requireEvidence(
      current.webhookId === p.webhookId && (!p.webhookId || p.webhookSecret),
      "hook evidence mismatch",
      projectId,
    );
  } else {
    requireEvidence(
      [
        p.repoUrl,
        p.defaultBranch,
        p.gitProvider,
        p.forgeRepoId,
        p.webhookSecret,
        ...Object.values(settings),
      ].every((v) => v === null || v === 0),
      "missing current repository proof",
      projectId,
    );
  }
  const hook =
    p.webhookSecret === null ? null : decryptAppSecret(aad("projects", projectId), p.webhookSecret);
  const { inventory, history, pins, rows } = await planPins(tx, evidence, root);
  const owner = { projectId, accountId };
  const existing = await tx.select().from(remotes).where(eq(remotes.projectId, projectId));
  const moved = existing.length > 0;
  const pat = await planPat(tx, evidence, moved, p.gitTokenLogin, p.gitTokenEmail);
  const { metadata: hookMetadata, getBotExpiryBlocker } = await planLegacyHook(
    tx,
    owner,
    root,
    current,
    p,
    pat?.hookWitness ?? null,
  );
  const expected: (typeof remotes.$inferInsert)[] = [];
  if (root)
    expected.push({
      ...owner,
      ...root,
      ...settings,
      ...hookMetadata,
      id: legacyOriginId(owner),
      name: "origin",
      state: "attached",
      isDefault: true,
      forgeAutomationEpoch: p.forgeAutomationEpoch,
    });
  for (const [id, repo] of history)
    expected.push({
      ...owner,
      ...repo,
      id,
      name: "history-" + id,
      state: "retired",
      isDefault: false,
      webhookId: null,
      webhookCutoverIntegrationId: null,
      webhookEventsVersion: 0,
      webhookIntegrationId: null,
      webhookCallbackUrl: null,
      webhookRegistrarKind: null,
      webhookCredentialWitness: null,
      webhookInstalledGeneration: null,
      webhookReplacementPendingAt: null,
      webhookBotDenied: null,
      webhookSetupFailure: null,
      forgeAutomation: null,
      forgeAutomationEpoch: id,
    });
  requireEvidence(!moved || existing.length === expected.length, "partial remote set", projectId);
  for (const row of existing) {
    const wanted = expected.find((r) => r.id === row.id);
    const { repositoryConflictRevision, ...checkpoint } = row;
    const { webhookSecret, createdAt, updatedAt } = checkpoint;
    const clear =
      webhookSecret === null
        ? null
        : decryptAppSecret(aad("project_git_remotes", row.id), webhookSecret);
    requireEvidence(
      wanted &&
        repositoryConflictRevision === null &&
        isDeepStrictEqual(checkpoint, { ...wanted, webhookSecret, createdAt, updatedAt }) &&
        clear === (row.isDefault ? hook : null),
      "remote checkpoint mismatch",
      projectId,
    );
  }
  for (const row of rows)
    requireEvidence(
      row.remoteId === (moved ? (pins.get(row.id) ?? null) : null),
      "pin mismatch",
      row.id,
    );
  return {
    info: {
      projectId,
      moved,
      needed: expected.length > 0,
      tasks: rows.length,
      pinned: pins.size,
      remotes: expected.length,
      pat: !!pat,
      getBotExpiryBlocker,
      hash: digest([
        evidence,
        p.repoUrl,
        p.gitProvider,
        p.defaultBranch,
        p.branchNameTemplate,
        p.prePushHookTimeoutSeconds,
        p.nudgeOnMergeConflict,
        p.cleanupCommand,
        p.flags,
        p.forgeRepoId,
        p.gitTokenLogin,
        p.gitTokenEmail,
        p.webhookSecret,
        p.forgeAutomationEpoch,
        settings,
        expected,
        inventory,
        pat?.inventory,
      ]),
    },
    write: async () => {
      for (const row of expected) {
        const webhookSecret =
          row.isDefault && hook !== null
            ? encryptAppSecret(aad("project_git_remotes", row.id), hook)
            : null;
        await tx.insert(remotes).values({ ...row, webhookSecret });
      }
      for (const [taskId, remoteId] of pins)
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Offline table-locked backfill of dormant pins only; no task lifecycle or projection change.
        await tx
          .update(tasks)
          .set({ remoteId })
          .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));
      await pat?.write();
    },
  };
}

async function checkpoint(tx: Tx, proof: Evidence) {
  try {
    return await prepare(tx, proof);
  } catch (error) {
    if (error instanceof BackfillBlock) throw error;
    throw new BackfillBlock(
      JSON.stringify({
        reason: "invalid project evidence, encryption or storage",
        id: proof.projectId,
      }),
    );
  }
}

type Run =
  | { mode: "preflight"; baseline?: string }
  | { mode: "verify"; baseline: string }
  | { mode: "adopt-forge"; baseline: string; cutoverReady: boolean }
  | {
      mode: "apply";
      baseline: string;
      cutoverReady: boolean;
      onCommit?: (projectId: string) => void;
    };

async function inspect(db: AppDb, manifest: ReturnType<typeof evidenceSchema.parse>, run: Run) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read, read only`);
    await tx.execute(sql`set local time zone 'UTC'`);
    return inspectTransaction(tx, manifest, run);
  });
}

async function inspectTransaction(
  tx: Tx,
  manifest: ReturnType<typeof evidenceSchema.parse>,
  run: Run,
) {
  const { mode } = run;
  await checkPending(tx);
  const owners = await tx.select({ id: projects.id }).from(projects).orderBy(projects.id);
  const proofs = new Map(manifest.projects.map((p) => [p.projectId, p]));
  requireEvidence(
    proofs.size === owners.length && proofs.size === manifest.projects.length,
    "project inventory mismatch",
    "database",
  );
  const checks = [];
  for (const { id } of owners) {
    const proof = proofs.get(id);
    requireEvidence(proof, "missing project proof", id);
    const { info: check } = await checkpoint(tx, proof);
    requireEvidence(mode !== "preflight" || !check.moved, "destination not empty", id);
    requireEvidence(
      (mode !== "verify" && mode !== "adopt-forge") || !check.needed || check.moved,
      "missing checkpoint",
      id,
    );
    checks.push({ ...check, proof });
  }
  const slots = await tx.select({ id: secrets.id }).from(secrets).where(sql`
  (${secrets.scope}='project' and ${secrets.name}=${SECRET_NAMES.gitToken})
  or (${secrets.scope}='account' and ${secrets.name}=${SECRET_NAMES.gitPatToken})`);
  const integrations = await tx
    .select({ id: accountIntegrations.id })
    .from(accountIntegrations)
    .where(eq(accountIntegrations.provider, "git_pat"));
  const pats = checks.filter((c) => c.pat);
  requireEvidence(
    slots.length === pats.length &&
      new Set(pats.map((c) => c.proof.current?.pat?.secretId)).size === slots.length &&
      integrations.length === pats.filter((c) => c.moved).length,
    "unexpected PAT slots or integrations",
    "database",
  );
  const adoption =
    mode === "adopt-forge" ? await planForgeAdoption(tx, manifest.projects) : undefined;
  const frozen = await frozenInventory(tx, adoption?.exclude);
  // Current health is not part of the immutable backup inventory.
  const now = Date.now();
  const expiredPatProjects = pats.flatMap(({ proof, projectId }) => {
    const pat = proof.current?.pat;
    return pat && patProofExpired(pat, now) ? [projectId] : [];
  });
  const integrityOnly = mode === "preflight" && run.baseline !== undefined;
  const [expired] = expiredPatProjects;
  requireEvidence(integrityOnly || expired === undefined, "PAT expired", expired ?? "database");
  const expiredBotProjects = checks.flatMap(({ projectId, getBotExpiryBlocker }) => {
    const reason = getBotExpiryBlocker?.(now);
    if (!reason) return [];
    requireEvidence(integrityOnly, reason, projectId);
    return [projectId];
  });
  const report = {
    expiredPatProjects,
    expiredBotProjects,
    baseline: digest([INVENTORY_VERSION, manifest, checks.map((c) => c.hash), frozen]),
    inventoryVersion: INVENTORY_VERSION,
    projects: checks.length,
    pats: pats.length,
    tasks: checks.reduce((n, c) => n + c.tasks, 0),
    pins: checks.reduce((n, c) => n + c.pinned, 0),
    remotes: checks.reduce((n, c) => n + c.remotes, 0),
  };
  return { checks, report, adoption };
}

/** Only for a stopped installation. No legacy process may resume after a checkpoint. */
// oxlint-disable-next-line typescript/no-restricted-types -- Validate the external manifest before reading any field.
export async function offlineBackfill(db: AppDb, input: unknown, run: Run) {
  assertAppSecretsKeyring();
  const parsed = evidenceSchema.safeParse(input);
  requireEvidence(parsed.success, "invalid evidence format or write proof", "manifest");
  const manifest = parsed.data;
  // The trusted snapshot starts the verification window. Only the initial
  // preflight samples its age; the protected baseline freezes it for retries.
  const snapshot = Date.parse(manifest.snapshotAt);
  const windowMs = 15 * 60_000;
  const now = Date.now();
  requireEvidence(
    snapshot <= now && (run.baseline !== undefined || now - snapshot <= windowMs),
    "stale or future snapshot",
    "manifest",
  );
  for (const proof of manifest.projects) {
    if (!proof.current) continue;
    const verified = Date.parse(proof.current.verifiedAt);
    requireEvidence(
      verified >= snapshot && verified <= snapshot + windowMs && verified <= now,
      "verification outside snapshot window",
      proof.projectId,
    );
  }
  if (run.mode === "adopt-forge") {
    requireEvidence(run.cutoverReady, "cutover not acknowledged", "database");
    return db.transaction(async (tx) => {
      await fenceForgeAdoption(tx);
      const { report, adoption } = await inspectTransaction(tx, manifest, run);
      requireEvidence(
        run.baseline === report.baseline && adoption,
        "baseline mismatch",
        "database",
      );
      await adoption.write();
      const final = await inspectTransaction(tx, manifest, run);
      requireEvidence(
        final.adoption?.complete && final.report.baseline === run.baseline,
        "Forge adoption verification mismatch",
        "database",
      );
      return final.report;
    });
  }
  const { checks, report } = await inspect(db, manifest, run);
  if (run.mode === "preflight" && run.baseline === undefined) return report;
  requireEvidence(run.baseline === report.baseline, "baseline mismatch", "database");
  if (run.mode !== "apply") return report;
  requireEvidence(run.cutoverReady, "cutover not acknowledged", "database");
  for (const check of checks) {
    if (check.moved || !check.needed) continue;
    await db.transaction(async (tx) => {
      await fence(tx);
      await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, check.projectId))
        .for("update");
      await checkPending(tx);
      const live = await checkpoint(tx, check.proof);
      requireEvidence(
        !live.info.moved && live.info.hash === check.hash,
        "source changed",
        check.projectId,
      );
      const beforeExpiry = live.info.getBotExpiryBlocker?.(Date.now());
      if (beforeExpiry) requireEvidence(false, beforeExpiry, check.projectId);
      await live.write();
      const after = await checkpoint(tx, check.proof);
      requireEvidence(
        after.info.moved && after.info.hash === check.hash,
        "checkpoint failed",
        check.projectId,
      );
      const afterExpiry = after.info.getBotExpiryBlocker?.(Date.now());
      if (afterExpiry) requireEvidence(false, afterExpiry, check.projectId);
    });
    run.onCommit?.(check.projectId);
  }
  const final = await inspect(db, manifest, { mode: "verify", baseline: run.baseline });
  requireEvidence(final.report.baseline === run.baseline, "verification mismatch", "database");
  return final.report;
}
