import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import {
  documentBindings,
  documentObservations,
  documents,
  integrationEntities,
  resultInputInvalidationIntents,
} from "@/server/db/schema";
import { clearProjectObservationPointers } from "@/server/db/wave1-deletion";
import { createDocumentAsHuman } from "@/server/engine/documents";
import { createTestDatabase, destroyTestDatabase } from "../../helpers/db";
import { scaffoldTask } from "../../helpers/fixtures";
import { seedSlackIntegration } from "../../helpers/slack";

const serverRoot = path.resolve(process.cwd(), "src/server");
const IMPLEMENTED = [
  "db/wave1-deletion.ts",
  "engine/documents.ts",
  "integrations/provider-e2e-fixtures.ts",
  "integrations/provider-entities.ts",
  "integrations/slack/canvas-mirror.ts",
  "integrations/slack/canvas-round-trip-service.ts",
] as const;
const POINTER_WRITE =
  /\.update\(documentBindings\)[\s\S]{0,120}?\.set\(\{[\s\S]{0,160}?currentObservationId/;

function typeScriptFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) return typeScriptFiles(absolute);
    return entry.isFile() && entry.name.endsWith(".ts") ? [absolute] : [];
  });
}

function pointerWriters(): string[] {
  return typeScriptFiles(serverRoot)
    .filter((file) => POINTER_WRITE.test(fs.readFileSync(file, "utf8")))
    .map((file) => path.relative(serverRoot, file))
    .sort();
}

describe("document binding observation pointer writers", () => {
  it("fails when an unlisted source starts writing currentObservationId", () => {
    expect(pointerWriters()).toEqual([...IMPLEMENTED].sort());
  });

  it.each(IMPLEMENTED)("arms invalidation beside %s pointer writes", (file) => {
    const source = fs.readFileSync(path.join(serverRoot, file), "utf8");
    const writes = source.match(new RegExp(POINTER_WRITE.source, "g")) ?? [];
    expect(writes.length).toBeGreaterThan(0);
    expect(source.match(/armObservationInvalidationIntent\(/g)).toHaveLength(writes.length);
  });

  it("arms exactly one clear intent when project deletion's pointer clear is replayed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 28_730,
        taskSlug: "project-deletion-pointer-clear",
      });
      const integration = await seedSlackIntegration(db, scaffold);
      const bindingIds: string[] = [];
      const documentIds: string[] = [];
      const revisionIds: string[] = [];
      for (const index of [0, 1]) {
        const document = await createDocumentAsHuman(
          db,
          { projectId: scaffold.projectId, userId: scaffold.userId },
          {
            placement: "library",
            title: `Bound document ${String(index)}`,
            kind: "general",
            body: "Observed body.",
            rationale: "Give the binding a document.",
          },
        );
        const [row] = await db
          .select({ revisionId: documents.currentRevisionId })
          .from(documents)
          .where(eq(documents.id, document.id));
        if (!row?.revisionId) throw new Error("document revision missing");
        const entityId = ulid();
        await db.insert(integrationEntities).values({
          id: entityId,
          accountId: scaffold.accountId,
          providerScopeId: integration.providerScopeId,
          accountIntegrationId: integration.integration.id,
          entityKind: "document",
          externalId: `pointer-clear-${String(index)}`,
        });
        const bindingId = `binding_clear_${String(index)}_${ulid()}`;
        await db.insert(documentBindings).values({
          id: bindingId,
          accountId: scaffold.accountId,
          projectId: scaffold.projectId,
          documentId: document.id,
          accountIntegrationId: integration.integration.id,
          providerScopeId: integration.providerScopeId,
          integrationEntityId: entityId,
          projectIntegrationId: integration.binding.id,
          creationProvenance: "pointer clear test",
          createdByUserId: scaffold.userId,
        });
        bindingIds.push(bindingId);
        documentIds.push(document.id);
        revisionIds.push(row.revisionId);
      }
      const [pointedBindingId, unpointedBindingId] = bindingIds;
      if (!pointedBindingId || !unpointedBindingId) throw new Error("bindings missing");
      const observationId = ulid();
      await db.insert(documentObservations).values({
        id: observationId,
        projectId: scaffold.projectId,
        number: 1,
        bindingId: pointedBindingId,
        documentId: documentIds[0] ?? "",
        documentRevisionId: revisionIds[0] ?? "",
        providerRevisionToken: "provider-clear-1",
        cause: "fixture",
        observedAt: new Date("2026-09-30T00:00:00Z"),
        verifiedCurrentAt: new Date("2026-09-30T00:00:01Z"),
        availability: "available",
      });
      await db
        .update(documentBindings)
        .set({ currentObservationId: observationId })
        .where(eq(documentBindings.id, pointedBindingId));

      await db.transaction((tx) => clearProjectObservationPointers(tx, [scaffold.projectId]));
      await db.transaction((tx) => clearProjectObservationPointers(tx, [scaffold.projectId]));

      expect(
        await db
          .select({ id: documentBindings.id, pointer: documentBindings.currentObservationId })
          .from(documentBindings)
          .where(eq(documentBindings.projectId, scaffold.projectId)),
      ).toEqual(
        expect.arrayContaining([
          { id: pointedBindingId, pointer: null },
          { id: unpointedBindingId, pointer: null },
        ]),
      );
      expect(
        await db
          .select({
            source: resultInputInvalidationIntents.source,
            bindingId: resultInputInvalidationIntents.bindingId,
            documentId: resultInputInvalidationIntents.documentId,
            observationId: resultInputInvalidationIntents.observationId,
            dedupeKey: resultInputInvalidationIntents.dedupeKey,
          })
          .from(resultInputInvalidationIntents)
          .where(eq(resultInputInvalidationIntents.projectId, scaffold.projectId)),
      ).toEqual([
        {
          source: "provider_observation",
          bindingId: pointedBindingId,
          documentId: documentIds[0],
          observationId: null,
          dedupeKey: `binding-cleared:${pointedBindingId}:${observationId}`,
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
