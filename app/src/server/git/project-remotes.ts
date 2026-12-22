import { randomUUID } from "node:crypto";
import { and, eq, ne } from "drizzle-orm";
import { normalizeBranchName } from "@/lib/git-ref";
import type { AppDb } from "@/server/db/client";
import { projects, projectGitRemotes as remotes, type GitProvider } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { repositoryCoordinates } from "./repo-url";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
interface Owner {
  accountId: string;
  projectId: string;
}
type Target = Owner & { id: string };
interface Evidence {
  repoUrl: string;
  gitProvider: GitProvider;
  origin: string;
  forgeRepoId: string;
}

function owned(owner: Owner) {
  return and(eq(remotes.accountId, owner.accountId), eq(remotes.projectId, owner.projectId));
}

async function lockProject(tx: Tx, owner: Owner) {
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, owner.projectId), eq(projects.accountId, owner.accountId)))
    .for("update");
  if (!project) throw new Error("Project not found");
}

/** Includes historical and quarantined rows; never fall back to another repository. */
export async function readProjectRemote(db: AppDbOrTx, target: Target) {
  const [row] = await db
    .select()
    .from(remotes)
    .where(and(owned(target), eq(remotes.id, target.id)));
  return row ?? null;
}

export async function defaultProjectRemote(db: AppDbOrTx, owner: Owner) {
  const [row] = await db
    .select()
    .from(remotes)
    .where(and(owned(owner), eq(remotes.isDefault, true)));
  return row ?? null;
}

function coordinates(input: Pick<Evidence, "repoUrl" | "origin" | "gitProvider">) {
  const canonical = repositoryCoordinates(input.repoUrl);
  if (canonical.origin !== input.origin || canonical.gitProvider !== input.gitProvider)
    throw new Error("Repository authority mismatch");
  return canonical;
}

/** Caller supplies verification evidence for attachment, legacy coordinates for quarantine. */
export async function insertProjectRemote(
  tx: Tx,
  input: Owner & { name?: string; defaultBranch: string } & (
      | (Evidence & { state: "attached" })
      | (Omit<Evidence, "forgeRepoId"> & { state: "quarantined"; forgeRepoId: string | null })
    ),
) {
  const repo = coordinates(input);
  const branch = normalizeBranchName(input.defaultBranch);
  if (!branch.ok || !branch.value) throw new Error("Invalid default branch");
  await lockProject(tx, input);
  const active = await tx
    .select({ name: remotes.name, isDefault: remotes.isDefault })
    .from(remotes)
    .where(and(owned(input), ne(remotes.state, "retired")));
  const name = active.length ? input.name?.trim().toLowerCase() : "origin";
  if (!name || !/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error("Invalid remote name");
  const [row] = await tx
    .insert(remotes)
    .values({
      id: randomUUID(),
      accountId: input.accountId,
      projectId: input.projectId,
      name,
      ...repo,
      defaultBranch: branch.value,
      forgeRepoId: input.forgeRepoId,
      state: input.state,
      isDefault: input.state === "attached" && !active.some((row) => row.isDefault),
    })
    .returning();
  if (!row) throw new Error("Remote insert returned no row");
  return row;
}

async function lockedRemote(tx: Tx, target: Target) {
  await lockProject(tx, target);
  const row = await readProjectRemote(tx, target);
  if (!row) throw new Error("Remote not found");
  return row;
}

export async function repairProjectRemote(tx: Tx, target: Target, evidence: Evidence) {
  const repo = coordinates(evidence);
  const row = await lockedRemote(tx, target);
  if (
    row.state !== "quarantined" ||
    !row.forgeRepoId ||
    row.forgeRepoId !== evidence.forgeRepoId ||
    row.gitProvider !== repo.gitProvider ||
    row.origin !== repo.origin
  )
    throw new Error("Cannot verify original remote identity");
  await tx
    .update(remotes)
    .set({
      ...repo,
      state: "attached",
      isDefault: !(await defaultProjectRemote(tx, target)),
      updatedAt: dbNow(),
    })
    .where(eq(remotes.id, row.id));
}

export async function setDefaultProjectRemote(tx: Tx, target: Target) {
  const row = await lockedRemote(tx, target);
  if (row.state !== "attached") throw new Error("Remote is not attached");
  if (row.isDefault) return;
  await tx
    .update(remotes)
    .set({ isDefault: false, updatedAt: dbNow() })
    .where(and(owned(target), eq(remotes.isDefault, true)));
  await tx
    .update(remotes)
    .set({ isDefault: true, updatedAt: dbNow() })
    .where(eq(remotes.id, row.id));
}

/** The caller must fence dependent work and settle cleanup before final retirement. */
export async function retireProjectRemote(tx: Tx, target: Target, next: "retiring" | "retired") {
  const row = await lockedRemote(tx, target);
  if (row.state !== (next === "retiring" ? "attached" : "retiring"))
    throw new Error("Invalid remote transition");
  if (row.isDefault) {
    const [other] = await tx
      .select({ id: remotes.id })
      .from(remotes)
      .where(and(owned(target), eq(remotes.state, "attached"), ne(remotes.id, row.id)))
      .limit(1);
    if (other) throw new Error("Choose another default first");
  }
  await tx
    .update(remotes)
    .set({ state: next, isDefault: false, updatedAt: dbNow() })
    .where(eq(remotes.id, row.id));
}
