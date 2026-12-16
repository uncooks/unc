import { RoutingRefusal } from "../routing/settlement-errors";
import { GitProviderError } from "@/server/git/errors";
import { and, eq } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { credentialAccounts, tasks, projects } from "@/server/db/schema";
import { forgeIdentityProviderId } from "@/server/git/forge-identity";
import type { PrivateChannelAccessInput, PrivateChannelAccessSpec } from "../routing/registry";
import { z } from "zod";
import {
  forgeCoordinatesSchema,
  forgeRemoteCoordinatesSchema,
  forgeConnectionKey,
} from "./contracts";
import {
  forgePermissionWitnessSchema,
  prepareForgeWriteWitness,
  verifyForgeWriteWitness,
} from "./sender";
import type { ForgeRoutingClientFactory } from "./client";

const privateCoordinatesSchema = z.union([forgeCoordinatesSchema, forgeRemoteCoordinatesSchema]);

function coordinates(input: PrivateChannelAccessInput) {
  return privateCoordinatesSchema.safeParse(
    "channel" in input ? input.channel.coordinates : input.origin.destination,
  );
}
/** Both confidential channel kinds share this actor-specific, frozen-credential access predicate. */
export function createForgePrivateAccess(
  clientFactory: ForgeRoutingClientFactory,
): PrivateChannelAccessSpec {
  return {
    async prepare(db, input) {
      const parsed = coordinates(input);
      if (!parsed.success || !parsed.data.confidential) return null;
      const frozen = parsed.data.authority;
      const provider = "channel" in input ? input.channel.provider : input.inbox.provider;
      if (
        provider !== frozen.provider ||
        parsed.data.connectionKey !== forgeConnectionKey(frozen.provider, frozen.config) ||
        parsed.data.host !== frozen.repository.host ||
        parsed.data.repoId !== frozen.repository.id ||
        parsed.data.repoPath !== frozen.repository.fullPath
      )
        return null;
      if ("origin" in input && input.inbox.accountId !== frozen.accountId) return null;
      const providerId = await forgeIdentityProviderId(db, {
        accountId: frozen.accountId,
        provider: frozen.provider,
        host: frozen.repository.host,
      });
      if (!providerId) return null;
      const [link] = await db
        .select()
        .from(credentialAccounts)
        .where(
          and(
            eq(credentialAccounts.providerId, providerId),
            eq(credentialAccounts.userId, input.actorOrViewerUserId),
          ),
        )
        .limit(1);
      if (!link) return null;
      try {
        return await prepareForgeWriteWitness(
          db,
          frozen,
          link.accountId,
          link.forgeLogin ?? "",
          clientFactory,
          { signal: AbortSignal.timeout(30_000) },
        );
      } catch (error) {
        if (
          (error instanceof GitProviderError &&
            error.errorClass === "repository_identity_mismatch") ||
          (error instanceof RoutingRefusal && error.reason === "repository_identity_mismatch")
        )
          return null;
        throw error;
      }
    },
    async verify(tx, input) {
      const parsed = coordinates(input),
        evidence = forgePermissionWitnessSchema.safeParse(input.evidence);
      if (
        !parsed.success ||
        !evidence.success ||
        !parsed.data.confidential ||
        parsed.data.connectionKey === "" ||
        parsed.data.host !== parsed.data.authority.repository.host ||
        parsed.data.repoId !== parsed.data.authority.repository.id ||
        parsed.data.repoPath !== parsed.data.authority.repository.fullPath ||
        !isDeepStrictEqual(evidence.data.authority, parsed.data.authority)
      )
        return false;
      let projectId: string | undefined;
      if ("channel" in input) {
        if (input.channel.provider !== parsed.data.authority.provider) return false;
        const [task] = await tx
          .select({
            projectId: tasks.projectId,
            accountId: projects.accountId,
            remoteId: tasks.remoteId,
            deliveryCode: tasks.deliveryCode,
            codeTarget: tasks.codeTarget,
          })
          .from(tasks)
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(eq(tasks.id, input.channel.taskId))
          .limit(1);
        if (!task || task.accountId !== parsed.data.authority.accountId) return false;
        const authority = parsed.data.authority;
        if (
          "mode" in authority &&
          (task.projectId !== authority.anchor.projectId ||
            ((task.remoteId !== null || task.deliveryCode === "required" || task.codeTarget) &&
              task.remoteId !== authority.anchor.remoteId))
        )
          return false;
        projectId = task.projectId;
      } else if (
        input.inbox.accountId !== parsed.data.authority.accountId ||
        input.inbox.provider !== parsed.data.authority.provider
      )
        return false;
      if (
        parsed.data.connectionKey !==
        forgeConnectionKey(parsed.data.authority.provider, parsed.data.authority.config)
      )
        return false;
      return verifyForgeWriteWitness(
        tx,
        evidence.data,
        parsed.data.authority,
        evidence.data.providerUserId,
        projectId,
        input.actorOrViewerUserId,
        "channel" in input ? "enabled" : "epoch",
      );
    },
  };
}
