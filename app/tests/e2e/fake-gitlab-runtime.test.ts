import type { JsonObject } from "@/lib/json-value";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeGitLabRuntimeResults } from "../../e2e/helpers/fake-gitlab-runtime";
import { buildFakeRuntimeResult } from "../../e2e/helpers/fake-runtime";
import type { FakeGitLabProvider } from "../../e2e/helpers/fake-gitlab";
import { TEST_SEALED_ENVELOPE } from "../fixtures/sealed-envelope";
import type { ProviderOperation } from "@/server/runtime/protocol";

const repoUrl = "https://127.0.0.1:9876/fixture/repository";
const provider = { repoUrl } as FakeGitLabProvider;
const command = (op: ProviderOperation) => ({
  type: "ProviderOp" as const,
  authScheme: "gitlab_private_token" as const,
  provider: "gitlab" as const,
  repoUrl,
  token: TEST_SEALED_ENVELOPE,
  deadlineMs: 20000,
  op,
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("checked browser GitLab operation fixtures", () => {
  it("registers the app-owned webhook secret over authenticated loopback HTTP", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ id: 5 }), { status: 201 }));
    vi.stubGlobal("fetch", fetcher);
    const op = {
      type: "registerWebhook" as const,
      webhookUrl: "https://control.example/api/webhooks/p",
      secret: "a".repeat(64),
    };
    await expect(
      buildFakeRuntimeResult(command(op), { ProviderOp: fakeGitLabRuntimeResults(provider) }),
    ).resolves.toEqual({ ok: true, value: { id: "5" } });
    expect(fetcher).toHaveBeenCalledWith(
      "https://127.0.0.1:9876/api/v4/projects/fixture%2Frepository/hooks",
      expect.objectContaining({
        method: "POST",
        headers: { "PRIVATE-TOKEN": "loopback-fixture-token", "content-type": "application/json" },
        body: JSON.stringify({
          url: op.webhookUrl,
          token: op.secret,
          merge_requests_events: true,
          note_events: true,
          pipeline_events: true,
          job_events: true,
          push_events: true,
          issues_events: true,
          confidential_issues_events: true,
          confidential_note_events: true,
          releases_events: true,
          tag_push_events: true,
          deployment_events: true,
        }),
      }),
    );
  });
  it("updates the full webhook event set with the stored URL and secret", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 5, url: "https://stored.example/hook" })),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 5 })));
    vi.stubGlobal("fetch", fetcher);
    const op = {
      type: "updateWebhookEvents" as const,
      webhookId: "5",
      secret: "stored-secret",
      webhookUrl: "https://control.example/api/webhooks/p",
    };
    await expect(
      buildFakeRuntimeResult(command(op), { ProviderOp: fakeGitLabRuntimeResults(provider) }),
    ).resolves.toEqual({ ok: true, value: null });
    expect(fetcher).toHaveBeenCalledWith(
      "https://127.0.0.1:9876/api/v4/projects/fixture%2Frepository/hooks/5",
      expect.objectContaining({
        method: "PUT",
        headers: { "PRIVATE-TOKEN": "loopback-fixture-token", "content-type": "application/json" },
        body: JSON.stringify({
          url: "https://stored.example/hook",
          token: op.secret,
          merge_requests_events: true,
          note_events: true,
          pipeline_events: true,
          job_events: true,
          push_events: true,
          issues_events: true,
          confidential_issues_events: true,
          confidential_note_events: true,
          releases_events: true,
          tag_push_events: true,
          deployment_events: true,
        }),
      }),
    );
  });
  it.each([true, false])(
    "keeps an owned signed candidate disabled until the control plane activates it (signing supported: %s)",
    async (signed) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(JSON.stringify({ id: 5, signing_token_present: signed }), { status: 201 }),
        );
      vi.stubGlobal("fetch", fetcher);
      const op = {
        type: "registerWebhook" as const,
        webhookUrl: "https://control.example/hook",
        secret: "a".repeat(64),
        signingSecret: `whsec_${Buffer.alloc(32, 1).toString("base64")}`,
        deferActivation: true,
        registrationId: "00112233-4455-4677-8899-aabbccddeeff",
      };
      await expect(
        buildFakeRuntimeResult(command(op), { ProviderOp: fakeGitLabRuntimeResults(provider) }),
      ).resolves.toEqual({ ok: true, value: { id: "5", signed, pendingActivation: true } });
      expect(fetcher).toHaveBeenCalledTimes(1);
      const rawBody = fetcher.mock.calls[0]?.[1]?.body;
      if (typeof rawBody !== "string") throw new Error("JSON request body missing");
      const body = JSON.parse(rawBody) as JsonObject;
      expect(body).toEqual({
        url: op.webhookUrl,
        signing_token: op.signingSecret,
        merge_requests_events: false,
        note_events: false,
        pipeline_events: false,
        job_events: false,
        push_events: false,
        issues_events: false,
        confidential_issues_events: false,
        confidential_note_events: false,
        releases_events: false,
        tag_push_events: false,
        deployment_events: false,
        name: "unc-registration:00112233-4455-4677-8899-aabbccddeeff",
      });
    },
  );
  it("commits a signed webhook secret without activating any event", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ url: "https://stored.example/hook" })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 5 })));
    vi.stubGlobal("fetch", fetcher);
    const secret = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
    await expect(
      buildFakeRuntimeResult(
        command({
          type: "updateWebhookEvents",
          webhookId: "5",
          webhookUrl: "https://control.example/hook",
          secret,
          disabled: true,
        }),
        { ProviderOp: fakeGitLabRuntimeResults(provider) },
      ),
    ).resolves.toEqual({ ok: true, value: null });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const rawBody = fetcher.mock.calls[1]?.[1]?.body;
    if (typeof rawBody !== "string") throw new Error("JSON request body missing");
    const body = JSON.parse(rawBody) as JsonObject;
    expect(body).toEqual({
      url: "https://stored.example/hook",
      signing_token: secret,
      merge_requests_events: false,
      note_events: false,
      pipeline_events: false,
      job_events: false,
      push_events: false,
      issues_events: false,
      confidential_issues_events: false,
      confidential_note_events: false,
      releases_events: false,
      tag_push_events: false,
      deployment_events: false,
    });
  });
  it("refuses HTTP failures and malformed provider replies", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("failure", { status: 403 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "not-an-id" }), { status: 201 }));
    vi.stubGlobal("fetch", fetcher);
    const message = command({
      type: "registerWebhook",
      webhookUrl: "https://control.example/hook",
      secret: "a".repeat(64),
    });
    await expect(
      buildFakeRuntimeResult(message, { ProviderOp: fakeGitLabRuntimeResults(provider) }),
    ).rejects.toThrow("403");
    await expect(
      buildFakeRuntimeResult(message, { ProviderOp: fakeGitLabRuntimeResults(provider) }),
    ).rejects.toThrow();
  });
  it("refuses another repository before issuing a request", async () => {
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);
    await expect(
      buildFakeRuntimeResult(
        {
          ...command({ type: "deleteWebhook", webhookId: "2" }),
          repoUrl: "https://example.test/project",
        },
        { ProviderOp: fakeGitLabRuntimeResults(provider) },
      ),
    ).rejects.toThrow("Unexpected fake-runtime repository");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("encodes a file-list ref and schema-checks the result", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify([{ path: "src/file.ts", type: "blob" }])));
    vi.stubGlobal("fetch", fetcher);
    await expect(
      buildFakeRuntimeResult(command({ type: "listRepoFiles", ref: "feature/a" }), {
        ProviderOp: fakeGitLabRuntimeResults(provider),
      }),
    ).resolves.toEqual({
      ok: true,
      value: { files: [{ path: "src/file.ts", type: "blob" }], truncated: false },
    });
    expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining("ref=feature%2Fa&recursive=true"),
      expect.objectContaining({ method: "GET" }),
    );
  });
  it.each([
    { providerState: "checking", mergeable: null, mergeabilityState: "checking" },
    { providerState: "preparing", mergeable: null, mergeabilityState: "unknown" },
    { providerState: "conflict", mergeable: false, mergeabilityState: "settled" },
    { providerState: "mergeable", mergeable: true, mergeabilityState: "settled" },
  ])(
    "reads and normalizes $providerState mergeability",
    async ({ providerState, mergeable, mergeabilityState }) => {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            id: 10,
            iid: 1,
            state: "opened",
            web_url: `${repoUrl}/-/merge_requests/1`,
            sha: "a".repeat(40),
            source_branch: "feature",
            target_branch: "main",
            merge_commit_sha: null,
            merged_at: null,
            detailed_merge_status: providerState,
          }),
        ),
      );
      vi.stubGlobal("fetch", fetcher);
      await expect(
        buildFakeRuntimeResult(
          command({ type: "getPullRequest", number: 1, expectedRepositoryId: "7" }),
          {
            ProviderOp: fakeGitLabRuntimeResults(provider),
          },
        ),
      ).resolves.toMatchObject({
        ok: true,
        value: {
          id: "10",
          number: 1,
          state: "open",
          headSha: "a".repeat(40),
          mergeable,
          mergeabilityState,
        },
      });
      expect(fetcher).toHaveBeenCalledWith(
        "https://127.0.0.1:9876/api/v4/projects/fixture%2Frepository/merge_requests/1?with_merge_status_recheck=true",
        expect.objectContaining({ method: "GET" }),
      );
    },
  );
  it("leaves unowned operations without a default success builder", () => {
    expect(() =>
      buildFakeRuntimeResult(
        command({
          type: "mergePullRequest",
          number: 1,
          expectedHeadSha: "a".repeat(40),
          expectedBaseBranch: "main",
        }),
        {
          ProviderOp: fakeGitLabRuntimeResults(provider),
        },
      ),
    ).toThrow("ProviderOp.mergePullRequest result builder");
  });
});
