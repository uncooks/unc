/**
 * Members panel invitations: a plain member sees pending invitations but
 * never the redeem token (copy link) or admin actions, and the revoke dialog
 * stays closed without a click.
 */
import { accountLandingUrl } from "@/lib/account-landing-url";
import { externalUrlFor } from "@/lib/tenant-host";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rows: [] as {
    id: string | null;
    copyable: boolean;
    email: string | null;
    handle: string | null;
    role: string | null;
    expiresAt: Date;
    inviterId: string;
    inviterName: string | null;
    createdAt: Date;
    status: string;
  }[],
  dialogOpen: [] as (boolean | undefined)[],
}));

vi.mock("@/components/providers", () => ({
  trpc: {
    useUtils: () => ({ invitation: { list: { invalidate: vi.fn() } } }),
    invitation: {
      list: { useQuery: () => ({ data: mocks.rows, isLoading: false, error: null }) },
      revoke: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
    },
  },
}));

vi.mock("@/components/settings/settings-modal-shell", async (original) => ({
  ...(await original<typeof import("@/components/settings/settings-modal-shell")>()),
  useSettingsSubview: () => null,
}));

// Base UI renders portal content as empty server markup even when open, so the
// controlled `open` prop is the only observable signal of an open dialog.
vi.mock("@/components/ui/alert-dialog", async (original) => ({
  ...(await original<typeof import("@/components/ui/alert-dialog")>()),
  AlertDialog: ({ open }: { open?: boolean; children?: ReactNode }) => {
    mocks.dialogOpen.push(open);
    return null;
  },
}));

const { InvitationsTab } = await import("@/components/settings/org-settings-modal");

describe("InvitationsTab", () => {
  beforeEach(() => {
    mocks.dialogOpen.length = 0;
    mocks.rows = [
      {
        id: null,
        copyable: true,
        email: "victim@corp.com",
        handle: null,
        role: "admin",
        expiresAt: new Date("2026-12-05T00:00:00Z"),
        inviterId: "u-owner",
        inviterName: "owner",
        createdAt: new Date("2026-11-28T00:00:00Z"),
        status: "pending",
      },
    ];
  });

  it("shows a member the pending row without the link, actions, or an open revoke dialog", () => {
    const html = renderToStaticMarkup(
      createElement(InvitationsTab, { accountId: "acc-1", accountSlug: "acme", myRole: "member" }),
    );
    expect(html).toContain("victim@corp.com");
    expect(html).not.toContain("Copy invitation link");
    expect(html).not.toContain("invitation-revoke-");
    expect(mocks.dialogOpen).toEqual([false]);
  });

  it.each([true, false])("shows revoke and respects copyable=%s for admins", (copyable) => {
    mocks.rows = mocks.rows.map((row) => ({ ...row, copyable, id: "inv-1" }));
    const html = renderToStaticMarkup(
      createElement(InvitationsTab, { accountId: "acc-1", accountSlug: "acme", myRole: "admin" }),
    );
    expect(html.includes('data-testid="invitation-copy-inv-1"')).toBe(copyable);
    expect(html).toContain('data-testid="invitation-revoke-inv-1"');
    expect(mocks.dialogOpen).toEqual([false]);
  });

  it("shows a handle invitation by its handle", () => {
    mocks.rows = mocks.rows.map((row) => ({ ...row, email: null, handle: "sam" }));
    const html = renderToStaticMarkup(
      createElement(InvitationsTab, { accountId: "acc-1", accountSlug: "acme", myRole: "member" }),
    );
    expect(html).toContain("@sam");
    expect(html).toContain('data-testid="invitation-row-@sam"');
  });
});

it("keeps copy/share links available on loopback and uses the target account on tenant deployments", () => {
  const local = { canonicalOrigin: "http://localhost:3000", subdomains: false };
  const enabled = { canonicalOrigin: "https://unc.test", subdomains: true };
  const path = "/invitations/inv-1";
  expect(accountLandingUrl(path, "acme", local)).toBe("http://localhost:3000/invitations/inv-1");
  expect(accountLandingUrl(path, "beta", enabled)).toBe("https://beta.unc.test/invitations/inv-1");
  const target = { accountSlug: "beta", canonicalPath: "/beta/web/documents/doc_7?actingTaskId=t" };
  expect(externalUrlFor(target, local, local.canonicalOrigin)).toBe(
    "http://localhost:3000/beta/web/documents/doc_7?actingTaskId=t",
  );
  expect(externalUrlFor(target, enabled, enabled.canonicalOrigin)).toBe(
    "https://beta.unc.test/web/documents/doc_7?actingTaskId=t",
  );
});
