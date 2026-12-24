import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const migrations = path.join(process.cwd(), "drizzle", "migrations");

/** The committed SQL of the migration whose directory ends in `suffix`. */
export function migrationSql(suffix: string): string {
  const name = readdirSync(migrations).find((entry) => entry.endsWith(suffix));
  if (!name) throw new Error(`Missing migration ending in ${suffix}`);
  return readFileSync(path.join(migrations, name, "migration.sql"), "utf8");
}

export function migrationStatements(suffix: string): string[] {
  return migrationSql(suffix).split("--> statement-breakpoint");
}
