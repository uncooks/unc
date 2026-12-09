import { z } from "zod";
import { isPrivateUncoverRef, type UncoverToolMetadata } from "@/lib/uncover-types";

const refFields = z.object({
  board: z.string().optional().catch(undefined),
  ref: z.string().optional().catch(undefined),
  hub_ref: z.string().optional().catch(undefined),
  topic_ref: z.string().optional().catch(undefined),
  distinct_from: z.array(z.string().optional().catch(undefined)).optional().catch(undefined),
});

export function hasPrivateUncoverArgs(args: object): boolean {
  const { data } = refFields.safeParse(args);
  return (
    data !== undefined &&
    (data.board === "security" ||
      [data.ref, data.hub_ref, data.topic_ref, ...(data.distinct_from ?? [])].some(
        (ref) => ref !== undefined && isPrivateUncoverRef(ref),
      ))
  );
}

export function redactUncoverArgs(args: string, uncover?: UncoverToolMetadata): string {
  if (
    uncover?.private ||
    (uncover &&
      uncover.op !== "search" &&
      uncover.op !== "read" &&
      (uncover.outcome === "rejected" || uncover.outcome === "failed"))
  )
    return "{}";
  try {
    const parsed = refFields.safeParse(JSON.parse(args));
    return parsed.success && hasPrivateUncoverArgs(parsed.data) ? "{}" : args;
  } catch {
    return "{}";
  }
}
