import { describe, expect, it } from "vitest";
import { sameDocumentManifest } from "@/server/engine/document-manifest";
import type { FrozenDocumentManifestEntry } from "@/server/db/schema";

const entry: FrozenDocumentManifestEntry = {
  projectId: "project",
  documentId: "document",
  revisionId: "revision-1",
  ref: "unc://unc/document/1-1",
  relativePath: "unc/doc/1-1.md",
};

describe("sameDocumentManifest", () => {
  it("matches an entry read back from jsonb with its keys reordered", () => {
    const readBack = JSON.parse(
      '[{"ref":"unc://unc/document/1-1","projectId":"project","documentId":"document","revisionId":"revision-1","relativePath":"unc/doc/1-1.md"}]',
    ) as FrozenDocumentManifestEntry[];
    expect(JSON.stringify(readBack)).not.toBe(JSON.stringify([entry]));
    expect(sameDocumentManifest(readBack, [entry])).toBe(true);
  });

  it("refuses a different revision, a different length, or a different order", () => {
    const other = { ...entry, documentId: "other", ref: "unc://unc/document/2-1" };
    expect(sameDocumentManifest([entry], [{ ...entry, revisionId: "revision-2" }])).toBe(false);
    expect(sameDocumentManifest([entry], [entry, other])).toBe(false);
    expect(sameDocumentManifest([entry, other], [other, entry])).toBe(false);
  });

  it("keeps no snapshot apart from an empty one", () => {
    expect(sameDocumentManifest(null, null)).toBe(true);
    expect(sameDocumentManifest([], [])).toBe(true);
    expect(sameDocumentManifest(null, [])).toBe(false);
    expect(sameDocumentManifest([], null)).toBe(false);
  });
});
