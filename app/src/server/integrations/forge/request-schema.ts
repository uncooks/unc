import { z } from "zod";

export const requestSchema = z.strictObject({
  taskId: z.string(),
  remoteId: z.string(),
  projectId: z.string(),
  repoId: z.string(),
  sha: z.string().regex(/^[a-f0-9]{40}$/),
  number: z.number().int().positive(),
  requestId: z.string().min(1),
  url: z.url(),
  branch: z.string().min(1),
  base: z.string().min(1),
  artifactId: z.string().nullable(),
  designationId: z.string().nullable(),
});
export type RequestProof = z.infer<typeof requestSchema>;
export const requestFenceSchema = z.strictObject({
  request: requestSchema,
  deliveryId: z.uuid(),
  token: z.string(),
});
export type RequestFence = z.infer<typeof requestFenceSchema>;
