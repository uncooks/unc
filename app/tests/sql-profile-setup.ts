import { requireProfileValue } from "./helpers/sql-profile/context";
import { aroundAll, aroundEach, expect } from "vitest";
import { profileRuntime } from "./helpers/sql-profile/context";
import {
  checkpoint,
  closeProfileFile,
  openProfileFile,
  profileToken,
} from "./helpers/sql-profile/worker";

const collector = openProfileFile(expect.getState().testPath ?? "(unknown file)");
aroundAll(async (run) => {
  const runtime = requireProfileValue(profileRuntime());
  const token = profileToken(collector, "setup:suite", "suite hooks", "setup");
  try {
    await runtime.als.run({ token }, run);
  } finally {
    token.ended.value = true;
    closeProfileFile(collector);
  }
});
aroundEach(async (run, context) => {
  const runtime = requireProfileValue(profileRuntime());
  const token = profileToken(collector, context.task.id, context.task.name, "test");
  try {
    await runtime.als.run({ token }, run);
  } finally {
    token.ended.value = true;
    checkpoint(collector, context.task.result?.state === "fail");
  }
});
