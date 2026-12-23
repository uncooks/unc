import type { AppDb } from "@/server/db/client";
import type { CollaboratorPermission, MemberAccessLevel } from "@/server/git/provider-types";
import type { ForgeRoutingAuthority, ForgeRuntimeOperations } from "./contracts";

export interface ForgeRoutingClient {
  getCommentTarget?(
    input: ForgeRuntimeOperations["getCommentTarget"]["input"],
  ): Promise<ForgeRuntimeOperations["getCommentTarget"]["result"]>;
  getPullRequestTarget(
    input: ForgeRuntimeOperations["getPullRequestTarget"]["input"],
  ): Promise<ForgeRuntimeOperations["getPullRequestTarget"]["result"]>;
  resolveTagCommit(
    input: ForgeRuntimeOperations["resolveTagCommit"]["input"],
  ): Promise<ForgeRuntimeOperations["resolveTagCommit"]["result"]>;
  listOpenPullRequestsByHead(
    input: ForgeRuntimeOperations["listOpenPullRequestsByHead"]["input"],
  ): Promise<ForgeRuntimeOperations["listOpenPullRequestsByHead"]["result"]>;
  getCollaboratorPermission(input: {
    expectedRepositoryId: string;
    login: string;
    userId: string;
  }): Promise<CollaboratorPermission>;
  getMemberAccessLevel(input: {
    userId: string;
    expectedRepositoryId: string;
  }): Promise<MemberAccessLevel>;
}
export type ForgeRoutingClientFactory = (
  db: AppDb,
  frozen: ForgeRoutingAuthority,
  options?: { projectId?: string; signal?: AbortSignal; startRead?: true },
) => Promise<ForgeRoutingClient>;
