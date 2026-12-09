import { request as playwrightRequest } from "@playwright/test";
import type { inferRouterInputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
import { seedAuthUserAndOrg } from "./seed-auth-user";
import { createTrpcClient } from "./trpc-client";

type SeedBehavioralScenarioInput = inferRouterInputs<AppRouter>["e2e"]["seedBehavioralScenario"];

export interface BehavioralScenarioSpec extends Omit<SeedBehavioralScenarioInput, "accountId"> {
  user: {
    email: string;
    password: string;
    userHandle: string;
    organizationHandle: string;
  };
}

export async function seedScenario(baseURL: string, spec: BehavioralScenarioSpec) {
  const request = await playwrightRequest.newContext({ baseURL });
  try {
    const identity = await seedAuthUserAndOrg(request, {
      email: spec.user.email,
      password: spec.user.password,
      handle: spec.user.userHandle,
      organizationHandle: spec.user.organizationHandle,
    });
    const storage = await request.storageState();
    const cookieHeader = storage.cookies
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
    const client = createTrpcClient(baseURL, cookieHeader);
    const scenario: Omit<SeedBehavioralScenarioInput, "accountId"> = {
      slug: spec.slug,
      repo: spec.repo,
      roles: spec.roles,
      workflow: spec.workflow,
      extraWorkflows: spec.extraWorkflows,
      memoryKinds: spec.memoryKinds,
      documentKinds: spec.documentKinds,
      documents: spec.documents,
      memories: spec.memories,
      tasks: spec.tasks,
    };
    const seeded = await client.e2e.seedBehavioralScenario.mutate({
      ...scenario,
      accountId: identity.organizationId,
    });
    return {
      user: {
        email: spec.user.email,
        password: spec.user.password,
        accountId: identity.organizationId,
        userHandle: spec.user.userHandle,
      },
      client,
      ...seeded,
    };
  } finally {
    await request.dispose();
  }
}
