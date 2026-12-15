import type { Capabilities, Observation, ProviderCommand } from "./adapter";
import type { FollowerMemory, FollowerTarget } from "./follower";
import { decide } from "./follower";
import type { Binding } from "./protocol";
import { FakeClock, FakeProvider } from "./testing";

export const spotify: Capabilities = {
  initialLatencyMs: 500,
  minCommandIntervalMs: 250,
  observationStalenessMs: 250,
  reportsState: true,
  seekGranularityMs: 1,
};

export const recording = (
  providerTrackId: string,
  providerDurationMs = 210_000
): Binding => ({ provider: "spotify", providerTrackId, providerDurationMs });

export const song = recording("song");
export const incoming = recording("incoming");
export const chosen = recording("chosen");
export const autoplay = recording("autoplay");

export const targetAt = (
  binding: Binding,
  currentItemId: string,
  anchorServerTimeMs: number,
  playbackRev: number,
  anchorPositionMs = 0
) => ({
  binding,
  clock: { status: "ready" as const, offsetMs: 0, uncertaintyMs: 0 },
  playback: {
    anchorPositionMs,
    anchorServerTimeMs,
    canonicalDurationMs: binding.providerDurationMs + 3000,
    currentItemId,
    playbackRev,
    queueVersion: playbackRev,
    rate: 1,
    status: "playing" as const,
  },
});

export const first = targetAt(song, "a", 0, 1);
export const next = targetAt(incoming, "b", 213_000, 2);

// ACKs and physical effects are deliberately independent: a new observation
// can be requested at exactly the instant of dispatch.
export const player = (caps = spotify, effectMs = 500, halfRttMs = 100) => {
  const clock = FakeClock();
  const provider = new FakeProvider(clock, caps, {
    ackMs: 10,
    effectMs,
    rttMs: halfRttMs * 2,
  });
  let memory: FollowerMemory | undefined;
  const acks: Promise<void>[] = [];
  const dispatch = (action: ProviderCommand) => {
    switch (action.type) {
      case "play":
        return provider.play(action.ref, action.positionMs);
      case "pause":
        return provider.pause();
      case "seek":
        return provider.seek(action.positionMs);
      default:
        return action satisfies never;
    }
  };
  const step = (
    target: FollowerTarget,
    now: number,
    ...batch: (Observation | null)[]
  ): ReturnType<typeof decide> => {
    clock.advanceTo(now);
    const result = decide(target, batch, caps, memory, clock.now());
    ({ memory } = result);
    for (const action of result.actions) {
      acks.push(dispatch(action));
    }
    return result;
  };
  const observe = async (ms: number) => {
    clock.advanceTo(ms - halfRttMs);
    const request = provider.observe();
    clock.advanceTo(ms + halfRttMs);
    await Promise.all(acks.splice(0));
    return await request;
  };
  const poll = async (
    target: FollowerTarget,
    ms: number
  ): Promise<ReturnType<typeof decide>> =>
    step(target, ms + halfRttMs, await observe(ms));
  const switchTo = (ms: number, ref: Binding, positionMs: number) => {
    clock.advanceTo(ms);
    provider.manualChange(ref, positionMs);
  };
  return { observe, poll, provider, step, switchTo };
};
