"use client";

import { trpc } from "@/components/providers";
import { RuntimesSettingsTable } from "@/components/runtimes-settings-table";

export function UserRuntimesPanel({ userId }: { userId?: string }) {
  const utils = trpc.useUtils();
  const { data: rows, isLoading } = trpc.runtime.listDedicatedToMe.useQuery(undefined, {
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });

  const accounts = trpc.account.listMine.useQuery();
  const adminAccounts = (accounts.data ?? []).filter(
    ({ role, deletion }) => !deletion && (role === "owner" || role === "admin"),
  );

  async function invalidate(): Promise<void> {
    await Promise.all([
      utils.runtime.listDedicatedToMe.invalidate(),
      utils.runtime.listForAccount.invalidate(),
      utils.runtime.listForProject.invalidate(),
      utils.runtime.list.invalidate(),
    ]);
  }

  return (
    <RuntimesSettingsTable
      description="Runtimes dedicated to you across organizations."
      rows={rows}
      isLoading={isLoading}
      canCreate={userId !== undefined && adminAccounts.length > 0}
      showAccount
      adminAccounts={adminAccounts}
      initialAssigneeUserId={userId}
      createDialogTitle="Add runtime"
      onInvalidate={invalidate}
      testIds={{
        addButton: "account-add-runtime",
        row: () => "account-runtime-row",
        dialog: "account-runtime-dialog",
        deleteButton: () => "account-runtime-delete",
      }}
    />
  );
}
