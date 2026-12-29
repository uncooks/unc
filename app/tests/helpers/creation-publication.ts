import type { WebSocket } from "ws";
import { expect, onTestFinished } from "vitest";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { type UserSignal } from "@/lib/user-event-wire";
import { parseUserSignalJson } from "./user-signals";
import { registerUserSubscriber } from "@/server/ui/user-hub";

export function observeCreation(
  identity: {
    membershipId: string;
    userId: string;
    accountId: string;
    projectId?: string;
  },
  openProjects = identity.projectId ? [identity.projectId] : [],
) {
  const signals: UserSignal[] = [];
  const cache = new TaskEntityCache();
  for (const projectId of openProjects)
    cache.hydrate(`project-list:${projectId}`, "list", { projectId, includeQueued: true }, []);
  const stop = registerUserSubscriber(identity, {
    readyState: 1,
    send(text: string) {
      const signal = parseUserSignalJson(text);
      if (!signal) throw new Error("invalid user signal");
      signals.push(signal);
      if (signal.type === "TaskEntityChanged") cache.applyFrame(signal);
      if (signal.type === "taskCardChanged") cache.apply(signal.taskId, signal.card);
    },
  } as never as WebSocket);
  onTestFinished(stop);
  return {
    signals,
    cache,
    stop,
    clear() {
      signals.length = 0;
    },
    expectCreated(taskId: string, projectIds: string[]) {
      const card = signals.find(
        (signal) => signal.type === "taskCardChanged" && signal.taskId === taskId,
      );
      if (card?.type !== "taskCardChanged" || card.card === null) {
        throw new Error("complete creation card missing");
      }
      if (openProjects.includes(card.card.projectId)) {
        expect(cache.materialize(`project-list:${card.card.projectId}`)).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: taskId })]),
        );
      }
      const frames = signals.filter((s) => s.type === "TaskEntityChanged" && s.taskId === taskId);
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({
        fromVersion: null,
        entity: { id: taskId, phase: "setup", cycle: 1 },
      });
      expect(frames[0]).toMatchObject({ toVersion: card.card.version });
      expect(
        signals.filter((s) => s.type === "taskCardChanged" && s.taskId === taskId),
      ).toHaveLength(1);
      expect(
        signals
          .filter((s) => s.type === "taskListChanged")
          .map((s) => s.projectId)
          .sort(),
      ).toEqual([...projectIds].sort());
    },
    expectNoCreation(taskId: string) {
      expect(
        signals.filter(
          (s) =>
            s.type === "taskListChanged" ||
            ((s.type === "taskCardChanged" || s.type === "TaskEntityChanged") &&
              s.taskId === taskId),
        ),
      ).toEqual([]);
    },
  };
}
