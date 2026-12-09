import { z } from "zod";
import { serverEnv } from "@/env/server";
import { hostedKbsSchema } from "@/lib/kbs-account-key";
import { publicFetch } from "@/server/network/public-fetch";
import { accountKeyBundleSchema, verifyAccountKeyBundle } from "./account-key-bundle";

/** Only the deployment's hosted authority is an outbound provisioning destination. */
export async function provisionHostedAccountKey(
  accountId: string,
  fetchImpl: typeof publicFetch = publicFetch,
) {
  const hosted = hostedKbsSchema.parse(serverEnv().UNC_HOSTED_KBS);
  const response = await fetchImpl(
    `${hosted.url}/unc/v0/accounts/${encodeURIComponent(accountId)}/account-key`,
    { method: "POST", redirect: "error" },
    {
      httpsOnly: true,
      maxBodyBytes: 65536,
      totalDeadlineMs: 15000,
      privateHostAllowlist: [
        { hostname: new URL(hosted.url).hostname.replace(/^\[|\]$/g, ""), cidrs: [] },
      ],
    },
  );
  if (!response.ok) throw new Error("Hosted KBS provisioning failed");
  const bundle = accountKeyBundleSchema.parse(await response.json());
  return verifyAccountKeyBundle(bundle, { accountId }, hosted.trustAnchor);
}

async function hostedKeyOperation(
  accountId: string,
  operation: "rotate" | "retire",
  body: { expectedKid: string } | { kid: string },
  fetchImpl: typeof publicFetch,
) {
  const hosted = hostedKbsSchema.parse(serverEnv().UNC_HOSTED_KBS);
  const response = await fetchImpl(
    `${hosted.url}/unc/v0/accounts/${encodeURIComponent(accountId)}/account-key/${operation}`,
    {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    {
      httpsOnly: true,
      maxBodyBytes: 65536,
      totalDeadlineMs: 15000,
      privateHostAllowlist: [
        { hostname: new URL(hosted.url).hostname.replace(/^\[|\]$/g, ""), cidrs: [] },
      ],
    },
  );
  if (!response.ok) throw new Error(`Hosted KBS ${operation} failed (${String(response.status)})`);
  return response;
}

export async function rotateHostedAccountKey(
  accountId: string,
  expectedKid: string,
  fetchImpl: typeof publicFetch = publicFetch,
) {
  const result = z
    .object({ bundle: accountKeyBundleSchema, previousKid: z.string() })
    .strict()
    .parse(
      await (await hostedKeyOperation(accountId, "rotate", { expectedKid }, fetchImpl)).json(),
    );
  if (result.previousKid !== expectedKid) throw new Error("Hosted KBS previous kid mismatch");
  const hosted = hostedKbsSchema.parse(serverEnv().UNC_HOSTED_KBS);
  return verifyAccountKeyBundle(result.bundle, { accountId }, hosted.trustAnchor);
}

export async function retireHostedAccountKey(
  accountId: string,
  kid: string,
  fetchImpl: typeof publicFetch = publicFetch,
): Promise<void> {
  const result = z
    .object({ retiredKid: z.string() })
    .strict()
    .parse(await (await hostedKeyOperation(accountId, "retire", { kid }, fetchImpl)).json());
  if (result.retiredKid !== kid) throw new Error("Hosted KBS retired kid mismatch");
}
