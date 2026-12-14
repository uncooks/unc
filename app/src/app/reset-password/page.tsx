import { loadTenantLogin } from "@/server/auth/tenant-login";
import { getRequestTenant } from "@/server/routing/request-tenant";
import { redirect } from "next/navigation";
import { ResetPasswordForm } from "@/components/password-reset-forms";
import { emailEnabled } from "@/server/email";

export const dynamic = "force-dynamic";

interface PageProps {
  searchParams: Promise<{ token?: string | string[] }>;
}

/** Target of the emailed reset link, `/reset-password?token=<token>`. */
export default async function ResetPasswordPage({ searchParams }: PageProps) {
  if (!emailEnabled()) redirect("/login");
  const { token } = await searchParams;
  const tenantLogin = await loadTenantLogin(await getRequestTenant());
  return (
    <div className="flex flex-1 items-center justify-center p-8">
      <ResetPasswordForm
        className="w-full max-w-sm"
        accountSlug={tenantLogin?.exists ? tenantLogin.accountSlug : undefined}
        token={typeof token === "string" && token.length > 0 ? token : null}
      />
    </div>
  );
}
