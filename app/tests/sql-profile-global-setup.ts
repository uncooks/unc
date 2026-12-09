import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { profileOutputDir } from "./helpers/sql-profile/worker";

export default function setup(): () => void {
  process.env.UNC_SQL_PROFILE_RUN_ID = randomUUID();
  process.env.UNC_SQL_PROFILE_DIR = profileOutputDir();
  mkdirSync(process.env.UNC_SQL_PROFILE_DIR, { recursive: true });
  return () => {
    console.log(`SQL profile: ${process.env.UNC_SQL_PROFILE_DIR}`);
  };
}
