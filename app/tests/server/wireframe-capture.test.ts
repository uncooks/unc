import { WIREFRAME_RENDERER_BUILD } from "@/server/engine/wireframe-source";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getAuth } from "@/server/auth/auth";
import { createWireframe, type WireframeRevisionView } from "@/server/engine/wireframes";
import { createWireframe as createNeutralElements, wireframeCopy } from "@/lib/wireframe/model";
import {
  captureWireframePng,
  resetWireframeCaptureForTests,
  setWireframeCaptureRendererForTests,
  WireframeCaptureError,
  type CaptureWireframePngInput,
} from "@/server/wireframes/capture";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  scaffoldTask,
  signUpAndCreateOrganization,
  type ScaffoldResult,
} from "../helpers/fixtures";

describe("wireframe Chromium capture admission", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let project: ScaffoldResult;
  let userId: string;
  let command = 0;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    const mine = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "wireframe-capture@example.com",
      password: "password12345",
      handle: "wireframe-capture",
      organizationHandle: "wireframe-capture-org",
    });
    userId = mine.userId;
    project = await scaffoldTask(db, {
      accountId: mine.organizationId,
      userId,
      taskNumber: 92,
    });
  });

  beforeEach(async () => {
    await resetWireframeCaptureForTests();
  });

  afterEach(async () => {
    await resetWireframeCaptureForTests();
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  async function revision(): Promise<WireframeRevisionView> {
    const elements = createNeutralElements();
    const root = elements[0];
    if (!root) throw new Error("neutral fixture has no root");
    const title = `Capture ${String(++command)}`;
    root.name = title;
    return createWireframe({
      db,
      actor: { kind: "human", projectId: project.projectId, userId },
      document: wireframeCopy(elements),
      command: { id: `capture-${String(command)}`, requestHash: "a".repeat(64) },
      rationale: "Capture fixture",
      sourceTaskId: project.taskId,
    });
  }

  function input(rev: WireframeRevisionView): CaptureWireframePngInput {
    return {
      revisionId: rev.id,
      jsonSha256: rev.contentHash,
      rendererBuild: WIREFRAME_RENDERER_BUILD,
      family: "runtime",
      accountId: project.accountId,
      hostProjectId: project.projectId,
      targetProjectId: project.projectId,
      capabilityId: `cap-${rev.id}`,
      document: rev.document,
    };
  }

  it("shares one exact-revision flight with 32 joiners and refuses the 33rd", async () => {
    const rev = await revision();
    const releaseHolder: { current: ((value: Buffer) => void) | null } = { current: null };
    const pending = new Promise<Buffer>((resolve) => {
      releaseHolder.current = resolve;
    });
    const renderer = vi.fn(() => pending);
    setWireframeCaptureRendererForTests(renderer);

    const calls = Array.from({ length: 34 }, () => captureWireframePng(input(rev)));
    const settlements = Promise.allSettled(calls);
    await vi.waitFor(() => {
      expect(renderer).toHaveBeenCalledTimes(1);
    });
    if (!releaseHolder.current) throw new Error("renderer release was not installed");
    releaseHolder.current(Buffer.from("png"));

    const results = await settlements;
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(33);
    const refused = results.filter((result) => result.status === "rejected");
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason).toMatchObject({
      statusCode: 429,
      retryAfter: 1,
      reason: "flight_full",
    });
  });

  it("removes a settled flight so a later request performs fresh bounded work", async () => {
    const rev = await revision();
    const renderer = vi.fn(() => Promise.resolve(Buffer.from("png")));
    setWireframeCaptureRendererForTests(renderer);

    await expect(captureWireframePng(input(rev))).resolves.toEqual(Buffer.from("png"));
    await expect(captureWireframePng(input(rev))).resolves.toEqual(Buffer.from("png"));
    expect(renderer).toHaveBeenCalledTimes(2);
  });

  it("refuses mismatched exact-revision hashes and renderer builds before admission", async () => {
    const rev = await revision();
    const renderer = vi.fn(() => Promise.resolve(Buffer.from("png")));
    setWireframeCaptureRendererForTests(renderer);

    await expect(
      captureWireframePng({ ...input(rev), jsonSha256: "b".repeat(64) }),
    ).rejects.toMatchObject({ statusCode: 503, reason: "revision_mismatch" });
    await expect(
      captureWireframePng({ ...input(rev), rendererBuild: "another-build" }),
    ).rejects.toMatchObject({ statusCode: 503, reason: "renderer_build_mismatch" });
    expect(renderer).not.toHaveBeenCalled();
  });

  it("caps each host-project queue at two while both Chromium slots are occupied", async () => {
    const revisions = await Promise.all(Array.from({ length: 5 }, () => revision()));
    const at = (index: number): WireframeRevisionView => {
      const value = revisions[index];
      if (!value) throw new Error(`missing revision ${String(index)}`);
      return value;
    };
    const releases: ((value: Buffer) => void)[] = [];
    const renderer = vi.fn(
      () =>
        new Promise<Buffer>((resolve) => {
          releases.push(resolve);
        }),
    );
    setWireframeCaptureRendererForTests(renderer);

    const first = captureWireframePng(input(at(0)));
    await vi.waitFor(() => {
      expect(renderer).toHaveBeenCalledTimes(1);
    });
    const second = captureWireframePng(input(at(1)));
    await vi.waitFor(() => {
      expect(renderer).toHaveBeenCalledTimes(2);
    });
    const queued = [captureWireframePng(input(at(2))), captureWireframePng(input(at(3)))];

    await expect(captureWireframePng(input(at(4)))).rejects.toMatchObject({
      statusCode: 429,
      retryAfter: 1,
      reason: "queue_full",
    } satisfies Partial<WireframeCaptureError>);

    for (const release of releases) release(Buffer.from("png"));
    await Promise.all([first, second]);
    await resetWireframeCaptureForTests();
    await Promise.allSettled(queued);
  });
});
