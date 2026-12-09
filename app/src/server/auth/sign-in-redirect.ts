import { headers } from "next/headers";
import { loginPath, SIGN_IN_RETURN_HEADER } from "@/lib/safe-next-path";

/**
 * `/login` for a signed-out page visit, returning to the page it asked for: a
 * task link opened from Slack lands on its exact Result item after sign-in.
 */
export async function signInRedirectPath(): Promise<string> {
  return loginPath((await headers()).get(SIGN_IN_RETURN_HEADER));
}
