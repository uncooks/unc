import { it } from "vitest";
import { describePostgres } from "../helpers/postgres";
import { postgresProfilerRegression } from "../helpers/sql-profile/postgres-regression";

describePostgres("PG profiler shared-worker reuse", () => {
  it("retains one installation and clean restore in another file", postgresProfilerRegression);
});
