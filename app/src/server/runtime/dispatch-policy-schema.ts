import { z } from "zod";
import { replicaValueSchema } from "@/server/replica/transport";

/** Wire schema shared by runtime dispatch and replica command envelopes. */
export const dispatchPolicySchema = z.object({ kind: z.string().min(1), args: replicaValueSchema });
export type DispatchPolicy = z.infer<typeof dispatchPolicySchema>;
