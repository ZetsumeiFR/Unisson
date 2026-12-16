import type { PlaybackState } from "@unisson/sync/playback";
import { positionAt } from "@unisson/sync/playback";
import type { RefObject } from "react";
import { useCallback, useEffect, useSyncExternalStore } from "react";

const SECOND_MS = 1000;
const MINUTE_S = 60;
const HOUR_S = 3600;

/** A position in a track, as players print it: `3:07`, or `1:03:07` past the hour. */
export const formatClock = (positionMs: number): string => {
  const total = Math.floor(positionMs / SECOND_MS);
  const seconds = String(total % MINUTE_S).padStart(2, "0");
  const minutes = Math.floor(total / MINUTE_S) % MINUTE_S;
  const hours = Math.floor(total / HOUR_S);

  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
};

/**
 * Where playback stands, in steps of `stepMs`: it changes, and draws again,
 * only when playback crosses a step. Nothing is scheduled while the track is
 * paused or the page is hidden.
 */
export const usePosition = (
  playback: PlaybackState,
  serverNow: () => number,
  stepMs: number
): number => {
  const read = useCallback(
    () => Math.floor(positionAt(playback, serverNow()) / stepMs) * stepMs,
    [playback, serverNow, stepMs]
  );
  const subscribe = useCallback(
    (notify: () => void) => {
      if (playback.status !== "playing") {
        return () => undefined;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const schedule = () => {
        const intoStep = positionAt(playback, serverNow()) % stepMs;
        // One millisecond past the step, so the reading lands on its far side.
        timer = setTimeout(
          () => {
            notify();
            schedule();
          },
          (stepMs - intoStep) / playback.rate + 1
        );
      };
      // A hidden page is not drawn: the count resumes, caught up, when it shows.
      const resume = () => {
        clearTimeout(timer);
        if (document.visibilityState === "visible") {
          notify();
          schedule();
        }
      };
      if (document.visibilityState === "visible") {
        schedule();
      }
      document.addEventListener("visibilitychange", resume);

      return () => {
        clearTimeout(timer);
        document.removeEventListener("visibilitychange", resume);
      };
    },
    [playback, serverNow, stepMs]
  );

  return useSyncExternalStore(subscribe, read);
};

/**
 * Keeps `--position` on `bar` at how far through the track playback is, from
 * 0 to 1, for a fill scaled by it. It is written once per frame and never
 * goes through React. Under reduced motion it holds whole seconds and moves
 * one step a second instead of gliding; while the bar is off screen or the
 * page hidden it rests.
 */
export const usePaintedPosition = (
  bar: RefObject<HTMLElement | null>,
  playback: PlaybackState,
  serverNow: () => number
): void => {
  useEffect(() => {
    const element = bar.current;
    if (!element || playback.status === "idle") {
      return;
    }
    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    const paint = (): number => {
      const positionMs = positionAt(playback, serverNow());
      const shownMs = still.matches
        ? Math.floor(positionMs / SECOND_MS) * SECOND_MS
        : positionMs;
      element.style.setProperty(
        "--position",
        String(shownMs / playback.canonicalDurationMs)
      );
      return positionMs;
    };
    paint();
    if (playback.status !== "playing") {
      return;
    }

    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inSight = false;
    const rest = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
    const step = () => {
      const intoSecond = paint() % SECOND_MS;
      if (still.matches) {
        timer = setTimeout(step, (SECOND_MS - intoSecond) / playback.rate + 1);
      } else {
        frame = requestAnimationFrame(step);
      }
    };
    const follow = () => {
      rest();
      if (inSight && document.visibilityState === "visible") {
        step();
      }
    };
    const sight = new IntersectionObserver(([entry]) => {
      inSight = entry?.isIntersecting ?? false;
      follow();
    });
    sight.observe(element);
    document.addEventListener("visibilitychange", follow);

    return () => {
      rest();
      sight.disconnect();
      document.removeEventListener("visibilitychange", follow);
    };
  }, [bar, playback, serverNow]);
};
