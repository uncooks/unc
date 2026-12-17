import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { instanceSettings, projects } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { readGithubAppCredentialGeneration } from "./github-app/config";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const workKey = z.strictObject({ kind: z.string(), id: z.string() });
const duty = z.strictObject({
  id: z.string(),
  accountId: z.string(),
  binding: hash,
  generation: hash,
  expires: z.number().nullable(),
  routes: z.array(z.string()),
});
const source = z.strictObject({
  kind: z.enum(["project_pat", "github_app", "gitlab_bot"]),
  id: z.string(),
  binding: hash,
});
export const upgradeState = z.strictObject({
  run: z.uuid(),
  source: source.nullable(),
  tasks: z.array(z.string()),
  work: z.array(workKey),
  hook: z.boolean(),
  signing: z.array(z.record(z.string(), z.unknown())),
  observers: z.array(hash),
  status: z.enum([
    "pending",
    "unavailable",
    "checking",
    "verified",
    "changed",
    "denied",
    "conflict",
    "retry",
  ]),
  attempt: z.uuid().optional(),
  mint: hash.optional(),
  until: z.number().optional(),
  moved: z.string().optional(),
  verifiedAt: z.number().optional(),
});
export type UpgradeState = z.infer<typeof upgradeState>;
export const upgradeReceipt = z.strictObject({
  version: z.literal(1),
  run: z.uuid(),
  database: z.string(),
  converted: z.boolean(),
  projects: z.array(z.string()),
  inventory: z.array(hash),
  issuer: hash.nullable(),
  work: z.array(workKey),
  observers: z.array(duty),
});
export type UpgradeReceipt = z.infer<typeof upgradeReceipt>;

const receiptBinding = {
  version: z.literal(1),
  database: z.string(),
  run: z.uuid(),
  baseline: hash,
};
export const machineReceipt = z.strictObject({
  ...receiptBinding,
  transfers: z.array(z.strictObject({ id: z.uuid(), evidence: hash })),
  work: z.array(workKey),
  blocked: z.array(z.strictObject({ id: z.string(), reason: z.string() })),
});
export type MachineReceipt = z.infer<typeof machineReceipt>;
const intakeSource = z.strictObject({
  epoch: hash,
  start: z.number(),
  repository: hash.optional(),
});
export const releaseReceipt = z.strictObject({
  intake: z
    .strictObject({
      version: z.literal(1),
      gap: z.number(),
      peers: z.record(
        z.uuid(),
        z.strictObject({
          start: z.number(),
          through: z.number(),
          slots: z.array(
            z.union([z.number(), z.strictObject({ seq: z.number(), at: z.number() })]),
          ),
        }),
      ),
      sources: z.record(hash, intakeSource),
      displaced: z
        .array(
          z.union([
            z.strictObject({ until: z.number(), repo: hash, source: intakeSource.nullable() }),
            z.strictObject({ until: z.number(), gap: z.number(), earliest: z.number() }),
          ]),
        )
        .optional(),
      unbound: z.record(hash, z.number()).optional(),
    })
    .optional(),
  ...receiptBinding,
  machine: hash,
  holds: z.array(z.strictObject({ id: z.string(), git_upgrade: upgradeState })),
  clearance: hash,
  completed: z.array(hash).optional(),
});
export type ReleaseReceipt = z.infer<typeof releaseReceipt>;

// Bind a terminal disposition to this exact clearance and original transfer,
// without retaining payloads, mailbox IDs or recipient identities.
export function transferCompletion(
  archive: ReleaseReceipt,
  transfer: MachineReceipt["transfers"][number],
  decision: "followup" | "ignored",
) {
  return hashTaskStatePayload({ clearance: archive.clearance, transfer, decision });
}

export function completedTransfers(archive: ReleaseReceipt, machine: MachineReceipt) {
  const proofs = new Set(archive.completed);
  const completed = new Map<string, "followup" | "ignored">();
  for (const entry of machine.transfers) {
    for (const disposition of ["followup", "ignored"] as const) {
      if (proofs.delete(transferCompletion(archive, entry, disposition)))
        completed.set(entry.id, disposition);
    }
  }
  if (proofs.size || completed.size !== (archive.completed?.length ?? 0))
    throw Error("Inconsistent transfer completion");
  return completed;
}

export function holdDigest({ run, work, tasks, signing, observers, hook }: UpgradeState) {
  return hashTaskStatePayload({ run, work, tasks, signing, observers, hook });
}

export async function projectUpgradeHeld(db: AppDbOrTx, id: string) {
  const [row] = await db
    .select({ held: sql<boolean>`${projects.gitUpgrade} is not null` })
    .from(projects)
    .where(eq(projects.id, id));
  return !!row?.held;
}

export async function databaseIdentity(db: AppDbOrTx) {
  const {
    rows: [row],
  } = await db.execute<{ identity: string }>(
    sql`SELECT current_database() || ':' || oid::text identity FROM pg_database WHERE datname=current_database()`,
  );
  if (!row) throw new Error("Database identity missing");
  return row.identity;
}

/** Deployment provenance, never proof that a provider or hook is ready. */
export async function checkUpgrade(db: AppDbOrTx) {
  const [row] = await db
    .select()
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "git_upgrade"));
  const parsed = upgradeReceipt.safeParse(row?.value);
  if (!parsed.success || parsed.data.database !== (await databaseIdentity(db)))
    throw new Error("Stop all writers and run the matched migration before starting unc.");
  const receipt = parsed.data;
  let { rows } = await db.execute<{ id: string; git_upgrade: UpgradeState }>(
    sql`select id,git_upgrade from projects where git_upgrade is not null order by id`,
  );
  const [released] = await db
    .select()
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "git_release"));
  if (released) {
    const archive = releaseReceipt.parse(released.value);
    const [transfer] = await db
      .select()
      .from(instanceSettings)
      .where(eq(instanceSettings.key, "git_machine"));
    const machine = machineReceipt.parse(transfer?.value);
    if (
      rows.length ||
      archive.run !== receipt.run ||
      archive.database !== receipt.database ||
      archive.baseline !== hashTaskStatePayload(receipt) ||
      archive.machine !== hashTaskStatePayload(machine) ||
      machine.database !== receipt.database ||
      machine.run !== receipt.run ||
      machine.baseline !== archive.baseline ||
      machine.blocked.length ||
      archive.clearance !==
        hashTaskStatePayload({
          baseline: receipt,
          machine,
          holds: archive.holds,
          outstanding: machine.work.filter(
            (w) => w.kind !== "forge delivery" || !machine.transfers.some((t) => t.id === w.id),
          ),
        })
    )
      throw Error("Inconsistent Git release");
    completedTransfers(archive, machine);
    rows = archive.holds;
  }
  if (
    (!receipt.converted && rows.length) ||
    rows.length !== receipt.projects.length ||
    rows.length !== receipt.inventory.length ||
    rows.some(
      (r, i) =>
        receipt.projects[i] !== r.id ||
        upgradeState.safeParse(r.git_upgrade).data?.run !== receipt.run ||
        holdDigest(r.git_upgrade) !== receipt.inventory[i],
    )
  )
    throw new Error("Incomplete Git conversion. Restore the matched backup.");
  if (receipt.converted && receipt.issuer !== (await readGithubAppCredentialGeneration(db)))
    throw new Error("Restore the GitHub App configuration used during migration.");
  return receipt;
}
