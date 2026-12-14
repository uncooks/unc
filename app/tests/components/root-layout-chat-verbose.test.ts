import { renderToStaticMarkup } from "react-dom/server";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { users } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

/**
 * The silent-default hazard.
 *
 * `normalizeUiPrefs` gaining a third field is source-compatible, so forgetting
 * to emit `data-chat-verbose` in the root layout compiles cleanly, passes every
 * other test, and pins every viewer to the shipped default forever — the
 * settings switch appears to work and nothing downstream ever changes. The only
 * thing that catches it is asserting the rendered attribute.
 */

const mocks = vi.hoisted(() => ({
  getSessionCached: vi.fn(),
  requestHeaders: new Headers(),
}));

vi.mock("next/headers", () => ({
  headers: () => Promise.resolve(mocks.requestHeaders),
}));

// Only the session is stubbed. `getUiPrefsCached` stays real so the assertion
// still covers the actual DB read the layout depends on.
vi.mock("@/server/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/session")>()),
  getSessionCached: mocks.getSessionCached,
}));

// The providers tree pulls in the whole client app; the subject here is the
// `<html>` attributes the server layout stamps, so stub the children out.
vi.mock("@/components/providers", async () => {
  const { createElement } = await import("react");
  return {
    Providers: ({ children }: { children: React.ReactNode }) =>
      createElement("div", { "data-testid": "app-providers" }, children),
  };
});

const { default: RootLayout } = await import("@/app/layout");

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let userId: string;

async function renderLayout(): Promise<string> {
  const element = await RootLayout({ children: null });
  return renderToStaticMarkup(element);
}

describe("root layout data-chat-verbose", () => {
  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    const s = await scaffoldTask(db);
    userId = s.userId;
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  beforeEach(async () => {
    await db.update(users).set({ uiPrefs: {} }).where(eq(users.id, userId));
    mocks.getSessionCached.mockResolvedValue({ user: { id: userId } });
  });

  afterEach(() => {
    mocks.getSessionCached.mockReset();
    mocks.requestHeaders = new Headers();
  });

  it("stamps an explicit true for a verbose user", async () => {
    await db
      .update(users)
      .set({ uiPrefs: { chatVerbose: true } })
      .where(eq(users.id, userId));
    expect(await renderLayout()).toContain('data-chat-verbose="true"');
  });

  it("stamps an explicit false for a concise user", async () => {
    await db
      .update(users)
      .set({ uiPrefs: { chatVerbose: false } })
      .where(eq(users.id, userId));
    expect(await renderLayout()).toContain('data-chat-verbose="false"');
  });

  // Presence-only would be indistinguishable from "SSR never stamped it".
  it("always emits the attribute, even with no stored preference", async () => {
    await db.update(users).set({ uiPrefs: {} }).where(eq(users.id, userId));
    const html = await renderLayout();
    expect(html).toMatch(/data-chat-verbose="(true|false)"/);
  });

  it("emits the attribute for a signed-out visitor too", async () => {
    mocks.getSessionCached.mockResolvedValue(null);
    expect(await renderLayout()).toMatch(/data-chat-verbose="(true|false)"/);
  });

  it("renders a bare document for an embed request, with no session read and no providers", async () => {
    mocks.requestHeaders = new Headers({ "x-unc-embed-nonce": "bm9uY2U=" });
    const html = await renderLayout();
    expect(mocks.getSessionCached).not.toHaveBeenCalled();
    expect(html).not.toContain("app-providers");
    expect(html).not.toContain("data-chat-verbose");
    expect(html).toMatch(/^<html lang="en" data-theme="/);
  });

  it("renders the session layout with providers without the embed header", async () => {
    const html = await renderLayout();
    expect(mocks.getSessionCached).toHaveBeenCalled();
    expect(html).toContain("app-providers");
  });
});
