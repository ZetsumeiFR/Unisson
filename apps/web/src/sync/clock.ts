import type { ClockEstimate } from "@unisson/sync/clock";
import {
  BURST_COUNT,
  BURST_SPACING_MS,
  ClockEstimator,
  REFRESH_MS,
} from "@unisson/sync/clock";
import { useEffect, useState } from "react";

import { client } from "@/utils/orpc";

/** This device's clock, in the unit and from the epoch the server counts in. */
export const localNow = (): number =>
  performance.timeOrigin + performance.now();

/**
 * The server's clock as measured from this device: a burst of pings when the
 * measure starts, then one every 15 s. It is taken only for a member whose
 * player runs in this browser, where it decides when to correct playback.
 * Everyone else reads the server's time off the stream's own events.
 *
 * `undefined` while nothing is measured.
 */
export const useClockEstimate = (
  enabled: boolean
): ClockEstimate | undefined => {
  const [estimate, setEstimate] = useState<ClockEstimate>();

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const estimator = new ClockEstimator();
    const measure = new AbortController();
    const sample = async () => {
      const t0 = localNow();
      try {
        const { t1, t2 } = await client.clock.ping(
          { t0 },
          { signal: measure.signal }
        );
        estimator.addSample({ t0, t1, t2, t3: localNow() });
      } catch {
        // A lost ping is one sample fewer: the estimate ages, and says so.
      }
      if (!measure.signal.aborted) {
        setEstimate(estimator.estimate(localNow()));
      }
    };
    const burst = Array.from({ length: BURST_COUNT }, (_, index) =>
      setTimeout(sample, index * BURST_SPACING_MS)
    );
    const refresh = setInterval(sample, REFRESH_MS);

    return () => {
      measure.abort();
      for (const timer of burst) {
        clearTimeout(timer);
      }
      clearInterval(refresh);
      setEstimate(undefined);
    };
  }, [enabled]);

  return estimate;
};

/**
 * How far the server's clock is ahead of this device's: the measured offset
 * once it is precise enough, else the one the stream's own events show.
 */
export const serverOffsetMs = (
  eventOffsetMs: number,
  estimate: ClockEstimate | undefined
): number => (estimate?.status === "ready" ? estimate.offsetMs : eventOffsetMs);
