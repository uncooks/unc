import type { RemoteHookCleanupFence } from "../helpers/remote-hook-cleanup";
import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { gitTokenBinding } from "@/lib/sealed-secret";
import { encryptAppSecret } from "@/server/app-secrets";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import {
  accountIntegrations,
  hardDeletionRequests,
  users,
  members,
  projectGitRemotes,
  projectHookCleanups,
  projects,
  projectWebhookRegistrations,
  projectHookReconciles,
  secrets,
} from "@/server/db/schema";
import { patSecretTimestamp } from "@/server/git/pat-storage";
import { remoteHookDispatch } from "@/server/git/remote-hook-dispatch";
import * as providerDispatch from "@/server/git/provider";
import { createRemoteHookCleanup } from "@/server/git/remote-hook-cleanup";
import { remoteHookDelivery } from "@/server/git/remote-hook-delivery";
import * as hookFailure from "@/server/git/remote-hook-failure";
import { createRemoteHookCleanupJob } from "@/server/git/remote-hook-jobs";
import { remoteHasAppDelivery } from "@/server/git/remote-connection";
import type {
  RemoteHookOperation,
  RemoteHookRegistrationFence,
} from "@/server/git/remote-hook-contracts";
import { insertProjectRemote } from "@/server/git/project-remotes";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { prepareForgeRemoteAuthority } from "@/server/integrations/forge/remote-authority";
import { createForgeRoutingRuntimeClient } from "@/server/integrations/forge/runtime-client";
import { SECRET_NAMES, putSealedSecret } from "@/server/kbs/secrets-store";
import { authorityForRuntime, markRuntimeReady } from "@/server/runtime/connection";
import * as commands from "@/server/runtime/commands";
import { executeDispatchPolicy } from "@/server/runtime/dispatch-policy";
import {
  controlPlaneToRuntimeMessageSchema,
  HOOK_CALLBACK_MISMATCH,
  REPOSITORY_BOUND_HOOKS_CAPABILITY,
  RUNTIME_PROTOCOL_VERSION,
  type ProviderOperation,
} from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { signalEnvelope } from "../helpers/runtime-signal";
import WebSocket from "../helpers/runtime-test-websocket";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { socketOwnerTestReplicas } from "../helpers/replica";
import { newWireCommandId } from "@/server/runtime/command-id";
import { socketCheckpoint, startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { seedAccount, sealTestSecret, unverifiedPat } from "../helpers/secrets";
import { useFakeContentionClock as fakeContentionClock } from "../helpers/contention-clock";

describe("remote hook dispatch", () => {
  it.each(["github", "gitlab"] as const)(
    "fences bound hook and Forge read traffic for %s on the socket and on policy replay",
    async (provider) => {
      const { db, pglite } = await createTestDatabase();
      const server = await startRuntimeWsTestServer();
      const originalTransport = commands.sendRuntimeCommand;
      const transport = checkedSpyOn(commands, "sendRuntimeCommand");
      let replicas: Awaited<ReturnType<typeof socketOwnerTestReplicas>> | undefined;
      try {
        const accountId = crypto.randomUUID();
        const projectId = crypto.randomUUID();
        const origin = provider === "github" ? "https://github.com" : "https://gitlab.example";
        await seedAccount(db, { id: accountId, slug: accountId });
        await db.insert(projects).values({ id: projectId, accountId, slug: "hooks" });
        const coordinate = (name: string) => repositoryCoordinates(`${origin}/team/${name}`);
        const left = coordinate("left");
        const right = coordinate("right");
        const refs = await db.transaction(async (tx) => {
          const rows = [];
          for (const [repo, forgeRepoId] of [
            [left, "11"],
            [right, "12"],
          ] as const) {
            const row = await insertProjectRemote(tx, {
              accountId,
              projectId,
              repoUrl: repo.repoUrl,
              name: `repo-${forgeRepoId}`,
              gitProvider: provider,
              origin,
              state: "attached",
              forgeRepoId,
              defaultBranch: "main",
            });
            rows.push({ accountId, projectId, remoteId: row.id });
          }
          return rows;
        });
        const [a, b] = refs;
        if (!a || !b) throw new Error("Missing test remotes");
        const pat = unverifiedPat(accountId);
        const config = { ...pat.config, provider, origin };
        await db.insert(accountIntegrations).values({
          ...pat,
          accessMode: "all_projects",
          config,
        });
        await putSealedSecret(db, {
          accountId,
          scope: "account",
          scopeId: pat.id,
          name: SECRET_NAMES.gitPatToken,
          ...(await sealTestSecret(db, accountId, "bound-hook-pat", gitTokenBinding(origin))),
        });
        const [slot] = await db
          .select({ id: secrets.id, updatedAt: patSecretTimestamp() })
          .from(secrets)
          .where(eq(secrets.scopeId, pat.id));
        if (!slot) throw new Error("Missing test credential");
        const verifiedAt = new Date().toISOString();
        await db
          .update(accountIntegrations)
          .set({
            config: { ...config, verifiedSecret: slot },
            coverage: [
              { forgeRepoId: "11", repoUrl: left.repoUrl, repoUrlKey: left.repoUrlKey, verifiedAt },
              {
                forgeRepoId: "12",
                repoUrl: right.repoUrl,
                repoUrlKey: right.repoUrlKey,
                verifiedAt,
              },
            ],
          })
          .where(eq(accountIntegrations.id, pat.id));
        const [pa, pb] = await Promise.all([
          remoteHookDispatch.prepare(db, a),
          remoteHookDispatch.prepare(db, b),
        ]);
        const { runtimeId, apiKey } = await createTestRuntime(db, { accountId });
        const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/runtime`);
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        ws.send(
          JSON.stringify(
            signalEnvelope({
              type: "Handshake",
              store: { encrypted: false, tokenKid: null },
              connectionId: crypto.randomUUID(),
              runtimeId,
              apiKey,
              version: "test",
              availableAdapters: [],
              capabilities: [REPOSITORY_BOUND_HOOKS_CAPABILITY, "repository-bound-reads-v1"],
            }),
          ),
        );
        await ws.waitForAdmission();
        const authority = authorityForRuntime(runtimeId);
        if (!authority) throw new Error("Missing test socket");
        markRuntimeReady(runtimeId, authority.connectionId, authority.activeConnectionSeq);

        let reply: Record<string, object | boolean | null> = { ok: true, value: { id: "17" } };
        const received: ProviderOperation[] = [];
        ws.on("message", (raw) => {
          const frame = controlPlaneToRuntimeMessageSchema.safeParse(
            JSON.parse(
              Buffer.isBuffer(raw)
                ? raw.toString("utf8")
                : Array.isArray(raw)
                  ? Buffer.concat(raw).toString("utf8")
                  : Buffer.from(raw).toString("utf8"),
            ),
          );
          if (!frame.success || frame.data.command.type !== "ProviderOp") return;
          received.push(frame.data.command.op);
          ws.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: frame.data.commandId,
              accepted: true,
              result: reply,
            }),
          );
        });

        const frozen = await prepareForgeRemoteAuthority(db, a);
        if (!frozen) throw new Error("Missing bound Forge authority");
        const forge = await createForgeRoutingRuntimeClient(db, frozen);
        const pr = {
          id: "77",
          number: 1,
          state: "open",
          webUrl: `${left.repoUrl}/pull/1`,
          mergeable: true,
          targetBranch: "main",
          headBranch: "topic",
          headSha: "a".repeat(40),
          mergeCommitSha: null,
          mergedAt: null,
          headRepository: { id: "11", fullPath: "team/left" },
        };
        reply = { ok: true, value: pr };
        await expect(forge.getPullRequestTarget({ number: 1 })).resolves.toMatchObject(pr);
        expect(received).toEqual([
          { type: "getPullRequestTarget", expectedRepositoryId: "11", number: 1 },
        ]);
        const permission = (expectedRepositoryId: string) =>
          provider === "github"
            ? forge.getCollaboratorPermission({
                expectedRepositoryId,
                login: "reporter",
                userId: "42",
              })
            : forge.getMemberAccessLevel({ expectedRepositoryId, userId: "42" });
        await expect(permission("12")).rejects.toMatchObject({
          message: "repository_identity_mismatch",
        });
        expect(received).toHaveLength(1);
        const value =
          provider === "github" ? { permission: "write", userId: "42" } : { accessLevel: 30 };
        reply = { ok: true, value };
        await expect(permission("11")).resolves.toEqual(value);
        expect(received.at(-1)).toMatchObject({
          type: provider === "github" ? "getCollaboratorPermission" : "getMemberAccessLevel",
          expectedRepositoryId: "11",
          userId: "42",
        });
        const forgeCall = transport.mock.lastCall;
        const forgePolicy = forgeCall?.[6]?.policy;
        const forgeCommand = forgeCall?.[1];
        if (!forgePolicy || forgeCommand?.type !== "ProviderOp")
          throw new Error("Missing Forge dispatch descriptor");
        const forgeReplay = vi.fn();
        await expect(
          executeDispatchPolicy(
            { db, authority, command: { ...forgeCommand, repoUrl: right.repoUrl } },
            forgePolicy,
            forgeReplay,
          ),
        ).rejects.toMatchObject({ name: "CoverageChangedError" });
        expect(forgeReplay).not.toHaveBeenCalled();
        received.length = 0;
        reply = { ok: true, value: { id: "17" } };

        const callback = {
          route: "remote" as const,
          url: `https://control.test/api/webhooks/${projectId}/${a.remoteId}`,
        };
        const restore = { claimToken: crypto.randomUUID(), demandGeneration: 7, marker: null };
        const fence: RemoteHookRegistrationFence = {
          kind: "registration",
          target: pa.target,
          callback,
          attemptId: crypto.randomUUID(),
          expectedHookId: null,
          expectedInstalledGeneration: null,
          credentialWitness: pa.credentialWitness,
          restore,
        };
        await db.insert(projectHookReconciles).values({
          remoteId: a.remoteId,
          projectId,
          claimToken: restore.claimToken,
          demandGeneration: 8,
          claimUntil: sql`clock_timestamp() + interval '2 minutes'`,
        });
        await db.insert(projectWebhookRegistrations).values({
          id: fence.attemptId,
          projectId,
          remoteId: a.remoteId,
          forgeRepoId: "11",
          repoUrl: left.repoUrl,
          provider,
          callbackUrl: callback.url,
          state: "creating",
          credentialWitness: { ...fence.credentialWitness, restore },
        });
        const register = {
          type: "registerWebhook" as const,
          expectedRepositoryId: "11",
          webhookUrl: callback.url,
          secret: "token-secret",
          ...(provider === "gitlab"
            ? {
                registrationId: fence.attemptId,
                deferActivation: true,
                signingSecret: "signing-secret",
              }
            : {}),
        };
        await expect(
          remoteHookDispatch.send(db, { fence, operation: register }),
        ).rejects.toMatchObject({
          mutationUnsent: true,
        });
        await db
          .update(projectHookReconciles)
          .set({ demandGeneration: 7 })
          .where(eq(projectHookReconciles.remoteId, a.remoteId));
        await expect(
          remoteHookDispatch.send(db, {
            fence: { ...fence, restore: undefined },
            operation: register,
          }),
        ).rejects.toMatchObject({ mutationUnsent: true });
        await expect(
          remoteHookDispatch.send(db, {
            fence: { ...fence, target: pb.target },
            operation: { ...register, expectedRepositoryId: "12" },
          }),
        ).rejects.toMatchObject({ mutationUnsent: true });
        const userId = crypto.randomUUID();
        await db.insert(users).values({ id: userId, email: "actor@example.test", name: "actor" });
        await db.insert(members).values({
          id: userId,
          userId,
          organizationId: accountId,
          role: "admin",
          createdAt: new Date(),
        });
        const { lockRemoteSettings } = await import("@/server/git/remote-settings-lock");
        for (const change of ["actor", "version"]) {
          const { version } = await db.transaction((tx) =>
            lockRemoteSettings(tx, { accountId, projectId }),
          );
          transport.mockImplementationOnce(async (...args) => {
            if (change === "actor")
              await db.update(members).set({ role: "member" }).where(eq(members.id, userId));
            else
              await db
                .update(projectGitRemotes)
                .set({ updatedAt: new Date(1000) })
                .where(eq(projectGitRemotes.id, a.remoteId));
            return originalTransport(...args);
          });
          await expect(
            remoteHookDispatch.send(db, {
              fence: { ...fence, settings: { userId, memberId: userId, version } },
              operation: register,
            }),
          ).rejects.toMatchObject({ mutationUnsent: true });
          await db.update(members).set({ role: "admin" }).where(eq(members.id, userId));
          await db
            .update(projectWebhookRegistrations)
            .set({ providerDispatchLeaseUntil: null, providerDispatchStartedAt: null })
            .where(eq(projectWebhookRegistrations.id, fence.attemptId));
        }
        const relay = await socketOwnerTestReplicas(db, runtimeId);
        replicas = relay;
        await vi.waitFor(() => {
          expect(relay.caller.remote(runtimeId)?.connectionId).toBe(authority.connectionId);
        });
        // Exercise the real relay request parser and physical socket guard for
        // GitLab. GitHub traverses the same policy on the local socket.
        if (provider === "gitlab") {
          transport.mockImplementationOnce(
            (id, command, timeoutMs, session, commandId, before, dispatchFence) =>
              relay.caller.send({
                runtimeId: id,
                message: {
                  v: RUNTIME_PROTOCOL_VERSION,
                  kind: "command",
                  commandId: commandId ?? newWireCommandId(),
                  command,
                },
                timeoutMs: timeoutMs ?? 5_000,
                requiredCapabilities: [],
                authority: session,
                beforeDispatch: before,
                dispatchFence,
              }),
          );
        }
        const clock = fakeContentionClock();
        try {
          const assertRuntime = providerDispatch.assertProviderRuntime;
          using runtime = vi.spyOn(providerDispatch, "assertProviderRuntime");
          if (provider === "gitlab")
            runtime
              .mockImplementationOnce(assertRuntime)
              .mockRejectedValueOnce(new RowLockBusyError("provider dispatch runtime"));
          await expect(
            remoteHookDispatch.send(db, { fence, operation: register }),
          ).resolves.toEqual({
            id: "17",
          });
          expect(clock.sleep).toHaveBeenCalledTimes(provider === "gitlab" ? 1 : 0);
          expect(runtime).toHaveBeenCalledTimes(provider === "gitlab" ? 3 : 2);
        } finally {
          clock.restore();
        }
        expect(received).toEqual([register]);

        const call = transport.mock.lastCall;
        const policy = call?.[6]?.policy;
        const command = call?.[1];
        if (!policy || command?.type !== "ProviderOp")
          throw new Error("Missing dispatch descriptor");
        const replay = vi.fn();
        await expect(
          executeDispatchPolicy(
            {
              db,
              authority,
              command: {
                ...command,
                op: { ...register, webhookUrl: callback.url + "/other" },
              },
            },
            policy,
            replay,
          ),
        ).rejects.toMatchObject({ mutationUnsent: true });
        await expect(
          executeDispatchPolicy({ db, authority, command }, policy, replay),
        ).rejects.toMatchObject({
          name: "ProviderDispatchLeaseExpired",
        });
        await expect(
          relay.caller.send({
            runtimeId,
            authority,
            requiredCapabilities: [],
            timeoutMs: 5_000,
            message: {
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "command",
              commandId: newWireCommandId(),
              command,
            },
          }),
        ).rejects.toMatchObject({ name: "CommandNotDispatchedError" });
        expect(replay).not.toHaveBeenCalled();

        async function expectSingleFenceAttempt(
          fence: RemoteHookCleanupFence | RemoteHookRegistrationFence,
          operation: RemoteHookOperation,
        ) {
          const clock = fakeContentionClock();
          const frames = received.length;
          using runtime = vi
            .spyOn(providerDispatch, "assertProviderRuntime")
            .mockRejectedValueOnce(new RowLockBusyError("provider dispatch runtime"));
          try {
            await expect(remoteHookDispatch.send(db, { fence, operation })).rejects.toBeInstanceOf(
              UnsentDispatchContentionError,
            );
            expect(runtime).toHaveBeenCalledOnce();
            expect(clock.sleep).not.toHaveBeenCalled();
            await socketCheckpoint(ws);
            expect(received).toHaveLength(frames);
          } finally {
            clock.restore();
          }
        }

        const generation = crypto.randomUUID();
        const upgradeFence: RemoteHookRegistrationFence = {
          ...fence,
          attemptId: crypto.randomUUID(),
          expectedHookId: "17",
          expectedInstalledGeneration: generation,
          expectedEventsVersion: 1,
          restore: undefined,
        };
        await db
          .update(projectGitRemotes)
          .set({
            webhookId: "17",
            webhookInstalledGeneration: generation,
            webhookEventsVersion: 1,
            webhookRegistrarKind: pa.credentialWitness.kind,
            webhookIntegrationId: pat.id,
            webhookCallbackUrl: callback.url,
            webhookCredentialWitness: pa.credentialWitness,
            webhookSecret: encryptAppSecret(
              {
                table: "project_git_remotes",
                column: "webhook_secret_ciphertext",
                rowId: a.remoteId,
              },
              "token-secret",
            ),
          })
          .where(eq(projectGitRemotes.id, a.remoteId));
        await db.insert(projectWebhookRegistrations).values({
          id: upgradeFence.attemptId,
          projectId,
          remoteId: a.remoteId,
          forgeRepoId: "11",
          repoUrl: left.repoUrl,
          provider,
          callbackUrl: callback.url,
          state: "ready",
          purpose: "update",
          webhookId: "17",
          expectedWebhookId: "17",
          expectedInstalledGeneration: generation,
          credentialWitness: pa.credentialWitness,
          targetEventsVersion: 2,
        });
        await expectSingleFenceAttempt(upgradeFence, {
          type: "updateWebhookEvents",
          expectedRepositoryId: "11",
          webhookId: "17",
          webhookUrl: callback.url,
          secret: "token-secret",
        });
        await db
          .delete(projectWebhookRegistrations)
          .where(eq(projectWebhookRegistrations.id, upgradeFence.attemptId));
        await db
          .update(projectGitRemotes)
          .set({
            webhookId: null,
            webhookInstalledGeneration: null,
            webhookEventsVersion: 0,
            webhookRegistrarKind: null,
            webhookIntegrationId: null,
            webhookCallbackUrl: null,
            webhookCredentialWitness: null,
            webhookSecret: null,
          })
          .where(eq(projectGitRemotes.id, a.remoteId));

        const cleanup: RemoteHookCleanupFence = {
          kind: "cleanup",
          target: pb.target,
          credentialWitness: pb.credentialWitness,
          cleanupId: crypto.randomUUID(),
          claimToken: crypto.randomUUID(),
          deletionRequestId: null,
          callback: {
            route: "remote",
            url: `https://control.test/api/webhooks/${projectId}/${b.remoteId}`,
          },
        };
        if (provider === "gitlab") {
          const attemptId = crypto.randomUUID();
          await db.insert(projectWebhookRegistrations).values({
            id: attemptId,
            projectId,
            remoteId: b.remoteId,
            provider,
            repoUrl: right.repoUrl,
            forgeRepoId: "12",
            callbackUrl: cleanup.callback.url,
            credentialWitness: pb.credentialWitness,
            state: "unknown",
          });
          const service = createRemoteHookCleanup({
            dispatch: remoteHookDispatch,
            admission: remoteHookDelivery,
          });
          await expect(
            db.transaction((tx) => service.beginRetirement(tx, b)),
          ).resolves.toMatchObject({
            kind: "pending",
          });
          const job = createRemoteHookCleanupJob(db, service.worker);
          const [marker] = await job.claim(db, { limit: 1 });
          if (!marker?.row.claimToken) throw new Error("Missing transferred marker claim");
          expect(marker.row).toMatchObject({
            remoteId: b.remoteId,
            hookId: `registration:${attemptId}`,
            registrationId: attemptId,
            callbackUrl: cleanup.callback.url,
          });
          const find = {
            type: "findWebhookRegistration" as const,
            registrationId: attemptId,
            expectedRepositoryId: "12",
            webhookUrl: cleanup.callback.url,
          };
          const markerFence = {
            ...cleanup,
            cleanupId: marker.row.id,
            claimToken: marker.row.claimToken,
          };
          const otherCallback = callback.url;
          await expect(
            remoteHookDispatch.send(db, {
              fence: { ...markerFence, callback: { route: "remote", url: otherCallback } },
              operation: { ...find, webhookUrl: otherCallback },
            }),
          ).rejects.toMatchObject({ mutationUnsent: true });
          await expect(
            remoteHookDispatch.send(db, {
              fence: { ...markerFence, target: pa.target },
              operation: { ...find, expectedRepositoryId: "11" },
            }),
          ).rejects.toMatchObject({ mutationUnsent: true });

          reply = { ok: true, value: { id: "39" } };
          await job.complete(marker, await job.run(marker));
          expect(received).toEqual([register, find]);

          const [known] = await job.claim(db, { limit: 1 });
          if (!known) throw new Error("Missing recovered hook claim");
          expect(known.row).toMatchObject({
            remoteId: b.remoteId,
            hookId: "39",
            registrationId: null,
            callbackUrl: cleanup.callback.url,
          });
          expect(known.row.id).not.toBe(marker.row.id);
          reply = { ok: true, value: null };
          await job.complete(known, await job.run(known));
          expect(received).toEqual([
            register,
            find,
            {
              type: "deleteWebhook",
              webhookId: "39",
              expectedRepositoryId: "12",
              url: cleanup.callback.url,
            },
          ]);
          const [deleted] = await db
            .select()
            .from(projectHookCleanups)
            .where(eq(projectHookCleanups.id, known.row.id));
          expect(deleted?.outcome).toBe("deleted");
          expect(deleted?.completedAt).toBeInstanceOf(Date);
        } else {
          await db
            .update(projectGitRemotes)
            .set({ state: "retiring" })
            .where(
              and(eq(projectGitRemotes.id, b.remoteId), eq(projectGitRemotes.accountId, accountId)),
            );
        }
        const beforeClaimLoss = [...received];
        await db.insert(projectHookCleanups).values({
          id: cleanup.cleanupId,
          accountId,
          projectId,
          remoteProjectId: projectId,
          remoteId: b.remoteId,
          forgeRepoId: "12",
          repoUrl: right.repoUrl,
          provider,
          hookId: "17",
          callbackUrl: cleanup.callback.url,
          credentialWitness: cleanup.credentialWitness,
          claimToken: cleanup.claimToken,
          claimUntil: sql`clock_timestamp() + interval '2 minutes'`,
        });
        const del = {
          type: "deleteWebhook" as const,
          expectedRepositoryId: "12",
          webhookId: "17",
          webhookUrl: cleanup.callback.url,
        };
        transport.mockImplementationOnce(async (...args) => {
          await db
            .update(projectHookCleanups)
            .set({ claimToken: crypto.randomUUID() })
            .where(eq(projectHookCleanups.id, cleanup.cleanupId));
          return originalTransport(...args);
        });
        await expect(
          remoteHookDispatch.send(db, { fence: cleanup, operation: del }),
        ).rejects.toMatchObject({
          mutationUnsent: true,
        });
        await socketCheckpoint(ws);
        expect(received).toEqual(beforeClaimLoss);
        await db
          .update(projectHookCleanups)
          .set({
            claimToken: cleanup.claimToken,
            providerDispatchLeaseUntil: sql`clock_timestamp() - interval '1 second'`,
          })
          .where(eq(projectHookCleanups.id, cleanup.cleanupId));
        await db
          .update(accountIntegrations)
          .set({ accessRevision: 7 })
          .where(eq(accountIntegrations.id, pat.id));
        await expect(
          executeDispatchPolicy({ db, authority, command: forgeCommand }, forgePolicy, forgeReplay),
        ).rejects.toMatchObject({ name: "CoverageChangedError" });
        expect(forgeReplay).not.toHaveBeenCalled();
        await expect(
          remoteHookDispatch.send(db, { fence: cleanup, operation: del }),
        ).rejects.toMatchObject({ name: "CoverageChangedError" });
        expect(received).toEqual(beforeClaimLoss);
        await db
          .update(accountIntegrations)
          .set({ accessRevision: cleanup.credentialWitness.accessRevision })
          .where(eq(accountIntegrations.id, pat.id));
        await expectSingleFenceAttempt(cleanup, del);
        await db
          .update(projectHookCleanups)
          .set({ providerDispatchLeaseUntil: sql`clock_timestamp() - interval '1 second'` })
          .where(eq(projectHookCleanups.id, cleanup.cleanupId));
        reply = {
          ok: false,
          error: { class: "invalid", message: HOOK_CALLBACK_MISMATCH, unsent: true },
        };
        await expect(
          remoteHookDispatch.send(db, { fence: cleanup, operation: del }),
        ).rejects.toMatchObject({
          errorClass: "invalid",
          message: HOOK_CALLBACK_MISMATCH,
          mutationUnsent: true,
        });
        expect(received.at(-1)).toEqual({
          type: "deleteWebhook",
          webhookId: "17",
          url: cleanup.callback.url,
          expectedRepositoryId: "12",
        });
        const [renewed] = await db
          .select({ witness: projectHookCleanups.credentialWitness })
          .from(projectHookCleanups)
          .where(eq(projectHookCleanups.id, cleanup.cleanupId));
        expect(renewed?.witness).toMatchObject({
          integrationId: pat.id,
          accessRevision: cleanup.credentialWitness.accessRevision,
        });
        if (provider === "gitlab" && renewed?.witness) {
          let deletionClaim = crypto.randomUUID();
          const service = createRemoteHookCleanup({
            dispatch: remoteHookDispatch,
            admission: remoteHookDelivery,
          });
          const pass = () =>
            service.teardownForDeletion(db, {
              accountId,
              projectId,
              requestId: projectId,
              deletionClaim,
            });
          await db
            .update(projectWebhookRegistrations)
            .set({ state: "retired" })
            .where(eq(projectWebhookRegistrations.id, fence.attemptId));

          const long = sql`clock_timestamp()+interval '3 minutes'`,
            short = sql`clock_timestamp()+interval '2 seconds'`;
          const { requestHardDeletion } = await import("@/server/engine/hard-deletion");
          const criteria = eq(projectHookCleanups.id, cleanup.cleanupId);
          const expired = sql`clock_timestamp()-interval '1 second'`;
          const job = createRemoteHookCleanupJob(db, service.worker);
          await db.transaction(async (tx) => {
            await lockAccountDeletionAuthority(tx, accountId);
            await service.recordTarget(tx, {
              target: pb.target,
              callback: cleanup.callback,
              credentialWitness: cleanup.credentialWitness,
              hookId: "19",
              installedGeneration: null,
            });
          });
          const [late] = await job.claim(db, { limit: 1 });
          if (!late) throw new Error("Missing delayed cleanup");
          reply = { ok: true, value: null };
          const success = await job.run(late);
          expect(received.at(-1)).toMatchObject({ type: "deleteWebhook", webhookId: "19" });
          const beforeRetirement = [...received];
          const credentialWitness = renewed.witness;
          await db.transaction(async (tx) => {
            await lockAccountDeletionAuthority(tx, accountId);
            await service.recordTarget(tx, {
              target: pb.target,
              callback: cleanup.callback,
              credentialWitness,
              hookId: "18",
              installedGeneration: null,
            });
          });
          const [ordinary] = await job.claim(db, { limit: 1 });
          if (!ordinary) throw new Error("Missing ordinary retirement claim");
          expect(ordinary.row.hookId).toBe("18");
          transport.mockImplementationOnce(async (...args) => {
            await requestHardDeletion(
              db,
              {
                target: { kind: "project", accountId, projectId },
                actorUserId: userId,
                forceAbandonSlackCanvases: false,
                forceAbandonSlackTokens: false,
              },
              deletionClaim,
            );
            return originalTransport(...args);
          });
          const refusal = await job.run(ordinary);
          expect(refusal).toMatchObject({ deleteUnsent: true });
          await job.complete(ordinary, refusal);
          await socketCheckpoint(ws);
          expect(received).toEqual(beforeRetirement);
          const retiring = eq(projectHookCleanups.id, ordinary.row.id);
          const [released] = await db.select().from(projectHookCleanups).where(retiring);
          expect(released).toMatchObject({
            deletionRequestId: null,
            claimToken: null,
            claimUntil: null,
            outcome: null,
            completedAt: null,
            retryAttempts: 0,
          });
          expect(released?.providerDispatchLeaseUntil).toBeInstanceOf(Date);
          expect(released?.retryNotBefore).toBeInstanceOf(Date);
          const delayed = eq(projectHookCleanups.id, late.row.id);
          await db
            .update(projectHookCleanups)
            .set({
              claimUntil: expired,
              providerDispatchLeaseUntil: sql`clock_timestamp()+interval '1 minute'`,
            })
            .where(delayed);
          await pass();
          expect((await db.select().from(projectHookCleanups).where(delayed))[0]).toMatchObject({
            credentialWitness: renewed.witness,
            deletionRequestId: projectId,
            claimToken: late.row.claimToken,
          });
          await db
            .update(projectHookCleanups)
            .set({ providerDispatchLeaseUntil: expired })
            .where(delayed);
          await job.complete(late, success);
          expect((await db.select().from(projectHookCleanups).where(delayed))[0]?.outcome).toBe(
            "deleted",
          );
          await db
            .update(projectHookCleanups)
            .set({ providerDispatchLeaseUntil: expired, retryNotBefore: null })
            .where(retiring);
          reply = { ok: true, value: null };
          {
            // Restart after claim commit, before the next socket reservation.
            using attempt = vi.spyOn(remoteHookDispatch, "send");
            let snapshot;
            attempt.mockImplementationOnce(async () => {
              [snapshot] = await db.select().from(projectHookCleanups).where(retiring);
              await db.update(projectHookCleanups).set({ claimUntil: expired }).where(retiring);
              await pass();
              throw new Error("Interrupted before reservation");
            });
            await pass();
            expect(snapshot).toMatchObject({
              providerDispatchStartedAt: null,
              providerDispatchLeaseUntil: expect.any(Date) as Date,
            });
          }
          expect(received).toHaveLength(beforeRetirement.length + 1);
          expect(received.at(-1)).toMatchObject({ type: "deleteWebhook", webhookId: "18" });
          expect((await db.select().from(projectHookCleanups).where(retiring))[0]).toMatchObject({
            deletionRequestId: projectId,
            outcome: "deleted",
          });
          const before = [...received];
          await db
            .update(projectHookCleanups)
            .set({ claimToken: null, claimUntil: null })
            .where(criteria);
          const freshBudget = async () => {
            deletionClaim = crypto.randomUUID();
            await db
              .update(hardDeletionRequests)
              .set({ claimToken: deletionClaim, claimUntil: long })
              .where(eq(hardDeletionRequests.id, projectId));
            await db
              .update(projectHookCleanups)
              .set({
                retryNotBefore: null,
                providerDispatchLeaseUntil: sql`clock_timestamp()-interval '1 second'`,
              })
              .where(criteria);
          };
          for (const budget of [short, expired])
            for (const parent of [true, false]) {
              await freshBudget();
              const count = transport.mock.calls.length;
              transport.mockImplementationOnce(async (...args) => {
                if (parent)
                  await db
                    .update(hardDeletionRequests)
                    .set({ claimUntil: budget })
                    .where(eq(hardDeletionRequests.id, projectId));
                else
                  await db
                    .update(projectHookCleanups)
                    .set({ claimUntil: budget })
                    .where(eq(projectHookCleanups.id, cleanup.cleanupId));
                return originalTransport(...args);
              });
              await expect(pass()).resolves.toMatchObject({ settled: false });
              expect(transport.mock.calls).toHaveLength(count + 1);
              await socketCheckpoint(ws);
              expect(received).toEqual(before);
              const [deferred] = await db.select().from(projectHookCleanups).where(criteria);
              expect(deferred).toMatchObject({
                claimToken: null,
                claimUntil: null,
                completedAt: null,
                outcome: null,
              });
              expect(deferred?.providerDispatchStartedAt).toBeInstanceOf(Date);
              expect(deferred?.retryNotBefore).toBeInstanceOf(Date);
              const [request] = await db
                .select()
                .from(hardDeletionRequests)
                .where(eq(hardDeletionRequests.id, projectId));
              expect(request?.claimToken).toBe(deletionClaim);
              if (parent && budget === expired)
                expect(request?.claimUntil?.getTime()).toBeLessThan(Date.now());
              expect(deferred?.retryLastError).not.toBe("deletion_dispatch_unknown");
            }
          await db.update(members).set({ role: "owner" }).where(eq(members.id, userId));
          for (const kind of ["project", "account"] as const) {
            await freshBudget();
            const nextToken = crypto.randomUUID();
            const target =
              kind === "project" ? { kind, accountId, projectId } : { kind, accountId };
            const requestId = kind === "project" ? projectId : accountId;
            transport.mockImplementationOnce(async (...args) => {
              if (kind === "project")
                await db
                  .update(hardDeletionRequests)
                  .set({ blockedReason: "failed", claimUntil: expired })
                  .where(eq(hardDeletionRequests.id, projectId));
              await requestHardDeletion(
                db,
                {
                  target,
                  actorUserId: userId,
                  forceAbandonSlackCanvases: false,
                  forceAbandonSlackTokens: false,
                },
                nextToken,
              );
              return originalTransport(...args);
            });
            await expect(pass()).resolves.toMatchObject({ settled: false });
            await socketCheckpoint(ws);
            expect(received).toEqual(before);
            const [next] = await db
              .select()
              .from(hardDeletionRequests)
              .where(eq(hardDeletionRequests.id, requestId));
            expect(next?.claimToken).toBe(nextToken);
            const [unsent] = await db.select().from(projectHookCleanups).where(criteria);
            expect(unsent).toMatchObject({
              deletionRequestId: projectId,
              claimToken: null,
              completedAt: null,
              outcome: null,
            });
            if (kind === "account") {
              await db
                .update(hardDeletionRequests)
                .set({ claimUntil: expired })
                .where(eq(hardDeletionRequests.id, projectId));
              await db
                .update(projectHookCleanups)
                .set({ providerDispatchLeaseUntil: expired, retryNotBefore: null })
                .where(criteria);
              reply = { ok: true, value: null };
              await service.teardownForDeletion(db, {
                accountId,
                projectId,
                requestId,
                deletionClaim: nextToken,
              });
              expect(received).toHaveLength(before.length + 1);
              expect(
                (await db.select().from(projectHookCleanups).where(criteria))[0],
              ).toMatchObject({ deletionRequestId: accountId, outcome: "deleted" });
            }
          }
        }

        if (provider === "github") {
          const appId = crypto.randomUUID();
          const appCoverage = [{ repoId: "11", fullName: "team/left", key: "team/left" }];
          await db.insert(accountIntegrations).values({
            id: appId,
            accountId,
            provider: "github_app",
            externalId: "424242",
            displayName: "Hooks App",
            accessMode: "all_projects",
            coverage: appCoverage,
            config: {
              targetLogin: "team",
              targetType: "Organization",
              repositorySelection: "all",
              boundByUserId: null,
              suspendedAt: null,
              coverageSyncedAt: null,
              capabilities: {
                checkedAt: new Date().toISOString(),
                events: null,
                appPermissions: null,
                permissions: { contents: "write", workflows: "write", metadata: "read" },
              },
            },
          });
          expect(await remoteHasAppDelivery(db, a)).toBe(true);
          const installed = {
            webhookId: "17",
            webhookCallbackUrl: callback.url,
            webhookInstalledGeneration: crypto.randomUUID(),
            webhookSecret: "sealed",
            webhookRegistrarKind: pa.credentialWitness.kind,
            webhookIntegrationId: pat.id,
            webhookCredentialWitness: pa.credentialWitness,
          };
          await db
            .update(projectGitRemotes)
            .set({ ...installed, webhookCutoverIntegrationId: appId })
            .where(eq(projectGitRemotes.id, a.remoteId));
          const cleanupId = crypto.randomUUID();
          await db.insert(projectHookCleanups).values({
            id: cleanupId,
            accountId,
            projectId,
            remoteProjectId: projectId,
            remoteId: a.remoteId,
            forgeRepoId: "11",
            repoUrl: left.repoUrl,
            provider,
            hookId: installed.webhookId,
            callbackUrl: installed.webhookCallbackUrl,
            installedGeneration: installed.webhookInstalledGeneration,
            credentialWitness: pa.credentialWitness,
            dueAt: sql`clock_timestamp() - interval '1 second'`,
          });
          const service = createRemoteHookCleanup({
            dispatch: remoteHookDispatch,
            admission: remoteHookDelivery,
          });
          const jobs = createRemoteHookCleanupJob(db, service.worker);
          const [first] = await jobs.claim(db, { limit: 1 });
          if (!first) throw new Error("Missing App cleanup claim");
          const originalGate = hookFailure.gateRemoteHookFailure;
          const gate = vi.spyOn(hookFailure, "gateRemoteHookFailure");
          gate.mockImplementationOnce(async (connection, input) => {
            // The real dispatch preparation succeeded while the App covered
            // this repository. Remove coverage before the lease reservation.
            await db
              .update(accountIntegrations)
              .set({ coverage: [] })
              .where(eq(accountIntegrations.id, appId));
            return originalGate(connection, input);
          });
          const beforeLoss = [...received];
          try {
            const outcome = await jobs.run(first);
            expect(gate).toHaveBeenCalledOnce();
            expect(outcome).toMatchObject({ preserveRetry: true });
            await jobs.complete(first, outcome);
          } finally {
            gate.mockRestore();
          }
          const [pending] = await db
            .select()
            .from(projectHookCleanups)
            .where(eq(projectHookCleanups.id, cleanupId));
          expect(pending).toMatchObject({
            completedAt: null,
            providerDispatchStartedAt: null,
            claimToken: null,
            retryAttempts: 0,
          });
          await db
            .update(projectHookCleanups)
            .set({ dueAt: sql`clock_timestamp() - interval '1 second'` })
            .where(eq(projectHookCleanups.id, cleanupId));
          const [next] = await jobs.claim(db, { limit: 1 });
          if (!next) throw new Error("Missing App cleanup retry");
          await jobs.complete(next, await jobs.run(next));
          const [cancelled] = await db
            .select()
            .from(projectHookCleanups)
            .where(eq(projectHookCleanups.id, cleanupId));
          expect(cancelled?.outcome).toBe("cancelled");
          const [retained] = await db
            .select()
            .from(projectGitRemotes)
            .where(eq(projectGitRemotes.id, a.remoteId));
          expect(retained).toMatchObject({ ...installed, webhookCutoverIntegrationId: null });
          await socketCheckpoint(ws);
          expect(received).toEqual(beforeLoss);

          await db
            .update(accountIntegrations)
            .set({ coverage: appCoverage })
            .where(eq(accountIntegrations.id, appId));
          await db
            .update(projectGitRemotes)
            .set({ webhookCutoverIntegrationId: appId })
            .where(eq(projectGitRemotes.id, a.remoteId));
          await db.transaction(async (tx) => {
            await lockAccountDeletionAuthority(tx, accountId);
            await service.recordTarget(tx, {
              target: pa.target,
              hookId: installed.webhookId,
              callback,
              installedGeneration: installed.webhookInstalledGeneration,
              credentialWitness: pa.credentialWitness,
            });
          });
          const [reserved] = await jobs.claim(db, { limit: 1 });
          if (!reserved) throw new Error("Missing rearmed App cleanup");
          transport.mockImplementationOnce(async (...args) => {
            // After a durable reservation, the cutoff must retain possible
            // send ownership rather than assume that the hook still exists.
            await db
              .update(accountIntegrations)
              .set({ coverage: [] })
              .where(eq(accountIntegrations.id, appId));
            return originalTransport(...args);
          });
          reply = { ok: true, value: null };
          await jobs.complete(reserved, await jobs.run(reserved));
          await socketCheckpoint(ws);
          expect(received).toEqual([
            ...beforeLoss,
            {
              type: "deleteWebhook",
              webhookId: installed.webhookId,
              expectedRepositoryId: "11",
              url: callback.url,
            },
          ]);
          const [drained] = await db
            .select()
            .from(projectHookCleanups)
            .where(eq(projectHookCleanups.id, cleanupId));
          expect(drained?.outcome).toBe("deleted");
          expect(drained?.providerDispatchStartedAt).toBeInstanceOf(Date);

          // Expire the original claim after reservation but before socket policy replay.
          await db.transaction(async (tx) => {
            await lockAccountDeletionAuthority(tx, accountId);
            await service.recordTarget(tx, {
              target: pb.target,
              hookId: "18",
              callback: cleanup.callback,
              installedGeneration: null,
              credentialWitness: cleanup.credentialWitness,
            });
          });
          const [attempt] = await jobs.claim(db, { limit: 1 });
          if (!attempt) throw Error("Missing retirement reservation");
          const target = eq(projectHookCleanups.id, attempt.row.id);
          const expired = sql`clock_timestamp()-interval '1 second'`;
          const before = [...received];
          transport.mockImplementationOnce(async (...args) => {
            await db.update(projectHookCleanups).set({ claimUntil: expired }).where(target);
            return originalTransport(...args);
          });
          const refusal = await jobs.run(attempt);
          expect(refusal).toMatchObject({ deleteUnsent: true });
          await jobs.complete(attempt, refusal);
          await socketCheckpoint(ws);
          expect(received).toEqual(before);
          const [history] = await db.select().from(projectHookCleanups).where(target);
          expect(history?.providerDispatchStartedAt).toBeInstanceOf(Date);
          expect(history?.retryNotBefore).toBeInstanceOf(Date);
          expect(history?.claimToken).toBeNull();
          await db
            .update(projectHookCleanups)
            .set({ providerDispatchLeaseUntil: expired, dueAt: expired, retryNotBefore: expired })
            .where(target);
          const [retry] = await jobs.claim(db, { limit: 1 });
          if (!retry) throw Error("Missing certified retry");
          expect(retry.row).toMatchObject({ id: attempt.row.id, providerDispatchStartedAt: null });
          await jobs.complete(retry, await jobs.run(retry));
          expect(received).toEqual([
            ...before,
            expect.objectContaining({ type: "deleteWebhook", webhookId: "18" }),
          ]);
          expect((await db.select().from(projectHookCleanups).where(target))[0]?.outcome).toBe(
            "deleted",
          );
        }
      } finally {
        transport.mockRestore();
        await replicas?.close();
        await server.close();
        await destroyTestDatabase(pglite);
      }
    },
  );
});
