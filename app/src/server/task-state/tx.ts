import type { AppDb } from "@/server/db/client";

/** The transaction handle shared by the task-state persistence modules. */
export type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
