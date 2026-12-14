import { describe, expect, it } from "vitest";
import {
  deriveResultPublishStatus,
  type PublishBinding,
} from "@/server/engine/results/publish-status";

function binding(overrides: Partial<PublishBinding>): PublishBinding {
  return {
    id: "binding-1",
    documentId: "document-1",
    origin: "owned",
    state: "live",
    appliedVersion: 3,
    generation: 1,
    mirrorStatus: "active",
    linkPending: false,
    createdAt: new Date("2026-09-30T00:00:00Z"),
    ...overrides,
  };
}

describe("deriveResultPublishStatus", () => {
  it("stays published after rotation cleanup removes the predecessor", () => {
    const status = deriveResultPublishStatus({
      acceptedVersion: 3,
      bindings: [
        binding({ id: "old", state: "removed", generation: 1, appliedVersion: 3 }),
        binding({
          id: "new",
          state: "provisioning",
          generation: 2,
          appliedVersion: null,
          mirrorStatus: "provisioning",
        }),
      ],
      provisioning: new Set(),
      publishRequestPending: false,
    });
    expect(status).toBe("published");
  });

  it("does not count a removed binding without a successor", () => {
    const status = deriveResultPublishStatus({
      acceptedVersion: 3,
      bindings: [binding({ state: "removed", generation: 1, appliedVersion: 3 })],
      provisioning: new Set(),
      publishRequestPending: false,
    });
    expect(status).toBe("failed");
  });

  it("lets a failed successor win over a removed predecessor's proof", () => {
    const status = deriveResultPublishStatus({
      acceptedVersion: 3,
      bindings: [
        binding({ id: "old", state: "removed", generation: 1, appliedVersion: 3 }),
        binding({
          id: "new",
          state: "provisioning",
          generation: 2,
          appliedVersion: null,
          mirrorStatus: "ambiguous_create",
        }),
      ],
      provisioning: new Set(),
      publishRequestPending: false,
    });
    expect(status).toBe("failed");
  });
});

describe("deriveResultPublishStatus matrix", () => {
  const none = new Set<string>();

  function derive(
    bindings: PublishBinding[],
    options: {
      acceptedVersion?: number | null;
      provisioning?: ReadonlySet<string>;
      publishRequestPending?: boolean;
    } = {},
  ) {
    return deriveResultPublishStatus({
      acceptedVersion: options.acceptedVersion === undefined ? 3 : options.acceptedVersion,
      bindings,
      provisioning: options.provisioning ?? none,
      publishRequestPending: options.publishRequestPending ?? false,
    });
  }

  it("is publishing while the publish request waits for the drain", () => {
    expect(derive([], { publishRequestPending: true })).toBe("publishing");
  });

  it("is failed once the drain consumed the request without a binding", () => {
    expect(derive([])).toBe("failed");
  });

  it.each([
    ["the accepted version", 3, "published"],
    ["a later human edit", 5, "published"],
    ["an older version", 2, "publishing"],
    ["no applied revision", null, "publishing"],
  ] as const)("a live owned binding showing %s is %s", (_label, appliedVersion, expected) => {
    expect(derive([binding({ appliedVersion })])).toBe(expected);
  });

  it("stays publishing while the Canvas link post is pending or unknown", () => {
    expect(derive([binding({ linkPending: true })])).toBe("publishing");
    expect(derive([binding({ linkPending: null })])).toBe("publishing");
  });

  it("stays publishing while provision work is open for the binding", () => {
    expect(derive([binding({ id: "b" })], { provisioning: new Set(["b"]) })).toBe("publishing");
    expect(derive([binding({ id: "b" })], { provisioning: new Set(["other"]) })).toBe("published");
  });

  it("stays publishing without an accepted version, however far the mirror got", () => {
    expect(derive([binding({ appliedVersion: 9 })], { acceptedVersion: null })).toBe("publishing");
  });

  it.each(["provisioning", "unavailable"] as const)(
    "does not count a %s owned binding even at the accepted version",
    (state) => {
      expect(derive([binding({ state })])).toBe("publishing");
    },
  );

  it.each(["retiring", "cleanup_unavailable"] as const)(
    "keeps a %s binding's proof once a newer owned generation exists",
    (state) => {
      const predecessor = binding({ id: "old", state, generation: 1 });
      const successor = binding({
        id: "new",
        state: "provisioning",
        generation: 2,
        appliedVersion: null,
        mirrorStatus: "provisioning",
        linkPending: true,
      });
      expect(derive([predecessor, successor])).toBe("published");
      expect(derive([predecessor])).toBe("publishing");
    },
  );

  it("does not take a handed-off proof from an imported successor", () => {
    expect(
      derive([
        binding({ id: "old", state: "retiring", generation: 1 }),
        binding({ id: "imp", origin: "imported", state: "provisioning", generation: 2 }),
      ]),
    ).toBe("publishing");
  });

  it.each(["quarantined", "ambiguous_create", "abandoned", "overflow"] as const)(
    "is failed when the current binding is %s, even after publication",
    (mirrorStatus) => {
      expect(derive([binding({ mirrorStatus })])).toBe("failed");
      expect(derive([binding({ mirrorStatus })], { publishRequestPending: true })).toBe("failed");
    },
  );

  it.each(["capability_unavailable", "cleanup_unavailable", "provisioning", "active"] as const)(
    "counts a %s mirror status as publishing until the accepted version lands",
    (mirrorStatus) => {
      expect(derive([binding({ mirrorStatus, appliedVersion: 2 })])).toBe("publishing");
    },
  );

  it("reads the newest owned generation as current", () => {
    expect(
      derive([
        binding({ id: "old", generation: 1, mirrorStatus: "quarantined" }),
        binding({ id: "new", generation: 2 }),
      ]),
    ).toBe("published");
    expect(
      derive([
        binding({ id: "old", generation: 1 }),
        binding({ id: "new", generation: 2, mirrorStatus: "abandoned" }),
      ]),
    ).toBe("failed");
  });

  it("breaks a generation tie by the newer binding", () => {
    const early = new Date("2026-09-30T00:00:00Z");
    const late = new Date("2026-09-30T00:01:00Z");
    expect(
      derive([
        binding({ id: "a", createdAt: late, mirrorStatus: "overflow" }),
        binding({ id: "b", createdAt: early }),
      ]),
    ).toBe("failed");
    expect(
      derive([
        binding({ id: "a", createdAt: early, mirrorStatus: "overflow" }),
        binding({ id: "b", createdAt: late }),
      ]),
    ).toBe("published");
  });

  it("follows a live imported binding over any owned one", () => {
    const imported = binding({
      id: "imp",
      origin: "imported",
      generation: null,
      mirrorStatus: null,
      linkPending: null,
      appliedVersion: null,
    });
    expect(derive([imported])).toBe("published");
    expect(derive([imported, binding({ id: "own", mirrorStatus: "quarantined" })])).toBe(
      "published",
    );
    expect(derive([{ ...imported, state: "provisioning" }])).toBe("publishing");
  });

  it("ignores a removed imported binding", () => {
    const removedImport = binding({ id: "imp", origin: "imported", state: "removed" });
    expect(derive([removedImport])).toBe("failed");
    expect(derive([removedImport, binding({ id: "own" })])).toBe("published");
  });
});
