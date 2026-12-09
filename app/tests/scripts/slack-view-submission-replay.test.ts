import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { replayViewSubmission } from "../../scripts/slack-view-submission-replay";

async function fixture(answer = "S".repeat(3001)): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "unc-view-replay-"));
  const path = join(dir, "payload.json");
  await writeFile(
    path,
    JSON.stringify({
      type: "view_submission",
      team: { id: "T1" },
      api_app_id: "A1",
      user: { id: "U1" },
      view: {
        callback_id: "unc_ask_user",
        private_metadata: JSON.stringify({ v: 1, tok: "opaque" }),
        state: { values: { block: { text: { type: "plain_text_input", value: answer } } } },
      },
    }),
  );
  return path;
}

describe("signed view_submission replay helper", () => {
  it("posts identical form bytes twice with a fresh valid signature and retry headers", async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const fetchImpl: typeof fetch = vi.fn((url: string | URL | Request, init?: RequestInit) => {
      if (typeof url !== "string" || !init) throw new Error("unexpected request shape");
      requests.push({ url, init });
      return Promise.resolve(new Response("", { status: 200 }));
    });
    let now = 1_800_000_000_000;
    const output = await replayViewSubmission({
      baseUrl: "http://127.0.0.1:43127",
      integrationId: "integration-1",
      fixturePath: await fixture(),
      signingSecret: "test-secret",
      fetchImpl,
      now: () => (now += 1000),
    });

    expect(output).toMatchObject({
      ok: true,
      answerCharacters: 3001,
      firstStatus: 200,
      retryStatus: 200,
      identicalPayloadBytes: true,
      retryNum: 1,
    });
    const firstRequest = requests[0];
    const retryRequest = requests[1];
    if (!firstRequest || !retryRequest) throw new Error("expected two requests");
    expect(firstRequest.url).toBe(
      "http://127.0.0.1:43127/api/integrations/slack/integration-1/interactivity",
    );
    expect(firstRequest.init.body).toBe(retryRequest.init.body);
    expect(firstRequest.init.headers).not.toHaveProperty("x-slack-retry-num");
    expect(retryRequest.init.headers).toMatchObject({
      "x-slack-retry-num": "1",
      "x-slack-retry-reason": "http_timeout",
    });
    expect((firstRequest.init.headers as Record<string, string>)["x-slack-signature"]).toMatch(
      /^v0=[0-9a-f]{64}$/,
    );
    expect((firstRequest.init.headers as Record<string, string>)["x-slack-signature"]).not.toBe(
      (retryRequest.init.headers as Record<string, string>)["x-slack-signature"],
    );
    expect(JSON.stringify(output)).not.toContain("test-secret");
    expect(JSON.stringify(output)).not.toContain("integration-1");
  });

  it.each([
    ["non-local URL", { baseUrl: "https://example.com", answer: "S".repeat(3001) }],
    ["wrong length", { baseUrl: "http://localhost:3000", answer: "S".repeat(3000) }],
  ])("rejects %s", async (_name, input) => {
    await expect(
      replayViewSubmission({
        baseUrl: input.baseUrl,
        integrationId: "i",
        fixturePath: await fixture(input.answer),
        signingSecret: "secret",
        fetchImpl: vi.fn(),
      }),
    ).rejects.toThrow();
  });
});
