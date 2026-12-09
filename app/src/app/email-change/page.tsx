import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getAuth } from "@/server/auth/auth";
import { EMAIL_CHANGE_SETTINGS_PATH } from "@/server/email/auth-emails";

export const dynamic = "force-dynamic";

/**
 * Outside `(app)`: the email-change link's callback, reachable signed out. A
 * signed-out browser that opened a refused link would otherwise lose the
 * outcome to the `(app)` login redirect, so it goes through sign-in with the
 * outcome in `next`. Only a bare code crosses, as on the other callbacks.
 */
export default async function EmailChangePage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string | string[] }>;
}) {
  const { error } = await searchParams;
  const code = typeof error === "string" && /^[A-Za-z_]{1,64}$/.test(error) ? error : null;
  const target = code ? `${EMAIL_CHANGE_SETTINGS_PATH}&error=${code}` : EMAIL_CHANGE_SETTINGS_PATH;
  const session = await (await getAuth()).api.getSession({ headers: await headers() });
  redirect(session ? target : `/login?next=${encodeURIComponent(target)}`);
}
