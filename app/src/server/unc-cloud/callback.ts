import { serverEnv } from "@/env/server";
import { uncCloudClientEnabled } from "@/server/auth/extensions";
import { ackCloudGrant, revokeUncommittedCloudGrant } from "./grants";
import { runWithUncCloudCallback, type CloudCallbackError } from "./callback-context";

function refusalFromLocation(response: Response | undefined, origin: string): CloudCallbackError {
  const location = response?.headers.get("Location");
  const url = location ? URL.parse(location, origin) : null;
  switch (url?.searchParams.get("error")) {
    case "access_denied":
      return url.searchParams.get("error_description") === "insufficient_org_role"
        ? "cloud_insufficient_org_role"
        : "cloud_canceled";
    case "instance_unreachable":
      return "cloud_instance_unreachable";
    case "account_already_linked_to_different_user":
      return "cloud_account_in_use";
    default:
      return "cloud_link_failed";
  }
}

function redirect(response: Response | undefined, location: string): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const cookie of response?.headers.getSetCookie() ?? []) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

/** Apply fixed, same-origin return messages before the generic auth error mask. */
export function handleUncCloudCallback(invoke: () => Promise<Response>): Promise<Response> {
  if (!uncCloudClientEnabled())
    return Promise.resolve(Response.json({ error: "not_found" }, { status: 404 }));
  return runWithUncCloudCallback(async (session) => {
    let response: Response | undefined;
    try {
      response = await invoke();
    } catch {
      console.warn("[unc-cloud] OAuth callback failed");
    }
    const origin = serverEnv().UNC_PUBLIC_URL;
    if (session.committed) {
      try {
        await ackCloudGrant({
          ...session.committed,
          refreshToken: session.grant?.token.refresh_token,
        });
      } catch {
        console.warn("[unc-cloud] grant acknowledgement deferred");
      }
      if (session.callbackURL) return redirect(response, session.callbackURL);
      if (response && response.status < 400) return response;
    }
    const target = new URL(
      session.errorURL ?? "/home?settings=account-linked-accounts&cloudLinkError=1",
      origin,
    );
    target.searchParams.set("error", session.refusal ?? refusalFromLocation(response, origin));
    target.searchParams.delete("error_description");
    const refused = redirect(response, target.toString());

    if (session.grant && !session.committed) {
      try {
        await revokeUncommittedCloudGrant(session.grant);
      } catch {
        console.warn("[unc-cloud] refused grant cleanup deferred");
      }
    }
    return refused;
  });
}
