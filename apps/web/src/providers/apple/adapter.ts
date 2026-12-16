import type { Observation, ProviderAdapter } from "@unisson/sync/adapter";
import type { FollowerMemory } from "@unisson/sync/follower";
import { ownsPlayback } from "@unisson/sync/follower";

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
  stop: () => Promise<void>;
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

// MusicKit survives route changes. A new lease must not adopt a recording
// while the previous lease is still finishing a command or its final pause.
const releases = new WeakMap<ApplePlayer, Promise<void>>();
export const waitForRelease = (player: ApplePlayer) => releases.get(player);

// MusicKit v3 pause only pauses the element in state 2. In particular a
// waiting or seeking element can resume on canplay/seeked. stop unloads it.
const stopOwned = async (
  player: ApplePlayer,
  id: string,
  attempt = 1
): Promise<void> => {
  const before = phases[player.playbackState];
  try {
    if (attempt === 1 && (before === "playing" || before === "paused")) {
      await player.pause();
    } else {
      await player.stop();
    }
  } catch {
    // A rejected command may still have taken effect. Verify either way.
  }
  const phase = phases[player.playbackState];
  if (
    player.nowPlayingItem?.id !== id ||
    phase === "paused" ||
    phase === "ended"
  ) {
    return;
  }
  if (attempt < 3) {
    return stopOwned(player, id, attempt + 1);
  }
  throw new Error("MusicKit did not stop owned playback");
};

export const createAppleAdapter = (
  player: ApplePlayer,
  now: () => number,
  holdsLease: () => boolean
) => {
  let sampleN = 0;
  let loading = false;
  let expected = player.nowPlayingItem?.id;
  let tail = Promise.resolve();
  let disposed = false;
  let pausing = false;
  const active = () => !disposed && holdsLease();

  const pause = async (id: string) => {
    pausing = true;
    try {
      // Verify within this transport command: a later correction may be
      // blocked by the drift budget. A resume always replaces the queue.
      await stopOwned(player, id);
    } finally {
      pausing = false;
    }
  };

  const teardown = (memory: FollowerMemory | undefined) => {
    if (disposed) {
      return;
    }
    disposed = true;
    const silence = async (lateLaunch: boolean) => {
      const id = player.nowPlayingItem?.id;
      if (
        !id ||
        pausing ||
        !ownsPlayback(memory, { provider: "apple_music", providerTrackId: id })
      ) {
        return;
      }
      const phase = phases[player.playbackState];
      if (!lateLaunch && (phase === "paused" || phase === "ended")) {
        return;
      }
      await stopOwned(player, id);
    };
    // Stop audible playback now, even inside the correction cooldown. A
    // pending queue, play or seek can still take effect after revocation.
    const release = async () => {
      const lateLaunch = loading && phases[player.playbackState] === "paused";
      const [result] = await Promise.allSettled([silence(false), tail]);
      if (result.status === "rejected") {
        throw result.reason;
      }
      await silence(lateLaunch);
    };
    const done = release();
    releases.set(player, done);
    done.catch((error: unknown) => console.error("MusicKit teardown", error));
  };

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

  const guarded = (command: (id: string) => Promise<void>) =>
    enqueue(async () => {
      if (expected && player.nowPlayingItem?.id === expected) {
        await command(expected);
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
          expected = song;
          if (!active()) {
            return;
          }
          await player.seekToTime(seconds);
          if (active()) {
            await player.play();
          }
        } finally {
          loading = false;
        }
      }),
    pause: () => guarded(pause),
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
  return { ...adapter, sample, teardown };
};
