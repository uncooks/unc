import { isDeepStrictEqual } from "node:util";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { GitProviderError } from "@/server/git/errors";
import { readForgeItemResultSchema } from "@/server/git/forge-schemas";
import type { ChannelReadInput, ChannelReadOperation } from "../routing/registry";
import { forgeRemoteRef, revalidateForgeRemoteAuthority } from "./remote-authority";
import { createRemoteProvider } from "@/server/git/remote-credentials";
import { forgeRemoteAuthoritySchema } from "./contracts";
import { forgeChannelReadCoordinates as coordinates } from "./channel-read-authority";
import type { ConfidentialForgeChannel } from "./channel-read-schema";
import { forgeItemLinks } from "./items";
import { projectForgeChannelConversation } from "./item-read-projection";
import type { ForgeClientFactory } from "./runtime-client";

/** Frozen authority is rechecked on both sides of transaction-free provider I/O. */
export function createForgeChannelRead(
  clientFactory: (
    db: Parameters<ForgeClientFactory>[0],
    frozen: Parameters<ForgeClientFactory>[1],
    options?: NonNullable<Parameters<ForgeClientFactory>[2]> & {
      confidentialChannel?: ConfidentialForgeChannel;
    },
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
  function allowed(input: ChannelReadInput, confidential: boolean) {
    return (
      !confidential ||
      (input.channel.provider === "gitlab" &&
        input.channel.privacy === "private" &&
        (input.kind === "agent" || (!!input.userId && input.sourceChannelId === input.channel.id)))
    );
  }
  return {
    async prepare(tx, input) {
      const c = coordinates(input);
      if (
        !c ||
        !allowed(input, c.confidential) ||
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
        !allowed(input, c.confidential) ||
        !isDeepStrictEqual(c.authority, frozen.data) ||
        !(await revalidateForgeRemoteAuthority(tx, frozen.data, { activation: "epoch" }))
      )
        return { refused: "channel_read_unauthorized" };
      return { ok: true };
    },
    async read(db, input, witness, signal) {
      const c = coordinates(input),
        frozen = forgeRemoteAuthoritySchema.parse(witness);
      if (!c || !allowed(input, c.confidential) || !isDeepStrictEqual(c.authority, frozen))
        throw new Error("channel_read_unauthorized");
      try {
        const client = await clientFactory(db, frozen, {
          projectId: input.projectId,
          signal,
          confidentialChannel: c.confidential
            ? {
                channelId: input.channel.id,
                taskId: input.taskId,
                targetKind: c.targetKind,
                number: c.number,
              }
            : undefined,
        });
        const allowConfidential = c.confidential;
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
          result.item.confidential !== c.confidential
        )
          throw new McpToolError("channel_read_unauthorized");
        return result;
      } catch (error) {
        if (
          error instanceof CoverageChangedError ||
          (error instanceof GitProviderError &&
            ["not_found", "forbidden", "unauthorized"].includes(error.errorClass ?? ""))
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
