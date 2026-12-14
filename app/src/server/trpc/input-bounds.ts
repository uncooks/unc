import { z } from "zod";

/** Ids one reorder, membership or access list may name in a request. */
export const MAX_INPUT_IDS = 1000;

/** Agent overrides one workflow, task (including child policy), or loop may name. */
export const MAX_AGENT_OVERRIDES = 100;

/** Documents one task create, edit or message may attach. */
export const MAX_DOCUMENT_REFS = 100;

export const documentRefsInputSchema = z.array(z.string().min(1)).max(MAX_DOCUMENT_REFS);
