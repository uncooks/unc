import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/health/route";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/health", () => {
  it("reports the canonical usable public origin used for external artifacts", async () => {
    vi.stubEnv("UNC_PUBLIC_URL", "https://PUBLIC-deployment.example:443/");

    const body = (await GET().json()) as Record<string, boolean | string>;

    expect(body).toEqual({
      status: "ok",
      externalPublicOrigin: "https://public-deployment.example",
      externalPublicOriginConfigured: true,
    });
  });

  it.each(["", "http://localhost:3000", "not-an-origin"])(
    "reports unusable public-origin configuration for %j",
    async (origin) => {
      vi.stubEnv("UNC_PUBLIC_URL", origin);

      await expect(GET().json()).resolves.toEqual({
        status: "ok",
        externalPublicOrigin: null,
        externalPublicOriginConfigured: false,
      });
    },
  );
});
