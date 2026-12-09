"use client";

import { errorDetail } from "@/lib/error-text";
import Link from "next/link";
import { Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { authClient } from "@/lib/auth-client";
import { completeSignIn } from "@/lib/complete-sign-in";
import { loginPath, safeNextPath } from "@/lib/safe-next-path";
import { Spinner } from "@/components/ui/spinner";

function CompleteSignIn() {
  const router = useRouter();
  const params = useSearchParams();
  const queryClient = useQueryClient();
  const started = useRef(false);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      const result = await authClient.getSession();
      if (result.error)
        throw new Error(
          `the session lookup failed: ${result.error.message ?? `HTTP ${String(result.error.status)}`}`,
        );
      if (!result.data?.user) throw new Error("the sign-in did not create a session");
      await completeSignIn(queryClient, result.data.user.id);
      router.replace(safeNextPath(params.get("next")) ?? "/home");
      router.refresh();
    })().catch((failure) => {
      setFailed(errorDetail(failure));
    });
  }, [params, queryClient, router]);
  return (
    <div className="flex flex-1 items-center justify-center p-8">
      {failed !== null ? (
        <div className="text-center">
          <p role="alert">Sign-in could not be completed: {failed}</p>
          <Link className="btn btn-ghost mt-4" href={loginPath(params.get("next"))}>
            Sign in again
          </Link>
        </div>
      ) : (
        <p role="status" className="flex items-center gap-2 text-13 text-[var(--t2)]">
          <Spinner className="size-4" />
          Completing sign-in…
        </p>
      )}
    </div>
  );
}

export default function LoginCompletePage() {
  return (
    <Suspense
      fallback={
        <div className="flex flex-1 items-center justify-center p-8">
          <Spinner className="size-5" />
        </div>
      }
    >
      <CompleteSignIn />
    </Suspense>
  );
}
