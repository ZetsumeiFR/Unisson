import type { Binding } from "./protocol";

export type ProviderRef = Pick<Binding, "provider" | "providerTrackId"> &
  Partial<Pick<Binding, "providerDurationMs">>;

export interface Capabilities {
  /** Maximum early transition, including duration error and crossfade. Default 2 s. */
  readonly endSlackMs?: number;
  readonly initialLatencyMs: number;
  /** Maximum delay to physical effect, excluding report staleness. Default 2 s. */
  readonly maxEffectMs?: number;
  readonly minCommandIntervalMs: number;
  readonly observationStalenessMs: number;
  readonly reportsState: boolean;
  readonly seekGranularityMs: number;
}

export interface Observation {
  readonly isPlaying: boolean;
  /** Local monotonic time of the measurement, not delivery or acknowledgement. */
  readonly measuredAtMs: number;
  readonly phase: "playing" | "paused" | "buffering" | "ended" | "unknown";
  readonly positionMs: number;
  /** Increasing request number; a late completion keeps its original number. */
  readonly sampleN: number;
  readonly track: ProviderRef | null;
  /** Half the observation RTT, excluding clock and provider uncertainty. */
  readonly uncertaintyMs: number | null;
}

/**
 * Apply commands in order. Guard pause/seek against changes of loaded track
 * where possible; Spotify can replace the URI and position together for seek.
 * Report loading/ads as buffering, an empty player as paused with track null,
 * and ended only when the loaded recording actually ran out.
 */
export interface ProviderAdapter {
  readonly capabilities: Capabilities;
  readonly observe: () => Promise<Observation | null>;
  readonly pause: () => Promise<void>;
  readonly play: (ref: Binding, positionMs: number) => Promise<void>;
  readonly seek: (positionMs: number) => Promise<void>;
  readonly subscribe?: (cb: (observation: Observation) => void) => () => void;
}

export type ProviderCommand =
  | {
      readonly type: "play";
      readonly ref: Binding;
      readonly positionMs: number;
    }
  | { readonly type: "pause" }
  | { readonly type: "seek"; readonly positionMs: number };

export const snapPosition = (ms: number, grid: number, duration: number) =>
  grid *
  Math.max(0, Math.min(Math.round(ms / grid), Math.ceil(duration / grid) - 1));

export class RateLimited extends Error {
  override readonly name = "RateLimited";
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number, options?: ErrorOptions) {
    super("Provider returned HTTP 429", options);
    this.retryAfterMs = retryAfterMs;
  }
}

/** Share one scope across all pollers for a provider account. */
export const createPollScope = (now: () => number) => {
  let resumeAt = Number.NEGATIVE_INFINITY;
  return async (provider: ProviderAdapter): Promise<Observation | null> => {
    if (now() < resumeAt) {
      return null;
    }
    try {
      return await provider.observe();
    } catch (error) {
      if (error instanceof RateLimited) {
        resumeAt = Math.max(resumeAt, now() + error.retryAfterMs);
      }
      throw error;
    }
  };
};
