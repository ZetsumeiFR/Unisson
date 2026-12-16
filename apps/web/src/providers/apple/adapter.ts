import type { Observation, ProviderAdapter } from "@unisson/sync/adapter";

const events = [
  "playbackTimeDidChange",
  "playbackStateDidChange",
  "nowPlayingItemDidChange",
] as const;
type EventName = (typeof events)[number] | "mediaPlaybackError";

export interface ApplePlayer {
  addEventListener: (event: EventName, listener: () => void) => void;
  readonly currentPlaybackTime: number;
  readonly nowPlayingItem?: { readonly id: string } | null;
  pause: () => Promise<void>;
  play: () => Promise<void>;
  readonly playbackState: number;
  removeEventListener: (event: EventName, listener: () => void) => void;
  seekToTime: (seconds: number) => Promise<void>;
  setQueue: (options: { song: string; startTime: number }) => Promise<unknown>;
}

// MusicKit.PlaybackStates (v3). A stop or the end of the queue is not
// evidence that the recording itself reached its end.
const phases: Record<number, Observation["phase"]> = {
  0: "paused",
  1: "buffering",
  2: "playing",
  3: "paused",
  4: "paused",
  5: "ended",
  6: "buffering",
  8: "buffering",
  9: "buffering",
  10: "paused",
};

export const createAppleAdapter = (
  player: ApplePlayer,
  now: () => number,
  active: () => boolean
) => {
  let sampleN = 0;
  let loading = false;
  let expected = player.nowPlayingItem?.id;
  let tail = Promise.resolve();

  const enqueue = (command: () => Promise<void>) => {
    const result = tail.then(async () => {
      if (active()) {
        await command();
      }
    });
    // Return the rejection to the caller without poisoning later commands.
    tail = result.catch(() => undefined);
    return result;
  };

  const phaseOf = (id: string | undefined): Observation["phase"] => {
    const phase = phases[player.playbackState] ?? "unknown";
    if (loading || phase === "buffering") {
      return "buffering";
    }
    if (!id) {
      return "paused";
    }
    return Number.isFinite(player.currentPlaybackTime) ? phase : "unknown";
  };

  const sample = (): Observation => {
    const id = player.nowPlayingItem?.id;
    const phase = phaseOf(id);
    const seconds = player.currentPlaybackTime;
    sampleN += 1;
    return {
      sampleN,
      phase,
      measuredAtMs: now(),
      uncertaintyMs: 0,
      isPlaying: phase === "playing",
      positionMs: id && Number.isFinite(seconds) ? seconds * 1000 : 0,
      track: id ? { provider: "apple_music", providerTrackId: id } : null,
    };
  };

  const guarded = (command: () => Promise<void>) =>
    enqueue(async () => {
      if (expected && player.nowPlayingItem?.id === expected) {
        await command();
      }
    });

  const adapter = {
    capabilities: {
      seekGranularityMs: 1,
      initialLatencyMs: 100,
      minCommandIntervalMs: 250,
      observationStalenessMs: 0,
      reportsState: true,
    },
    play: (ref, positionMs) =>
      enqueue(async () => {
        loading = true;
        const song = ref.providerTrackId;
        const seconds = positionMs / 1000;
        try {
          // v3 can defer creating nowPlayingItem until play, in which
          // case the pre-play seek is a no-op. Seed that same start time.
          await player.setQueue({ song, startTime: seconds });
          if (!active()) {
            return;
          }
          expected = song;
          await player.seekToTime(seconds);
          if (active()) {
            await player.play();
          }
        } finally {
          loading = false;
        }
      }),
    pause: () => guarded(() => player.pause()),
    seek: (positionMs) => guarded(() => player.seekToTime(positionMs / 1000)),
    observe: () => Promise.resolve(sample()),
    subscribe: (cb) => {
      const changed = () => cb(sample());
      for (const event of events) {
        player.addEventListener(event, changed);
      }
      return () => {
        for (const event of events) {
          player.removeEventListener(event, changed);
        }
      };
    },
  } satisfies ProviderAdapter;
  return { ...adapter, sample };
};
