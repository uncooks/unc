import { describe, expect, it } from "vitest";
import { TRPCError } from "@trpc/server";
import { GitProviderError, isTransientNetworkError } from "@/server/git/errors";
import { rethrowListFilesError } from "@/server/trpc/routers/project";

describe("isTransientNetworkError", () => {
  it("matches undici Connect Timeout shape", () => {
    const e = new Error(
      "Connect Timeout Error (attempted address: api.github.com:443, timeout: 10000ms)",
    );
    expect(isTransientNetworkError(e)).toBe(true);
  });

  it("matches `fetch failed` with ECONNRESET cause", () => {
    const cause = new Error("read ECONNRESET");
    const e = new Error("fetch failed", { cause });
    expect(isTransientNetworkError(e)).toBe(true);
  });

  it("matches ECONNREFUSED at top level", () => {
    const e = new Error("connect ECONNREFUSED 1.2.3.4:443");
    expect(isTransientNetworkError(e)).toBe(true);
  });

  it("does not match GitProviderError", () => {
    const e = new GitProviderError("branch or ref not found: foo", 404);
    expect(isTransientNetworkError(e)).toBe(false);
  });

  it("does not match a plain unrelated error", () => {
    expect(isTransientNetworkError(new Error("kaboom"))).toBe(false);
  });
});

describe("rethrowListFilesError", () => {
  it("maps an ACK refusal to its redacted diagnostic, not its flattened message", () => {
    const err = new GitProviderError("unselected body", 422, "invalid", {
      wireProvider: "github",
      wireDetail: {
        providerClass: "invalid",
        httpStatus: 422,
        message: "Missing ref https://user:secret@example.test",
      },
    });
    expect(() => rethrowListFilesError(err)).toThrow(/^GitHub returned HTTP 422: Missing ref$/);
  });

  it("maps GitProviderError → BAD_REQUEST", () => {
    const err = new GitProviderError("branch not found", 404);
    try {
      rethrowListFilesError(err);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(TRPCError);
      const t = e as TRPCError;
      expect(t.code).toBe("BAD_REQUEST");
      expect(t.message).toBe("branch not found");
    }
  });

  it.each([
    new GitProviderError("forge unavailable", 503, "transient"),
    new GitProviderError("forge unavailable", 500),
    new GitProviderError("request deadline", null, "deadline"),
    new GitProviderError("rate limited", 429, "rate_limited"),
  ])("maps transient provider failure $message to TIMEOUT", (error) => {
    expect.assertions(2);
    try {
      rethrowListFilesError(error);
    } catch (failure) {
      expect(failure).toMatchObject({ code: "TIMEOUT", cause: error });
      expect((failure as TRPCError).message).toMatch(
        /^The repository host returned (HTTP \d+|deadline) while listing files; retry$/,
      );
    }
  });

  it("maps undici Connect Timeout → TIMEOUT", () => {
    const err = new Error(
      "Connect Timeout Error (attempted address: api.github.com:443, timeout: 10000ms)",
    );
    try {
      rethrowListFilesError(err);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(TRPCError);
      const t = e as TRPCError;
      expect(t.code).toBe("TIMEOUT");
      expect(t.message).toBe("Could not reach the repository host while listing files; retry");
      expect(t.message).not.toContain("Connect Timeout");
      expect(t.cause).toBe(err);
    }
  });

  it("names the repository host, status and transport code", () => {
    expect(() =>
      rethrowListFilesError(
        new GitProviderError("forge unavailable", 503, "transient"),
        "https://github.com/acme/repo",
      ),
    ).toThrow("github.com returned HTTP 503 while listing files; retry");
    const refused = Object.assign(new Error("connect ECONNREFUSED 1.2.3.4:443"), {
      code: "ECONNREFUSED",
    });
    expect(() =>
      rethrowListFilesError(
        new Error("fetch failed", { cause: refused }),
        "https://gitlab.example.com/acme/repo",
        "checking branch main",
      ),
    ).toThrow(
      "Could not reach gitlab.example.com (ECONNREFUSED) while checking branch main; retry",
    );
  });

  it("passes through unrelated errors as-is", () => {
    const err = new Error("kaboom");
    try {
      rethrowListFilesError(err);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBe(err);
    }
  });
});
