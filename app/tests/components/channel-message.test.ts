import {
  createArtifactMediaRecovery,
  scheduleArtifactPdfRefresh,
} from "@/components/artifact-renderer";
import { describe, expect, it, vi } from "vitest";

describe("artifact preview URL refresh", () => {
  it("keeps media position and playback, with three attempts per open", async () => {
    const recovery = createArtifactMediaRecovery("/api/artifact-file/movie");
    const media = {
      currentTime: 42,
      paused: false,
      src: "",
      load: vi.fn(),
      play: vi.fn(() => Promise.resolve()),
    };
    recovery.playing(true);
    for (let attempt = 1; attempt <= 3; attempt++) {
      media.currentTime = 42 + attempt;
      expect(recovery.retry(media)).toBe(true);
      expect(media.src).toBe(`/api/artifact-file/movie?r=${attempt}`);
      media.currentTime = 0;
      recovery.restore(media);
      expect(media.currentTime).toBe(42 + attempt);
    }
    expect(media.play).toHaveBeenCalledTimes(3);
    expect(recovery.retry(media)).toBe(false);
    expect(media.load).toHaveBeenCalledTimes(3);
    // Reopening creates a fresh controller.
    expect(createArtifactMediaRecovery("/api/artifact-file/movie").retry(media)).toBe(true);
    await Promise.resolve();
  });
  it("leaves paused media paused and observes rejected play promises", async () => {
    const media = {
      currentTime: 10,
      paused: true,
      src: "",
      load: vi.fn(),
      play: vi.fn(() => Promise.reject(new Error("autoplay blocked"))),
    };
    const recovery = createArtifactMediaRecovery("/api/artifact-file/audio");
    recovery.retry(media);
    media.currentTime = 0;
    recovery.retry(media);
    recovery.restore(media);
    expect(media.currentTime).toBe(10);
    expect(media.play).not.toHaveBeenCalled();
    recovery.playing(true);
    recovery.retry(media);
    recovery.restore(media);
    await Promise.resolve();
    expect(media.play).toHaveBeenCalledTimes(1);
  });
  it("refreshes PDFs at the configured signing TTL and stops on unmount", () => {
    vi.useFakeTimers();
    try {
      const refresh = vi.fn();
      const stop = scheduleArtifactPdfRefresh(60, refresh);
      vi.advanceTimersByTime(59999);
      expect(refresh).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(refresh).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(60000);
      expect(refresh).toHaveBeenCalledTimes(2);
      stop();
      vi.advanceTimersByTime(60000);
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
