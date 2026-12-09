import { describe, expect, it, vi } from "vitest";
import { pageOwnershipStorage } from "@/hooks/use-composer-upload-ownership";
import {
  ComposerUploadOwnership,
  type OwnershipStorage,
  uploadIdsInMarkdown,
} from "@/lib/composer-upload-ownership";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const pill = (id: string) => `[file](upload://${id})`;

// The hook module reaches tRPC; only its page storage is under test here.
vi.mock("@/components/providers", () => ({ trpc: {} }));

function memoryStorage(): OwnershipStorage {
  const values = new Map<string, string>();
  return {
    get: (key) => values.get(key) ?? null,
    set: (key, value) => values.set(key, value),
    remove: (key) => values.delete(key),
  };
}

function harness(storage = memoryStorage(), failing: ReadonlySet<string> = new Set()) {
  const deleted: string[] = [];
  const ownership = new ComposerUploadOwnership("chat:task", storage, (ids) => {
    const ok = ids.filter((id) => !failing.has(id));
    deleted.push(...ok);
    return Promise.resolve(ok);
  });
  return { ownership, deleted, storage };
}

describe("uploadIdsInMarkdown", () => {
  it("collects ids across texts, lowercased", () => {
    expect(uploadIdsInMarkdown(pill(A.toUpperCase()), `x ${pill(B)}`)).toEqual(new Set([A, B]));
  });
});

describe("ComposerUploadOwnership", () => {
  it("survives a remount and deletes a pill removed before send", async () => {
    const first = harness();
    first.ownership.add([A, B]);

    const second = harness(first.storage);
    expect(second.ownership.owned()).toEqual([A, B]);
    const text = `keep ${pill(A)}`;
    const token = second.ownership.reserve(text);
    await second.ownership.settleSent(token, text, "");

    expect(second.deleted).toEqual([B]);
    expect(second.ownership.owned()).toEqual([]);
  });

  it("keeps an upload whose pill undo restored before send", async () => {
    const { ownership, deleted } = harness();
    ownership.add([A]);
    const text = `restored ${pill(A)}`;
    await ownership.settleSent(ownership.reserve(text), text, "");
    expect(deleted).toEqual([]);
  });

  it("keeps an upload still in the editor and unsent", async () => {
    const { ownership, deleted } = harness();
    ownership.add([A, B]);
    const text = `sent ${pill(A)}`;
    await ownership.settleSent(ownership.reserve(text), text, `next ${pill(B)}`);
    expect(deleted).toEqual([]);
    expect(ownership.owned()).toEqual([B]);
  });

  it("never deletes a submitted upload whose pill went while the send persisted", async () => {
    const { ownership, deleted } = harness();
    ownership.add([A]);
    const text = `sent ${pill(A)}`;
    const token = ownership.reserve(text);
    // The editor dropped the pill and the user cleared before the send settled.
    await ownership.discardAll();
    expect(deleted).toEqual([]);
    await ownership.settleSent(token, text, "");
    expect(deleted).toEqual([]);
    expect(ownership.owned()).toEqual([]);
  });

  it("keeps unsent uploads when the editor unmounted before the send settled", async () => {
    const { ownership, deleted } = harness();
    ownership.add([A, B]);
    const text = `sent ${pill(A)}`;
    await ownership.settleSent(ownership.reserve(text), text, null);
    expect(deleted).toEqual([]);
    expect(ownership.owned()).toEqual([B]);
  });

  it("keeps ownership after a refused send", async () => {
    const { ownership, deleted } = harness();
    ownership.add([A, C]);
    const token = ownership.reserve(pill(A));
    ownership.release(token);
    expect(ownership.owned()).toEqual([A, C]);
    await ownership.discardAll();
    expect(deleted).toEqual([A, C]);
  });

  it("retries a failed delete on the next settle", async () => {
    const storage = memoryStorage();
    const failing = harness(storage, new Set([A]));
    failing.ownership.add([A]);
    await failing.ownership.discardAll();
    expect(failing.ownership.owned()).toEqual([A]);

    const retry = harness(storage);
    await retry.ownership.discardAll();
    expect(retry.deleted).toEqual([A]);
    expect(retry.ownership.owned()).toEqual([]);
  });

  it("track settles a sent text against what the form still holds", async () => {
    const { ownership, deleted } = harness();
    ownership.add([A, B, C]);
    const sent = await ownership.track(
      `sent ${pill(A)}`,
      () => Promise.resolve(true),
      () => pill(C),
    );
    expect(sent).toBe(true);
    expect(deleted).toEqual([B]);
    expect(ownership.owned()).toEqual([C]);
  });

  it("track releases a refused send, deleting nothing", async () => {
    const { ownership, deleted } = harness();
    ownership.add([A, B]);
    const sent = await ownership.track(
      pill(A),
      () => Promise.resolve(false),
      () => "",
    );
    expect(sent).toBe(false);
    expect(deleted).toEqual([]);
    expect(ownership.owned()).toEqual([A, B]);
  });

  it("track forgets a thrown send's uploads, so a later submit never deletes them", async () => {
    const { ownership, deleted } = harness();
    ownership.add([A, B]);
    // A server error after the write committed: the upload may be delivered.
    const failure = new Error("post-commit publication failed");
    await expect(
      ownership.track(
        `first ${pill(A)}`,
        () => Promise.reject(failure),
        () => "",
      ),
    ).rejects.toBe(failure);
    expect(deleted).toEqual([]);
    expect(ownership.owned()).toEqual([B]);

    // The user removed the pill from the restored draft and sent again.
    ownership.add([C]);
    await ownership.track(
      `second ${pill(C)}`,
      () => Promise.resolve(true),
      () => "",
    );
    expect(deleted).toEqual([B]);
    expect(deleted).not.toContain(A);
    expect(ownership.owned()).toEqual([]);
  });

  it("forgetReserved drops only the reserved ids", () => {
    const { ownership, deleted } = harness();
    ownership.add([A, B]);
    ownership.forgetReserved(ownership.reserve(pill(A)));
    expect(ownership.owned()).toEqual([B]);
    expect(deleted).toEqual([]);
  });
});

describe("pageOwnershipStorage", () => {
  it("keeps ownership across instances for the life of the page", async () => {
    const deleted: string[] = [];
    const remove = (ids: readonly string[]) => {
      deleted.push(...ids);
      return Promise.resolve(ids);
    };
    const first = new ComposerUploadOwnership("plan:p1", pageOwnershipStorage, remove);
    first.add([A, B]);
    const remounted = new ComposerUploadOwnership("plan:p1", pageOwnershipStorage, remove);
    expect(remounted.owned()).toEqual([A, B]);
    const other = new ComposerUploadOwnership("plan:p2", pageOwnershipStorage, remove);
    expect(other.owned()).toEqual([]);
    await remounted.track(
      pill(A),
      () => Promise.resolve(true),
      () => "",
    );
    expect(deleted).toEqual([B]);
    expect(first.owned()).toEqual([]);
  });
});

describe("held text across mounts", () => {
  it("keeps an upload another mount of the same key still holds", async () => {
    const storage = memoryStorage();
    const chat = harness(storage);
    const drawer = harness(storage);
    chat.ownership.add([A]);
    let popover = `unsent ${pill(A)}`;
    const unregister = chat.ownership.holdText(() => popover);

    await drawer.ownership.track(
      "plain comment",
      () => Promise.resolve(true),
      () => "",
    );
    await drawer.ownership.discardAll();
    expect(drawer.deleted).toEqual([]);

    popover = "";
    await drawer.ownership.track(
      "next comment",
      () => Promise.resolve(true),
      () => "",
    );
    expect(drawer.deleted).toEqual([A]);
    unregister();
  });

  it("stops holding once the mount unregisters", async () => {
    const storage = memoryStorage();
    const first = harness(storage);
    first.ownership.add([B]);
    first.ownership.holdText(() => pill(B))();

    await first.ownership.discardAll();
    expect(first.deleted).toEqual([B]);
  });
});
