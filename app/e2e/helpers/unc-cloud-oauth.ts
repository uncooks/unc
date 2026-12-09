import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { z } from "zod";
import { jsonValueSchema, type JsonObject } from "@/lib/json-value";
import { UNCOVER_BOARDS, UNCOVER_ITEM_STATES } from "@/lib/uncover-types";
import {
  FAKE_UNC_CLOUD_CONTROL_KEY_ENV,
  FAKE_UNC_CLOUD_CONTROL_PATH,
  FAKE_UNC_CLOUD_IDENTITY_COOKIE,
} from "./fake-unc-cloud";
import { forgeClient } from "./forge-oauth";
import { openAccountSettings } from "./sidebar";

const controlKey = process.env[FAKE_UNC_CLOUD_CONTROL_KEY_ENV];
const origin = process.env.UNC_CLOUD_URL;

async function control(request: APIRequestContext, action: string, data?: JsonObject) {
  if (!origin || !controlKey) throw new Error("Run unc cloud journeys through pnpm test:e2e");
  const url = origin + FAKE_UNC_CLOUD_CONTROL_PATH + "/" + action;
  const headers = { authorization: `Bearer ${controlKey}` };
  const response = data
    ? await request.post(url, { headers, data })
    : await request.get(url, { headers });
  expect(response.ok(), `unc cloud control ${action} returned ${String(response.status())}`).toBe(
    true,
  );
  return response;
}

export function cloudIdentity(label: string, role = "owner") {
  const unique = crypto.randomUUID();
  const org = { id: unique, slug: label, role };
  const orgs: [typeof org] = [org];
  return { sub: unique, email: `${unique}@example.com`, orgs, consentOrgId: org.id };
}

export async function scriptCloudIdentity(
  page: Page,
  input: ReturnType<typeof cloudIdentity> & {
    cancel?: boolean;
    tamperState?: boolean;
    githubLinked?: boolean;
  },
) {
  const { key } = z
    .object({ key: z.string() })
    .parse(await (await control(page.request, "identities", input)).json());
  if (!origin) throw new Error("Missing loopback unc cloud origin");
  await page.context().addCookies([
    {
      name: FAKE_UNC_CLOUD_IDENTITY_COOKIE,
      value: key,
      url: origin,
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
}

export async function setCloudBilling(
  request: APIRequestContext,
  orgId: string,
  canProvision: boolean,
) {
  await control(request, "billing", { orgId, canProvision });
}

export async function cloudRequests(request: APIRequestContext) {
  return z
    .object({
      requests: z.array(
        z.object({
          endpoint: z.string(),
          clientId: z.string().nullable(),
          subject: z.string().nullable().optional(),
          scope: z.string().nullable().optional(),
          idempotencyKey: z.string().nullable().optional(),
          uncover: jsonValueSchema.optional(),
        }),
      ),
    })
    .parse(await (await control(request, "state")).json()).requests;
}

/** @public */
export async function setCloudUncoverGithubLinked(
  request: APIRequestContext,
  sub: string,
  linked: boolean,
) {
  await control(request, "uncover/github", { sub, linked });
}

/** Model an older server across any number of `me` requests from this journey. */
export async function setCloudUncoverMeUnavailable(request: APIRequestContext, sub: string) {
  await control(request, "uncover/me-unavailable", { sub });
}

/** Store this subject's later posts and proposals as `queued`, as a low-trust account's are. */
export async function setCloudUncoverWritesQueued(
  request: APIRequestContext,
  sub: string,
  queued: boolean,
) {
  await control(request, "uncover/writes-queued", { sub, queued });
}

/** Model a server that refuses topic retracts. */
export async function refuseCloudUncoverTopicRetract(request: APIRequestContext, refuse: boolean) {
  await control(request, "uncover/refuse-topic-retract", { refuse });
}

/** Archive an item on unc.sh the way its author's retract elsewhere would. */
export async function archiveCloudUncoverItem(request: APIRequestContext, ref: string) {
  await control(request, "uncover/items", { ref, state: "archived" });
}

/** @public */
export async function seedCloudUncoverTopic(
  request: APIRequestContext,
  topic: {
    hub_ref: string;
    board: (typeof UNCOVER_BOARDS)[number];
    title: string;
    post: string;
    subject: string;
    meta?: string;
    state?: (typeof UNCOVER_ITEM_STATES)[number];
  },
) {
  return z
    .object({ ref: z.string() })
    .parse(await (await control(request, "uncover/topics", topic)).json());
}

/** @public */
export async function queueCloudFault(
  request: APIRequestContext,
  fault: Parameters<
    Awaited<
      ReturnType<typeof import("./fake-unc-cloud").startFakeUncCloud>
    >["control"]["queueFault"]
  >[0],
) {
  await control(request, "faults", fault);
}

/** @public */
export async function waitForCloudBarrier(request: APIRequestContext, name: string) {
  expect(
    z
      .object({ reached: z.boolean() })
      .parse(await (await control(request, "barriers/wait", { name })).json()).reached,
  ).toBe(true);
}

/** @public */
export async function releaseCloudBarrier(request: APIRequestContext, name: string) {
  await control(request, "barriers/release", { name });
}

export async function waitForCloudCapabilities(page: Page) {
  await control(page.request, "capabilities", {
    features: { account: true, runtimes: true, uncover: true },
    cloudRuntimeProtocolVersions: [],
    ttlSeconds: 86_400,
  });
  const client = await forgeClient(page);
  // The live capabilities job warms the DB. Never reset the fake between
  // journeys: the app's durable registration still belongs to that instance.
  await expect
    .poll(async () => (await client.uncCloud.status.query()).account, { timeout: 60_000 })
    .toEqual({ state: "enabled" });
}

export async function linkCloudAccount(
  page: Page,
  identity: Parameters<typeof scriptCloudIdentity>[1],
) {
  await scriptCloudIdentity(page, identity);
  await openAccountSettings(page, "profile");
  await page.getByTestId("linked-account-link-unc_cloud").click();
  await expect(page.getByTestId("linked-account-unc_cloud")).toContainText(identity.orgs[0].slug);
}
