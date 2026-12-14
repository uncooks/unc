import * as z from "zod";

export const memoryKindDescriptionSchema = z.string().min(1).max(500);
