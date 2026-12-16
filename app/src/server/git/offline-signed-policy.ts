import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { normalizeBranchName } from "@/lib/git-ref";
import type { AppDb } from "@/server/db/client";
import { projectGitRemotes, projects, remoteBranchRules } from "@/server/db/schema";
import { evidenceSchema, requireEvidence, type Tx } from "./backfill-evidence";
import { digest, legacyOriginId, matchesClone } from "./legacy-authority";
import { offlineBackfill } from "./offline-backfill";

const id = z.string().min(1);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const instant = z.iso.datetime();
const proofSchema = z.strictObject({
  accountId: id,
  projectId: id,
  repoUrl: id,
  gitProvider: z.enum(["github", "gitlab"]),
  branch: id,
  forgeRepoId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  checkedAt: instant,
});
const tupleSchema = proofSchema.extend({ remoteId: id });
const captureSchema = z.strictObject({
  source: hash,
  originals: z.array(proofSchema),
  attached: z.array(tupleSchema),
});
const entrySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("attached"), capture: captureSchema }),
  z.strictObject({
    kind: z.literal("legacy"),
    capture: captureSchema,
    manifest: evidenceSchema,
    manifestBaseline: hash,
  }),
]);
export const transferSchema = z.strictObject({
  entry: entrySchema,
  inventory: hash,
  routes: hash,
  tuples: z.array(tupleSchema),
});
export const receiptSchema = z.strictObject({
  accountId: id,
  projectId: id,
  remoteId: id,
  forgeRepoId: proofSchema.shape.forgeRepoId,
  branch: id,
  checkedAt: instant,
  requiresSignedCommits: z.literal(false),
});
const releaseSchema = z.strictObject({
  transfer: transferSchema,
  receipts: z.array(receiptSchema),
});

type Capture = z.infer<typeof captureSchema>;
type Transfer = z.infer<typeof transferSchema>;
type Tuple = Transfer["tuples"][number];

async function legacyRules(tx: Tx) {
  return (
    await tx.execute<{
      accountId: string;
      projectId: string;
      repoUrl: string;
      gitProvider: "github" | "gitlab";
      branch: string;
      checkedAt: string;
    }>(sql`
    SELECT p.account_id AS "accountId", r.project_id AS "projectId", r.repo_url AS "repoUrl",
      r.git_provider AS "gitProvider", r.branch,
      to_char(r.checked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "checkedAt"
    FROM project_branch_rules r JOIN projects p ON p.id = r.project_id
    WHERE r.requires_signed_commits IS TRUE
    ORDER BY r.project_id COLLATE "C", r.branch COLLATE "C"
  `)
  ).rows;
}

async function attachedRules(tx: Tx) {
  const result = await tx.execute(sql`
    SELECT m.account_id AS "accountId", r.project_id AS "projectId", m.repo_url AS "repoUrl",
      m.git_provider AS "gitProvider", r.branch, r.forge_repo_id AS "forgeRepoId",
      to_char(r.checked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "checkedAt",
      r.remote_id AS "remoteId"
    FROM remote_branch_rules r JOIN project_git_remotes m
      ON m.project_id = r.project_id AND m.id = r.remote_id
    WHERE m.state = 'attached' AND r.requires_signed_commits IS TRUE
    ORDER BY r.remote_id COLLATE "C", r.branch COLLATE "C"
  `);
  return z.array(tupleSchema).parse(result.rows);
}

type LegacyRule = Awaited<ReturnType<typeof legacyRules>>[number];

function originals(capture: Capture, rules: readonly LegacyRule[]) {
  requireEvidence(
    digest([rules, capture.attached]) === capture.source,
    "affirmative baseline changed",
    "database",
  );
  requireEvidence(
    capture.originals.length === rules.length,
    "incomplete original ID evidence",
    "database",
  );
  return rules.map((rule) => {
    const found = capture.originals.filter(
      (proof) =>
        proof.projectId === rule.projectId &&
        proof.accountId === rule.accountId &&
        proof.repoUrl === rule.repoUrl &&
        proof.gitProvider === rule.gitProvider &&
        proof.branch === rule.branch &&
        proof.checkedAt === rule.checkedAt,
    );
    const branch = normalizeBranchName(rule.branch);
    const [proof] = found;
    requireEvidence(
      proof && found.length === 1 && branch.ok && branch.value === rule.branch,
      "missing or ambiguous original ID or branch",
      rule.projectId,
    );
    return { ...rule, forgeRepoId: proof.forgeRepoId };
  });
}

async function stop(tx: Tx, stage: "capture" | "transfer") {
  await tx.execute(sql`LOCK TABLE projects, project_branch_rules, git_push_requests
    IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
  if (stage === "transfer") {
    await tx.execute(sql`LOCK TABLE project_git_remotes, remote_branch_rules, tasks, task_states, agents
      IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
  }
  const active = await tx.execute<{ id: string }>(sql`
    SELECT id FROM git_push_requests
    WHERE origin = 'ssh' AND state IN ('dispatching', 'awaiting_result', 'running') LIMIT 1
  `);
  requireEvidence(!active.rows[0], "undrained SSH push", active.rows[0]?.id ?? "database");
}

async function inventory(tx: Tx, checkComplete: boolean) {
  const remotes = await tx.select().from(projectGitRemotes).orderBy(projectGitRemotes.id);
  const owners = await tx
    .select({
      accountId: projects.accountId,
      projectId: projects.id,
      repoUrl: projects.repoUrl,
      gitProvider: projects.gitProvider,
      forgeRepoId: projects.forgeRepoId,
    })
    .from(projects)
    .orderBy(projects.id);
  const pins = (
    await tx.execute<{
      id: string;
      project_id: string;
      remote_id: string | null;
      writable: boolean;
    }>(sql`
    SELECT t.id, t.project_id, t.remote_id, (
      ((t.delivery_code = 'required' OR t.code_target IS NOT NULL)
       AND s.phase IS DISTINCT FROM 'closed' AND t.error_archived_at IS NULL)
      OR EXISTS (
        SELECT 1 FROM agents a
        WHERE a.task_id = t.id AND a.wire_name = 'coordinator' AND a.runtime_id IS NOT NULL
          AND a.worktree_path <> '' AND a.execution_repo->>'kind' = 'git'
          AND a.execution_repo->>'readOnly' = 'false'
          AND a.execution_repo->'verifiedOwner' IS NOT NULL
      )) AS writable
    FROM tasks t LEFT JOIN task_states s ON s.task_id = t.id ORDER BY t.id COLLATE "C"
  `)
  ).rows;
  for (const pin of pins) {
    if (!pin.writable) continue;
    requireEvidence(
      remotes.some(
        (r) =>
          r.id === pin.remote_id &&
          r.projectId === pin.project_id &&
          r.state === "attached" &&
          r.forgeRepoId !== null,
      ),
      "missing or invalid writable task pin",
      pin.id,
    );
  }
  if (checkComplete) {
    for (const owner of owners) {
      const { repoUrl, gitProvider, forgeRepoId } = owner;
      const owned = remotes.filter(
        (r) => r.projectId === owner.projectId && r.accountId === owner.accountId,
      );
      requireEvidence(
        !repoUrl ||
          (gitProvider &&
            owned.some(
              (r) =>
                r.state === "attached" &&
                r.forgeRepoId &&
                (!forgeRepoId || r.forgeRepoId === forgeRepoId) &&
                matchesClone(r, repoUrl, gitProvider),
            )),
        "unconverted or uncertain project ownership",
        owner.projectId,
      );
    }
    requireEvidence(
      remotes.every((r) => r.state === "attached" || r.state === "retired"),
      "unsettled remote inventory",
      "database",
    );
  }
  const routes = remotes.map((r) => ({
    accountId: r.accountId,
    projectId: r.projectId,
    remoteId: r.id,
    state: r.state,
    repoUrl: r.repoUrl,
    origin: r.origin,
    gitProvider: r.gitProvider,
    forgeRepoId: r.forgeRepoId,
    defaultBranch: r.defaultBranch,
  }));
  return {
    remotes,
    inventory: digest([remotes, owners, pins]),
    routes: digest([routes, owners, pins]),
  };
}

async function prepare(
  tx: Tx,
  entry: z.infer<typeof entrySchema>,
  checkComplete: boolean,
): Promise<Transfer> {
  const evidence = originals(entry.capture, await legacyRules(tx));
  const view = await inventory(tx, checkComplete && entry.kind === "attached");
  const tuples = evidence.map((rule) => {
    const candidates = view.remotes.filter(
      (r) =>
        r.accountId === rule.accountId &&
        r.projectId === rule.projectId &&
        r.state === "attached" &&
        matchesClone(r, rule.repoUrl, rule.gitProvider),
    );
    const remote = candidates[0];
    requireEvidence(
      candidates.length === 1 && remote?.forgeRepoId === rule.forgeRepoId,
      "no unique attached route with the original ID",
      rule.projectId,
    );
    if (entry.kind === "legacy") {
      const proof = entry.manifest.projects.find(
        (p) => p.projectId === rule.projectId && p.accountId === rule.accountId,
      );
      requireEvidence(
        proof?.current?.forgeRepoId === rule.forgeRepoId && remote.id === legacyOriginId(rule),
        "route not verified by legacy conversion",
        rule.projectId,
      );
    }
    return { ...rule, remoteId: remote.id };
  });
  // Activation can replace a true observation with unknown. Always replay the
  // protected capture, never select the release worklist from refreshed rows.
  for (const rule of entry.capture.attached) {
    const remote = view.remotes.find((r) => r.id === rule.remoteId);
    const branch = normalizeBranchName(rule.branch);
    requireEvidence(
      remote?.state === "attached" &&
        remote.accountId === rule.accountId &&
        remote.projectId === rule.projectId &&
        remote.forgeRepoId === rule.forgeRepoId &&
        remote.repoUrl === rule.repoUrl &&
        matchesClone(remote, rule.repoUrl, rule.gitProvider) &&
        branch.ok &&
        branch.value === rule.branch,
      "attached rule identity or branch changed",
      rule.remoteId,
    );
    const overlap = tuples.find((t) => t.remoteId === rule.remoteId && t.branch === rule.branch);
    if (!overlap) tuples.push(rule);
    else if (overlap.checkedAt < rule.checkedAt) overlap.checkedAt = rule.checkedAt;
  }
  return { entry, inventory: view.inventory, routes: view.routes, tuples };
}

async function installed(tx: Tx, tuple: Tuple) {
  const [row] = await tx
    .select({
      projectId: remoteBranchRules.projectId,
      forgeRepoId: remoteBranchRules.forgeRepoId,
      required: remoteBranchRules.requiresSignedCommits,
      readError: remoteBranchRules.readError,
      checkedAt: sql<string>`to_char(${remoteBranchRules.checkedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(remoteBranchRules)
    .where(
      and(
        eq(remoteBranchRules.remoteId, tuple.remoteId),
        eq(remoteBranchRules.branch, tuple.branch),
      ),
    );
  if (row)
    requireEvidence(
      row.projectId === tuple.projectId && row.forgeRepoId === tuple.forgeRepoId,
      "destination rule belongs to another identity",
      tuple.remoteId,
    );
  return row;
}

type Run = "capture" | "preflight" | "apply" | "verify" | "release";

export async function offlineSignedPolicy(
  db: AppDb,
  // oxlint-disable-next-line typescript/no-restricted-types -- Validate offline operator input before reading it.
  input: unknown,
  run: Run,
  checkObservers?: (tx: Tx, transfer: Transfer, receipts: object[]) => Promise<object>,
) {
  if (run === "capture") {
    const parsed = z.array(proofSchema).safeParse(input);
    requireEvidence(parsed.success, "invalid original ID evidence", "input");
    const proofs = parsed.data;
    return db.transaction(async (tx) => {
      await stop(tx, "capture");
      // Capture also runs on databases predating remote hook storage.
      const storage = await tx.execute<{ present: boolean }>(
        sql`SELECT to_regclass('remote_branch_rules') IS NOT NULL AS present`,
      );
      const present = storage.rows[0]?.present;
      if (present) {
        await tx.execute(sql`LOCK TABLE project_git_remotes, remote_branch_rules
          IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
      }
      const rules = await legacyRules(tx);
      const attached = present ? await attachedRules(tx) : [];
      const capture = { source: digest([rules, attached]), originals: proofs, attached };
      originals(capture, rules);
      return capture;
    });
  }
  if (run === "preflight") {
    const parsed = entrySchema.safeParse(input);
    requireEvidence(parsed.success, "invalid entry proof", "input");
    const entry = parsed.data;
    if (entry.kind === "legacy") {
      await offlineBackfill(db, entry.manifest, {
        mode: "verify",
        baseline: entry.manifestBaseline,
      });
    }
    return db.transaction(async (tx) => {
      await stop(tx, "transfer");
      requireEvidence(
        isDeepStrictEqual(await attachedRules(tx), entry.capture.attached),
        "attached affirmative baseline changed",
        "database",
      );
      const transfer = await prepare(tx, entry, true);
      for (const tuple of transfer.tuples) await installed(tx, tuple);
      return transfer;
    });
  }

  const parsed = (
    run === "release"
      ? releaseSchema
      : transferSchema.transform((transfer) => ({
          transfer,
          receipts: [],
        }))
  ).safeParse(input);
  requireEvidence(parsed.success, "invalid transfer baseline", "input");
  const { transfer, receipts } = parsed.data;
  return db.transaction(async (tx) => {
    await stop(tx, "transfer");
    const live = await prepare(tx, transfer.entry, run !== "release");
    requireEvidence(
      isDeepStrictEqual(live.tuples, transfer.tuples) &&
        live.routes === transfer.routes &&
        (run === "release" || live.inventory === transfer.inventory),
      "transfer inventory changed",
      "database",
    );
    for (const tuple of live.tuples) {
      const existing = await installed(tx, tuple);
      if (run === "apply" && existing?.required !== true) {
        await tx.execute(sql`
          INSERT INTO remote_branch_rules (project_id, remote_id, forge_repo_id, branch, requires_signed_commits, checked_at)
          VALUES (${tuple.projectId}, ${tuple.remoteId}, ${tuple.forgeRepoId}, ${tuple.branch}, true, ${tuple.checkedAt}::timestamptz)
          ON CONFLICT (remote_id, branch) DO UPDATE SET requires_signed_commits = true,
            checked_at = excluded.checked_at, read_error = NULL
        `);
      } else if (existing?.required !== true) {
        const confirmed =
          run === "release" &&
          existing?.required === false &&
          !existing.readError &&
          existing.checkedAt > tuple.checkedAt &&
          receipts.some(
            (r) =>
              r.accountId === tuple.accountId &&
              r.projectId === tuple.projectId &&
              r.remoteId === tuple.remoteId &&
              r.forgeRepoId === tuple.forgeRepoId &&
              r.branch === tuple.branch &&
              r.checkedAt === existing.checkedAt,
          );
        requireEvidence(
          confirmed,
          "affirmative rule missing or not definitively superseded",
          tuple.remoteId,
        );
      }
    }
    const observers = await checkObservers?.(tx, transfer, receipts);
    return { verified: live.tuples.length, ...observers };
  });
}

/** Activation revalidates the protected worklist before any bound provider reads. */
// oxlint-disable-next-line typescript/no-restricted-types -- The activation worklist is external operator input.
export async function activationPolicyTargets(db: AppDb, input: unknown) {
  const parsed = transferSchema.safeParse(input);
  requireEvidence(parsed.success, "invalid transfer baseline", "input");
  return db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read, read only`);
    const transfer = parsed.data;
    const live = await prepare(tx, transfer.entry, false);
    requireEvidence(
      isDeepStrictEqual(live.tuples, transfer.tuples) && live.routes === transfer.routes,
      "transfer inventory changed",
      "database",
    );
    return live.tuples;
  });
}
