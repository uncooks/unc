import { describe, expect, it, vi } from "vitest";
import { saveRoleWithImage, type SaveRoleWithImageInput } from "@/lib/role-save";

function harness(overrides: Partial<SaveRoleWithImageInput> = {}) {
  const calls: string[] = [];
  const input: SaveRoleWithImageInput = {
    committedRoleId: null,
    staged: { kind: "upload", file: new Blob(["png"]) },
    create: vi.fn(() => {
      calls.push("create");
      return Promise.resolve("role-1");
    }),
    update: vi.fn((id: string) => {
      calls.push(`update:${id}`);
      return Promise.resolve();
    }),
    uploadImage: vi.fn((id: string) => {
      calls.push(`upload:${id}`);
      return Promise.resolve();
    }),
    removeImage: vi.fn((id: string) => {
      calls.push(`remove:${id}`);
      return Promise.resolve();
    }),
    ...overrides,
  };
  return { input, calls };
}

describe("saveRoleWithImage", () => {
  it("creates the role, then uploads the staged image against the new id", async () => {
    const { input, calls } = harness();
    expect(await saveRoleWithImage(input)).toEqual({
      committedRoleId: "role-1",
      created: true,
      error: null,
      imageFailed: false,
    });
    expect(calls).toEqual(["create", "upload:role-1"]);
  });

  it("keeps the created role when the image fails, and a retry updates instead of creating again", async () => {
    const first = harness({ uploadImage: () => Promise.reject(new Error("413")) });
    const failed = await saveRoleWithImage(first.input);
    expect(failed).toMatchObject({
      committedRoleId: "role-1",
      created: true,
      imageFailed: true,
    });
    expect(failed.error?.message).toBe("413");

    const retry = harness({ committedRoleId: failed.committedRoleId });
    expect(await saveRoleWithImage(retry.input)).toEqual({
      committedRoleId: "role-1",
      created: false,
      error: null,
      imageFailed: false,
    });
    expect(retry.calls).toEqual(["update:role-1", "upload:role-1"]);
  });

  it("does not touch the image when the role write fails", async () => {
    const { input, calls } = harness({
      committedRoleId: "role-9",
      staged: { kind: "remove" },
      update: () => Promise.reject(new Error("CONFLICT")),
    });
    const result = await saveRoleWithImage(input);
    expect(result).toMatchObject({ committedRoleId: "role-9", created: false, imageFailed: false });
    expect(result.error?.message).toBe("CONFLICT");
    expect(calls).toEqual([]);
  });

  it("removes a staged removal and skips the image step when nothing is staged", async () => {
    const removal = harness({ committedRoleId: "role-2", staged: { kind: "remove" } });
    await saveRoleWithImage(removal.input);
    expect(removal.calls).toEqual(["update:role-2", "remove:role-2"]);

    const plain = harness({ committedRoleId: "role-2", staged: null });
    await saveRoleWithImage(plain.input);
    expect(plain.calls).toEqual(["update:role-2"]);
  });
});
