import { isDeepStrictEqual } from "node:util";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { GitProviderError } from "@/server/git/errors";
import { readForgeItemResultSchema } from "@/server/git/forge-schemas";
import type { ChannelReadInput, ChannelReadOperation } from "../routing/registry";
import { forgeChannelRevisions } from "./authority";
import { forgeRemoteRef, revalidateForgeRemoteAuthority } from "./remote-authority";
import { createRemoteProvider } from "@/server/git/remote-credentials";
import {
  forgeConnectionKey,
  forgeRemoteCoordinatesSchema,
  forgeRemoteAuthoritySchema,
} from "./contracts";
import { forgeItemLinks } from "./items";
import { projectForgeChannelConversation } from "./item-read-projection";
import type { ForgeClientFactory } from "./runtime-client";

function coordinates(input: ChannelReadInput) {
  const parsed = forgeRemoteCoordinatesSchema.safeParse(input.channel.coordinates);
  if (!parsed.success) return null;
  const c = parsed.data,
    frozen = c.authority;
  const revisions = forgeChannelRevisions(frozen);
  return frozen.accountId === input.accountId &&
    frozen.provider === input.channel.provider &&
    frozen.anchor.projectId === input.projectId &&
    c.host === frozen.repository.host &&
    c.repoId === frozen.repository.id &&
    c.repoPath === frozen.repository.fullPath &&
    c.connectionKey === forgeConnectionKey(frozen.provider, frozen.config) &&
    input.channel.kind === (c.targetKind === "issue" ? "issue_comment" : "pr_comment") &&
    input.channel.accessRevision === revisions.accessRevision &&
    input.channel.bindingRevision === revisions.bindingRevision
    ? c
    : null;
}

/** Frozen authority is rechecked on both sides of transaction-free provider I/O. */
export function createForgeChannelRead(
  clientFactory: (
    ...args: Parameters<ForgeClientFactory>
  ) =>
    | Pick<Awaited<ReturnType<ForgeClientFactory>>, "readForgeItem">
    | Promise<Pick<Awaited<ReturnType<ForgeClientFactory>>, "readForgeItem">> = (
    db,
    frozen,
    options,
  ) => {
    const authority = forgeRemoteAuthoritySchema.parse(frozen);
    return createRemoteProvider(db, forgeRemoteRef(authority), authority.anchor, {
      ...options,
      branchIndependent: true,
    });
  },
): ChannelReadOperation {
  return {
    async prepare(tx, input) {
      const c = coordinates(input);
      if (
        !c ||
        c.confidential ||
        !(await revalidateForgeRemoteAuthority(tx, c.authority, { activation: "epoch" }))
      )
        return { refused: "channel_read_unauthorized" };
      return { witness: c.authority };
    },
    async verify(tx, input, witness) {
      const c = coordinates(input),
        frozen = forgeRemoteAuthoritySchema.safeParse(witness);
      if (
        !c ||
        !frozen.success ||
        !isDeepStrictEqual(c.authority, frozen.data) ||
        !(await revalidateForgeRemoteAuthority(tx, frozen.data, { activation: "epoch" }))
      )
        return { refused: "channel_read_unauthorized" };
      return { ok: true };
    },
    async read(db, input, witness, signal) {
      const c = coordinates(input),
        frozen = forgeRemoteAuthoritySchema.parse(witness);
      if (!c || !isDeepStrictEqual(c.authority, frozen))
        throw new Error("channel_read_unauthorized");
      const client = await clientFactory(db, frozen, {
        projectId: input.projectId,
        signal,
      });
      try {
        const allowConfidential = false;
        const { targetKind, number } = c;
        const result = readForgeItemResultSchema.parse(
          await client.readForgeItem(
            { targetKind, number, includeConversation: true, allowConfidential },
            { signal },
          ),
        );
        if (
          result.item.targetKind !== targetKind ||
          result.item.number !== number ||
          result.item.confidential !== c.confidential ||
          (result.item.confidential && !allowConfidential)
        )
          throw new McpToolError("channel_read_unauthorized");
        return result;
      } catch (error) {
        if (
          error instanceof GitProviderError &&
          ["not_found", "forbidden", "unauthorized"].includes(error.errorClass ?? "")
        )
          throw new McpToolError("channel_read_unauthorized");
        throw error;
      }
    },
    async project(tx, input, raw) {
      const c = coordinates(input);
      if (!c) throw new Error("channel_read_unauthorized");
      return projectForgeChannelConversation(
        tx,
        c.authority,
        readForgeItemResultSchema.parse(raw),
        {
          channelId: input.channel.id,
          ...forgeItemLinks(c.authority, c),
        },
      );
    },
  };
}
