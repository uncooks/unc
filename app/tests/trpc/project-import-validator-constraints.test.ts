/**
 * `projectTransfer.import` must not smuggle a workflow past the validator
 * invariants (unc/goal-workflows-need-to-have-abi-518).
 *
 * The bundle carries neither `isValidator` (imported roles keep whatever the
 * TARGET project already has) nor `isGoalWorkflow` — so an import can wire
 * pre-existing validator roles into a regular workflow and reach a state
 * workflow.create/update forbid. The import probes the effective role set and
 * skips the offending workflow with a warning, rather than aborting the whole
 * all-or-nothing transaction over one bad entry.
 */
import { describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import JSZip from "jszip";
import { ulid } from "ulid";
import { memories, roles, workflowRoles, workflows } from "@/server/db/schema";
import { projectTransferRouter } from "@/server/trpc/routers/project-transfer";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";

function buildCtx(db: TestDb, s: Awaited<ReturnType<typeof scaffoldTask>>) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "test",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

interface ExportedWorkflow {
  name: string;
  coordinatorRoleName: string;
  participantRoleNames: string[];
  isGoalWorkflow?: boolean;
  isCollabWorkflow?: boolean;
  defaultValidatorRoleName?: string | null;
}

interface ExportedMemory {
  seq: number;
  description: string;
  kindName: string;
  content: string;
  readOnly: boolean;
  visibility: number;
}

interface ExportedMemoryKind {
  name: string;
  description: string;
}

/**
 * Minimal valid bundle. `roleNames` must list every role the workflows
 * reference — the import only maps names it saw in roles.json. The bundle now
 * carries `isValidator` (M1), so a role named in `validatorRoleNames` is exported
 * as a validator; the import applies that flag, which is precisely how a bundle
 * can wire validators into a workflow and reach a state the authoring surfaces
 * forbid.
 */
async function buildZipBase64(
  roleNames: string[],
  workflowsJson: ExportedWorkflow[],
  validatorRoleNames: string[] = [],
  memoriesJson: ExportedMemory[] = [],
  memoryKindsJson: ExportedMemoryKind[] = [],
): Promise<string> {
  const validators = new Set(validatorRoleNames);
  const zip = new JSZip();
  zip.file("prompt-rules.json", "[]");
  zip.file("command-guardrails.json", "[]");
  zip.file("model-compaction-policies.json", "[]");
  zip.file(
    "manifest.json",
    JSON.stringify({ version: 4, exportedAt: new Date(0).toISOString(), projectSlug: "src" }),
  );
  zip.file(
    "roles.json",
    JSON.stringify(
      roleNames.map((name) => ({
        name,
        description: name,
        systemPrompt: "imported prompt",
        agent: { type: "claude", model: "sonnet" },
        isValidator: validators.has(name),
      })),
    ),
  );
  zip.file("workflows.json", JSON.stringify(workflowsJson));
  zip.file("memory-kinds.json", JSON.stringify(memoryKindsJson));
  zip.file("memories.json", JSON.stringify(memoriesJson));
  return zip.generateAsync({ type: "base64" });
}

/** A standalone role in the project, not attached to any workflow. */
async function addRole(
  db: TestDb,
  projectId: string,
  name: string,
  isValidator: boolean,
): Promise<string> {
  const id = ulid();
  await db.insert(roles).values({
    id,
    projectId,
    name,
    description: name,
    systemPrompt: "x",
    agent: { type: "claude", model: "sonnet" },
    isValidator,
  });
  return id;
}

describe("projectTransfer.import — validator constraints", () => {
  it("sanitizes legacy imported memory descriptions containing newlines", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      const zipBase64 = await buildZipBase64(
        [],
        [],
        [],
        [
          {
            seq: 1,
            description: "forged\nheading",
            kindName: "entity",
            content: "body",
            readOnly: false,
            visibility: 7,
          },
        ],
        [{ name: "entity", description: "entity" }],
      );

      await expect(caller.import({ projectId: s.projectId, zipBase64 })).resolves.toMatchObject({
        memories: { created: 1 },
      });
      const imported = await db
        .select({ description: memories.description })
        .from(memories)
        .where(eq(memories.projectId, s.projectId));
      expect(imported.some((memory) => memory.description === "forged heading")).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("skips an imported workflow whose coordinator is a validator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      await addRole(db, s.projectId, "val-fe", true);

      const zipBase64 = await buildZipBase64(
        ["val-fe"],
        [{ name: "imported", coordinatorRoleName: "val-fe", participantRoleNames: [] }],
        ["val-fe"],
      );
      const res = await caller.import({ projectId: s.projectId, zipBase64 });

      expect(res.workflows.created).toBe(0);
      expect(res.workflows.skipped).toBe(1);
      expect(res.warnings.join(" ")).toMatch(/coordinator role cannot be a validator/);

      const rows = await db
        .select({ id: workflows.id })
        .from(workflows)
        .where(and(eq(workflows.projectId, s.projectId), eq(workflows.name, "imported")));
      expect(rows).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("skips an imported workflow carrying two validator participants and no default", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      await addRole(db, s.projectId, "val-fe", true);
      await addRole(db, s.projectId, "val-be", true);

      const zipBase64 = await buildZipBase64(
        ["coordinator", "val-fe", "val-be"],
        [
          {
            name: "imported",
            coordinatorRoleName: "coordinator",
            participantRoleNames: ["val-fe", "val-be"],
          },
        ],
        ["val-fe", "val-be"],
      );
      const res = await caller.import({ projectId: s.projectId, zipBase64 });

      expect(res.workflows.created).toBe(0);
      expect(res.workflows.skipped).toBe(1);
      expect(res.warnings.join(" ")).toMatch(/must nominate a default validator role/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("imports a bundle workflow with one validator and a null default with that validator as default", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      const valId = await addRole(db, s.projectId, "val-fe", true);

      const zipBase64 = await buildZipBase64(
        ["coordinator", "val-fe"],
        [
          {
            name: "legacy",
            coordinatorRoleName: "coordinator",
            participantRoleNames: ["val-fe"],
            defaultValidatorRoleName: null,
          },
        ],
        ["val-fe"],
      );
      const res = await caller.import({ projectId: s.projectId, zipBase64 });

      expect(res.workflows.created).toBe(1);
      const [row] = await db
        .select({ defaultValidatorRoleId: workflows.defaultValidatorRoleId })
        .from(workflows)
        .where(and(eq(workflows.projectId, s.projectId), eq(workflows.name, "legacy")));
      expect(row?.defaultValidatorRoleId).toBe(valId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("imports a legal workflow, and one bad entry does not abort the others", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      await addRole(db, s.projectId, "val-fe", true);
      await addRole(db, s.projectId, "val-be", true);

      const zipBase64 = await buildZipBase64(
        ["coordinator", "val-fe", "val-be"],
        [
          {
            name: "bad",
            coordinatorRoleName: "coordinator",
            participantRoleNames: ["val-fe", "val-be"],
          },
          { name: "good", coordinatorRoleName: "coordinator", participantRoleNames: ["val-fe"] },
        ],
        ["val-fe", "val-be"],
      );
      const res = await caller.import({ projectId: s.projectId, zipBase64 });

      expect(res.workflows.skipped).toBe(1);
      expect(res.workflows.created).toBe(1);

      const good = await db
        .select({ id: workflows.id })
        .from(workflows)
        .where(
          and(
            eq(workflows.projectId, s.projectId),
            eq(workflows.name, "good"),
            isNull(workflows.deletedAt),
          ),
        )
        .limit(1);
      expect(good).toHaveLength(1);
      // The legal workflow's participant membership landed (the validator).
      // The coordinator role is tracked via workflows.coordinatorRoleId and is
      // NOT inserted into workflow_roles.
      const members = await db
        .select({ roleId: workflowRoles.roleId })
        .from(workflowRoles)
        .where(eq(workflowRoles.workflowId, good[0]?.id ?? ""));
      expect(members).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("skips an UPDATE that would push an existing regular workflow to two validators", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      await addRole(db, s.projectId, "val-fe", true);
      await addRole(db, s.projectId, "val-be", true);
      // The scaffold's workflow is named "W" and is regular.
      const zipBase64 = await buildZipBase64(
        ["coordinator", "val-fe", "val-be"],
        [
          {
            name: "W",
            coordinatorRoleName: "coordinator",
            participantRoleNames: ["val-fe", "val-be"],
          },
        ],
        ["val-fe", "val-be"],
      );
      const res = await caller.import({ projectId: s.projectId, zipBase64 });

      expect(res.workflows.updated).toBe(0);
      expect(res.workflows.skipped).toBe(1);

      // The pre-existing membership is untouched by the rejected update. The
      // coordinator is tracked via workflows.coordinatorRoleId, so workflow_roles
      // holds only the worker participant.
      const members = await db
        .select({ roleId: workflowRoles.roleId })
        .from(workflowRoles)
        .where(eq(workflowRoles.workflowId, s.workflowId));
      expect(members.map((m) => m.roleId)).toEqual([s.workerRoleId]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("probes inside the import transaction, seeing roles the same bundle just created", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      // "fresh-val" does not exist in the target project yet — it is created by
      // Step 2 of this very import, uncommitted when Step 3 probes. If the probe
      // ran against the root db instead of `tx`, the role would be invisible and
      // the inArray would resolve it to "not a validator".
      await addRole(db, s.projectId, "val-fe", true);

      const zipBase64 = await buildZipBase64(
        ["coordinator", "val-fe", "fresh-val"],
        [
          {
            name: "imported",
            coordinatorRoleName: "coordinator",
            participantRoleNames: ["val-fe", "fresh-val"],
          },
        ],
        ["val-fe"],
      );
      const res = await caller.import({ projectId: s.projectId, zipBase64 });

      // A newly-created role defaults to isValidator=false, so this bundle is
      // legal — one validator (val-fe) plus a plain role. The point of the case
      // is that Step 3 resolved a Step 2 row at all: had `fresh-val` been
      // invisible it would have been dropped from participantIds by the
      // `id != null` filter and the workflow would carry one member fewer.
      expect(res.workflows.skipped).toBe(0);
      expect(res.workflows.created).toBe(1);
      expect(res.roles.created).toBe(1);

      const wf = await db
        .select({ id: workflows.id })
        .from(workflows)
        .where(and(eq(workflows.projectId, s.projectId), eq(workflows.name, "imported")))
        .limit(1);
      const members = await db
        .select({ roleId: workflowRoles.roleId })
        .from(workflowRoles)
        .where(eq(workflowRoles.workflowId, wf[0]?.id ?? ""));
      // Participants val-fe + fresh-val — the fresh role made it in. The
      // coordinator role is NOT inserted into workflow_roles.
      expect(members).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("inserts participants ONLY into workflow_roles — the coordinator role is never a member", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      // A standalone (non-validator) role to be the single participant.
      await addRole(db, s.projectId, "dev-x", false);

      // Fresh workflow (create branch): coordinator "coordinator" + one participant.
      const zipBase64 = await buildZipBase64(
        ["coordinator", "dev-x"],
        [
          {
            name: "imported-solo",
            coordinatorRoleName: "coordinator",
            participantRoleNames: ["dev-x"],
          },
        ],
      );
      const res = await caller.import({ projectId: s.projectId, zipBase64 });
      expect(res.workflows.created).toBe(1);

      const wf = await db
        .select({ id: workflows.id, coordinatorRoleId: workflows.coordinatorRoleId })
        .from(workflows)
        .where(and(eq(workflows.projectId, s.projectId), eq(workflows.name, "imported-solo")))
        .limit(1);
      expect(wf).toHaveLength(1);
      const coordinatorRoleId = wf[0]?.coordinatorRoleId;

      const members = await db
        .select({ roleId: workflowRoles.roleId })
        .from(workflowRoles)
        .where(eq(workflowRoles.workflowId, wf[0]?.id ?? ""));
      const memberRoleIds = members.map((m) => m.roleId);

      // The participant landed; the coordinator role is absent from workflow_roles.
      expect(memberRoleIds).toHaveLength(1);
      expect(coordinatorRoleId).toBeTruthy();
      expect(memberRoleIds).not.toContain(coordinatorRoleId);
      // And the one member is precisely the participant role.
      const devX = await db
        .select({ id: roles.id })
        .from(roles)
        .where(and(eq(roles.projectId, s.projectId), eq(roles.name, "dev-x")))
        .limit(1);
      expect(memberRoleIds).toEqual([devX[0]?.id]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("UPDATE re-inserts participants ONLY — the coordinator role stays out of workflow_roles", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      await addRole(db, s.projectId, "dev-x", false);

      // The scaffold's workflow "W" already exists → update branch.
      const zipBase64 = await buildZipBase64(
        ["coordinator", "dev-x"],
        [{ name: "W", coordinatorRoleName: "coordinator", participantRoleNames: ["dev-x"] }],
      );
      const res = await caller.import({ projectId: s.projectId, zipBase64 });
      expect(res.workflows.updated).toBe(1);

      const members = await db
        .select({ roleId: workflowRoles.roleId })
        .from(workflowRoles)
        .where(eq(workflowRoles.workflowId, s.workflowId));
      const memberRoleIds = members.map((m) => m.roleId);
      const devX = await db
        .select({ id: roles.id })
        .from(roles)
        .where(and(eq(roles.projectId, s.projectId), eq(roles.name, "dev-x")))
        .limit(1);
      // Only the participant is a member; coordinator role id absent.
      expect(memberRoleIds).toEqual([devX[0]?.id]);
      expect(memberRoleIds).not.toContain(s.coordinatorRoleId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("allows two validators when the target workflow is a GOAL workflow", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));
      await addRole(db, s.projectId, "val-fe", true);
      await addRole(db, s.projectId, "val-be", true);
      // An import UPDATE round-trips `isGoalWorkflow` from the bundle; a real
      // export of a goal workflow carries `isGoalWorkflow: true`, so the goal
      // exemption (several validators allowed) must apply.
      await db
        .update(workflows)
        .set({ isGoalWorkflow: true })
        .where(eq(workflows.id, s.workflowId));

      const zipBase64 = await buildZipBase64(
        ["coordinator", "val-fe", "val-be"],
        [
          {
            name: "W",
            coordinatorRoleName: "coordinator",
            participantRoleNames: ["val-fe", "val-be"],
            defaultValidatorRoleName: "val-fe",
            isGoalWorkflow: true,
          },
        ],
        ["val-fe", "val-be"],
      );
      const res = await caller.import({ projectId: s.projectId, zipBase64 });

      expect(res.workflows.skipped).toBe(0);
      expect(res.workflows.updated).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("skips conflicting flags and warns instead of reinterpreting tasks on a blocked collab import", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = projectTransferRouter.createCaller(buildCtx(db, s));

      const conflicting = await buildZipBase64(
        ["coordinator"],
        [
          {
            name: "bad-flags",
            coordinatorRoleName: "coordinator",
            participantRoleNames: [],
            isGoalWorkflow: true,
            isCollabWorkflow: true,
          },
        ],
      );
      const conflictResult = await caller.import({
        projectId: s.projectId,
        zipBase64: conflicting,
      });
      expect(conflictResult.workflows.skipped).toBe(1);
      expect(conflictResult.warnings.join("\n")).toMatch(/cannot be both/i);

      const blocked = await buildZipBase64(
        ["coordinator"],
        [
          {
            name: "W",
            coordinatorRoleName: "coordinator",
            participantRoleNames: [],
            isCollabWorkflow: true,
          },
        ],
      );
      const blockedResult = await caller.import({ projectId: s.projectId, zipBase64: blocked });
      expect(blockedResult.workflows.updated).toBe(1);
      expect(blockedResult.warnings.join("\n")).toMatch(/incompatible task/i);
      const [workflow] = await db
        .select({ isCollabWorkflow: workflows.isCollabWorkflow })
        .from(workflows)
        .where(eq(workflows.id, s.workflowId));
      expect(workflow?.isCollabWorkflow).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
