import { z } from "zod";
import { MAX_PG_INTEGER } from "@/lib/pg-limits";

/** Max 200 chars, at least 1 char — shared by tRPC and MCP tools. */
export const taskTitleSchema = z.string().min(1).max(200);

/** Max 65535 chars, at least 1 char — shared by tRPC and MCP tools. */
export const taskContentSchema = z.string().min(1).max(65535);

/** An empty setup edit clears the existing content. */
export const taskUpdateContentSchema = z.string().max(65535);

/**
 * `tasks.number` is a Postgres `integer`, so it inherits the column ceiling —
 * see [MAX_PG_INTEGER](./pg-limits.ts) for why an unbounded value raises rather
 * than matching no rows. Every boundary that turns user-supplied text into a
 * task number (the tRPC input, the pretty-URL segment, the client route param)
 * clamps here.
 */
export const MAX_TASK_NUMBER = MAX_PG_INTEGER;

/** Positive, within the DB column's range — shared by every task-number input. */
export const taskNumberSchema = z.number().int().positive().max(MAX_TASK_NUMBER);
