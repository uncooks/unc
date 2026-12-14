/** Optional diagnostics never restart or reconfigure a user's server. */
export async function preflightServerProfile(client, env, warn) {
  if (env.UNC_SQL_PROFILE !== "1" || env.UNC_SQL_PROFILE_SERVER !== "1") return {};
  if (env.CI) {
    warn("SQL server profiling disabled in CI");
    return {};
  }
  const threshold = env.UNC_SQL_PROFILE_SLOW_MS ?? "100";
  if (!/^\d+$/.test(threshold))
    throw new Error("UNC_SQL_PROFILE_SLOW_MS must be a non-negative integer");
  let preload;
  try {
    preload = await client.query("SHOW shared_preload_libraries");
  } catch {
    warn("cannot inspect server preloads; continuing client-only");
    return {};
  }
  const libraries = String(preload.rows[0]?.shared_preload_libraries)
    .split(",")
    .map((s) => s.trim());
  if (!libraries.includes("pg_stat_statements")) {
    warn("pg_stat_statements is not preloaded; continuing client-only");
    return {};
  }
  try {
    await client.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
    await client.query("SELECT 1 FROM pg_stat_statements LIMIT 1");
  } catch {
    warn("pg_stat_statements unavailable; continuing client-only");
    return {};
  }
  const result = { UNC_SQL_PROFILE_SERVER_READY: "1" };
  if (env.UNC_SQL_PROFILE_EXPLAIN === "1") {
    if (!libraries.includes("auto_explain"))
      warn("auto_explain not preloaded; slow plans unavailable");
    else {
      try {
        await client.query(`SET auto_explain.log_min_duration = '${threshold}'`);
        await client.query(
          "SET auto_explain.log_level = notice; RESET auto_explain.log_min_duration; RESET auto_explain.log_level",
        );
      } catch {
        warn("auto_explain settings unavailable to test role; slow plans disabled");
        return result;
      }
      // NOTICE routes plans through pg's client notice event, avoiding server-log access.
      result.PGOPTIONS = `${env.PGOPTIONS ?? ""} -c auto_explain.log_min_duration=${threshold} -c auto_explain.log_level=notice -c auto_explain.log_format=text`;
      result.UNC_SQL_PROFILE_EXPLAIN_READY = "1";
    }
  }
  return result;
}
