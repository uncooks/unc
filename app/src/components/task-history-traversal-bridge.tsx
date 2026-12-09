"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { setTaskTraversalRouter } from "@/lib/task-history-traversal";

/** Hands the app router to the popstate guard (`lib/task-history-traversal.ts`). */
export function TaskHistoryTraversalBridge() {
  const router = useRouter();
  useEffect(() => {
    setTaskTraversalRouter(router);
    return () => {
      setTaskTraversalRouter(null);
    };
  }, [router]);
  return null;
}
