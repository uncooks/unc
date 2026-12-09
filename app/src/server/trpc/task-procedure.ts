import { readTaskIngress } from "@/server/trpc/access";
import { protectedProcedure, browserCommandProcedure } from "@/server/trpc/init";

/** Task-router ingress fence, including independent readers and mutations. */
const taskAuthority = protectedProcedure.use(async ({ ctx, getRawInput, next }) => {
  const input = await getRawInput();
  if (
    input !== null &&
    typeof input === "object" &&
    "taskId" in input &&
    typeof input.taskId === "string"
  ) {
    const task = await readTaskIngress(ctx.db, ctx.session.user.id, input.taskId);
    return next({ ctx: { taskIngress: task ?? null } });
  }
  return next();
});

export { taskAuthority as taskProtectedProcedure };
export const taskBrowserCommandProcedure = browserCommandProcedure.concat(taskAuthority);

/** reviewResult authorizes task visibility in its folded pre-replay access read. */
export const taskReviewBrowserCommandProcedure = browserCommandProcedure;
