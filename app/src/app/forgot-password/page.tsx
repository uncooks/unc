import { loadTenantLogin } from "@/server/auth/tenant-login";
import { getRequestTenant } from "@/server/routing/request-tenant";
import { redirect } from "next/navigation";
import { ForgotPasswordForm } from "@/components/password-reset-forms";
import { emailEnabled } from "@/server/email";

export const dynamic = "force-dynamic";

/** Outside `(app)`: reachable signed out. Without email there is no reset link to send. */
export default async function ForgotPasswordPage() {
  if (!emailEnabled()) redirect("/login");
  const tenantLogin = await loadTenantLogin(await getRequestTenant());
  return (
    <div className="flex flex-1 items-center justify-center p-8">
      <ForgotPasswordForm
        className="w-full max-w-sm"
        accountSlug={tenantLogin?.exists ? tenantLogin.accountSlug : undefined}
      />
    </div>
  );
}
