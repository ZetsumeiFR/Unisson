export const BURST_COUNT = 8;
export const BURST_SPACING_MS = 200;
export const REFRESH_MS = 15_000;

const SAMPLE_LIMIT = 8;
const SAMPLE_MAX_AGE_MS = 90_000;
const MAX_RTT_MS = 1000;
const MAX_UNCERTAINTY_MS = 250;
const CLOCK_DRIFT = 0.0001;
const ESTIMATE_SAMPLE_COUNT = 3;

export interface ClockSample {
  readonly t0: number;
  readonly t1: number;
  readonly t2: number;
  readonly t3: number;
}

interface MeasuredSample {
  readonly offsetMs: number;
  readonly receivedAtMs: number;
  readonly rttMs: number;
}

export type ClockEstimate =
  | {
      readonly status: "syncing";
      readonly offsetMs: null;
      readonly uncertaintyMs: null;
    }
  | {
      readonly status: "ready" | "syncing";
      readonly offsetMs: number;
      readonly uncertaintyMs: number;
    };

export class ClockEstimator {
  #samples: readonly MeasuredSample[] = [];

  addSample(sample: ClockSample): boolean {
    if (!sample) {
      return false;
    }

    const { t0, t1, t2, t3 } = sample;
    if (![t0, t1, t2, t3].every(Number.isFinite) || t3 < t0 || t2 < t1) {
      return false;
    }

    const rttMs = t3 - t0 - (t2 - t1);
    const offsetMs = (t1 - t0) / 2 + (t2 - t3) / 2;
    if (
      !Number.isFinite(rttMs) ||
      rttMs < 0 ||
      rttMs > MAX_RTT_MS ||
      !Number.isFinite(offsetMs)
    ) {
      return false;
    }

    this.#samples = [{ receivedAtMs: t3, rttMs, offsetMs }, ...this.#samples]
      .sort((a, b) => b.receivedAtMs - a.receivedAtMs)
      .slice(0, SAMPLE_LIMIT);
    return true;
  }

  estimate(nowMs: number): ClockEstimate {
    if (!Number.isFinite(nowMs)) {
      throw new RangeError("Estimation time must be finite");
    }

    const selected = this.#samples
      .filter(({ receivedAtMs }) => {
        const ageMs = nowMs - receivedAtMs;
        return ageMs >= 0 && ageMs < SAMPLE_MAX_AGE_MS;
      })
      .sort((a, b) => a.rttMs - b.rttMs)
      .slice(0, ESTIMATE_SAMPLE_COUNT);
    const [, offsetMs] = selected
      .map((sample) => sample.offsetMs)
      .sort((a, b) => a - b);
    if (selected.length < ESTIMATE_SAMPLE_COUNT || offsetMs === undefined) {
      return { status: "syncing", offsetMs: null, uncertaintyMs: null };
    }

    const uncertaintyMs = Math.max(
      ...selected.map(
        (sample) =>
          sample.rttMs / 2 +
          Math.abs(sample.offsetMs - offsetMs) +
          (nowMs - sample.receivedAtMs) * CLOCK_DRIFT
      )
    );
    return {
      status: uncertaintyMs > MAX_UNCERTAINTY_MS ? "syncing" : "ready",
      offsetMs,
      uncertaintyMs,
    };
  }
}
