import type { Capabilities, Observation, ProviderCommand } from "./adapter";
import type { RoomState } from "./authority";
import { fastForward, reduce } from "./authority";
import type { FollowerMemory, FollowerTarget } from "./follower";
import { decide } from "./follower";
import type { PlaybackState } from "./playback";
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

export interface ActiveTarget extends FollowerTarget {
  readonly binding: Binding;
  readonly playback: Exclude<PlaybackState, { status: "idle" }>;
}

interface Entry {
  readonly binding: Binding | null;
  readonly canonicalDurationMs: number;
  readonly id: string;
}

const item = ({ id, canonicalDurationMs }: Entry) => ({
  id,
  trackId: id,
  addedByMemberId: "host",
  canonicalDurationMs,
});

// Generate revisions with the room authority, including its natural-end tie
// rule. No provider event is used to change the room's schedule.
export const authorityTimeline = (items: readonly Entry[]) => {
  const [current, ...upcoming] = items.map(item);
  if (!current) {
    throw new Error("Missing first queue item");
  }
  const bindings = new Map(items.map(({ id, binding }) => [id, binding]));
  let state: RoomState = {
    epoch: "test",
    jamId: "jam",
    hostMemberId: "host",
    playback: {
      ...first.playback,
      canonicalDurationMs: current.canonicalDurationMs,
      currentItemId: current.id,
    },
    queue: {
      current,
      upcoming,
      version: 1,
    },
    members: [
      {
        id: "host",
        joinOrdinal: 1,
        openStreams: 1,
        activeUntilMs: 0,
        displayName: "Host",
        provider: "spotify",
        follow: "on",
        sync: "synced",
        syncReason: null,
      },
    ],
    seq: 0,
    receipts: new Map(),
  };
  const target = (): FollowerTarget => {
    const { playback } = state;
    const binding = bindings.get(playback.currentItemId ?? "") ?? null;
    return { binding, playback, clock: first.clock };
  };
  const advance = (at: number) => {
    ({ state } = fastForward(state, at));
    return target();
  };
  const revise = (at: number, action: number | "pause" | "play" | "next") => {
    const { playbackRev, currentItemId } = state.playback;
    const operation =
      typeof action === "number"
        ? { op: "seek" as const, positionMs: action }
        : { op: action };
    const turn = reduce(
      state,
      {
        ...operation,
        memberId: "host",
        jamId: state.jamId,
        commandId: `host-${state.seq}`,
        expect: { playbackRev, currentItemId },
      },
      at
    );
    if (turn.events.some((event) => event.type === "error")) {
      throw new Error(`Invalid host operation ${action} at ${at}`);
    }
    ({ state } = turn);
    return target();
  };
  const deadline = () => {
    const { playback } = state;
    if (playback.status !== "playing") {
      return Number.POSITIVE_INFINITY;
    }
    const { effects } = fastForward(state, playback.anchorServerTimeMs);
    const timer = effects.find((effect) => effect.type === "armTimer");
    if (!timer) {
      throw new Error("Expected a playing room with an armed boundary");
    }
    return timer.deadlineMs;
  };
  return { target, advance, revise, deadline };
};

export const hostTimeline = () => {
  const host = authorityTimeline(
    [
      song,
      incoming,
      recording("third"),
      recording("fourth"),
      recording("fifth"),
    ].map((binding, index) => ({
      binding,
      id: String.fromCharCode(97 + index),
      canonicalDurationMs: first.playback.canonicalDurationMs,
    }))
  );
  const active = ({
    binding,
    playback,
    clock,
  }: FollowerTarget): ActiveTarget => {
    if (!binding || playback.status === "idle") {
      throw new Error("Unexpected end of fixture queue");
    }
    return { binding, playback, clock };
  };
  return {
    deadline: host.deadline,
    target: () => active(host.target()),
    advance: (at: number) => active(host.advance(at)),
    revise: (...args: Parameters<typeof host.revise>) =>
      active(host.revise(...args)),
  };
};

// ACKs and physical effects are deliberately independent: a new observation
// can be requested at exactly the instant of dispatch.
export const player = (
  caps = spotify,
  effectMs = 500,
  halfRttMs = 100,
  timing: ConstructorParameters<typeof FakeProvider>[2] = {}
) => {
  const clock = FakeClock();
  const provider = new FakeProvider(clock, caps, {
    ackMs: 10,
    effectMs,
    rttMs: halfRttMs * 2,
    ...timing,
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
  const finish = async () => {
    clock.advanceTo(clock.now() + (timing.ackMs ?? 10));
    await Promise.all(acks.splice(0));
  };
  return { observe, poll, provider, step, switchTo, finish };
};
