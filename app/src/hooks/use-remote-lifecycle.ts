"use client";
import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { trpc } from "@/components/providers";
import { readAuthoritative } from "@/lib/authoritative-read";
import type { RemoteOwner } from "@/lib/project-remote-writes";
import { useCutoverFence, useFormActions, isMissingProcedure } from "./use-remote-surfaces";

export type Attachment = RemoteOwner & { remoteId: string };
export function sameSnapshot(a: object, b: object) {
  return JSON.stringify(a) === JSON.stringify(b);
}
export function useLifecycleReads(target: Attachment) {
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const api = utils.projectRemotes;
  return {
    hook: () =>
      readAuthoritative({
        queryClient,
        queryKey: getQueryKey(trpc.projectRemotes.hookStatus, target, "query"),
        read: () => utils.client.projectRemotes.hookStatus.query(target),
        join: () => api.hookStatus.fetch(target, { staleTime: 0 }),
        publish: (value) => {
          api.hookStatus.setData(target, value);
        },
        same: sameSnapshot,
      }),
    forge: () =>
      readAuthoritative({
        queryClient,
        queryKey: getQueryKey(trpc.projectRemotes.forgeAutomation, target, "query"),
        read: () => utils.client.projectRemotes.forgeAutomation.query(target),
        join: () => api.forgeAutomation.fetch(target, { staleTime: 0 }),
        publish: (value) => {
          api.forgeAutomation.setData(target, value);
        },
        same: sameSnapshot,
      }),
  };
}

/** A check never replays the write, including after a lost acknowledgement. */
export function useLifecycleAction(
  group: "hooks" | "forge",
  refresh: () => Promise<void>,
  retirementCurrent?: () => boolean,
) {
  const fence = useCutoverFence(group, true, !!retirementCurrent);
  const actions = useFormActions();
  const utils = trpc.useUtils();
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [message, setMessage] = useState("");
  async function run(verified?: () => Promise<boolean>, write?: () => Promise<string>) {
    if (busy.current || (write && failed)) return false;
    busy.current = true;
    setPending(true);
    setMessage("");
    const active = actions.begin();
    const current = () => active() && (!retirementCurrent || retirementCurrent());
    let sent = false,
      confirmed = false;
    try {
      if (verified && write) {
        if (!(await verified())) throw new Error("Changed");
        await fence.ensure(current);
        if (!current()) return false;
        sent = true;
        const outcome = await write();
        confirmed = true;
        if (current()) setMessage(outcome);
      }
    } catch (error) {
      if (isMissingProcedure(error)) void utils.remoteCutover.surfaces.invalidate();
      if (current())
        setMessage(
          sent
            ? "Change not confirmed. Check current settings and your access."
            : "Settings changed or could not be verified. Review the current settings.",
        );
    } finally {
      try {
        await refresh();
        setFailed(false);
      } catch (error) {
        if (isMissingProcedure(error)) void utils.remoteCutover.surfaces.invalidate();
        setFailed(true);
        confirmed = false;
      }
      busy.current = false;
      setPending(false);
    }
    return confirmed && current();
  }
  return { run, pending, failed, message, stale: fence.stale };
}
