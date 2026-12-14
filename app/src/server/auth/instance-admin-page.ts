import { forbidden, redirect } from "next/navigation";
import { signInRedirectPath } from "@/server/auth/sign-in-redirect";
import { getSessionCached } from "@/server/auth/session";
import { getDb } from "@/server/db/client";
import { isInstanceAdmin } from "./instance-admin";

/** Server-component gate for `/admin/*`: login redirect, then 403 for non-admins. */
export async function requireInstanceAdminPage(): Promise<void> {
  const session = await getSessionCached();
  if (!session) redirect(await signInRedirectPath());
  if (!(await isInstanceAdmin(getDb(), session.user))) forbidden();
}
