import { z } from "zod";

/** Factual provider actor, preserved through preparation, staging and activation. */
export const integrationActorSchema = z.strictObject({
  providerUserId: z.string(),
  uncUserId: z.string().optional(),
  isBot: z.boolean(),
  machine: z.boolean(),
  botPrincipal: z.strictObject({ userId: z.string() }).optional(),
});
