import { expect, test } from "bun:test";
import type { Observation } from "./adapter";
import { createPollScope, RateLimited } from "./adapter";
import type { FollowerMemory, FollowerTarget } from "./follower";
import { decide } from "./follower";
import { FakeClock, FakeProvider } from "./testing";

const binding = {
  provider: "spotify",
  providerTrackId: "1",
  providerDurationMs: 210_000,
} as const;
const target = {
  binding,
  clock: { status: "ready", offsetMs: 0, uncertaintyMs: 0 },
  playback: {
    status: "playing",
    currentItemId: "first",
    canonicalDurationMs: 210_000,
    rate: 1,
    anchorPositionMs: 0,
    anchorServerTimeMs: 0,
    playbackRev: 0,
    queueVersion: 0,
  },
} as const;
const capabilities = {
  seekGranularityMs: 1,
  initialLatencyMs: 500,
  observationStalenessMs: 250,
  minCommandIntervalMs: 250,
  reportsState: true,
};
const readAt = async (provider: FakeProvider, clock: FakeClock, ms: number) => {
  clock.advanceTo(ms);
  const pending = provider.observe();
  clock.advanceTo(ms + 200);
  return await pending;
};

const pair = (drift: number) =>
  [10_000, 11_000].map((ms) => ({
    track: binding,
    measuredAtMs: ms,
    positionMs: ms + drift,
    phase: "playing" as const,
    isPlaying: true,
    sampleN: ms,
    uncertaintyMs: 100,
  }));
test("uncertain clock inhibits seeks even with a fast provider", () => {
  const clock = { status: "syncing", offsetMs: 0, uncertaintyMs: 251 } as const;
  expect(
    decide(
      { ...target, clock },
      pair(1600),
      { ...capabilities, observationStalenessMs: 0 },
      undefined,
      11_000
    ).actions
  ).toEqual([]);
});
test("clock offset affects measurement and projected seek", () => {
  const shifted = { ...target, clock: { ...target.clock, offsetMs: 2000 } };
  expect(
    decide(shifted, pair(0), capabilities, undefined, 11_000).actions
  ).toEqual([{ type: "seek", positionMs: 13_500 }]);
});
test("sync threshold includes clock error and half RTT", () => {
  const shifted = { ...target, clock: { ...target.clock, uncertaintyMs: 150 } };
  expect(decide(shifted, pair(500), capabilities, undefined, 11_000).sync).toBe(
    "synced"
  );
  expect(decide(shifted, pair(501), capabilities, undefined, 11_000).sync).toBe(
    "syncing"
  );
});

test("ACK précoce + buffering sans tempête", async () => {
  const clock = FakeClock();
  const provider = new FakeProvider(clock, capabilities, {
    ackMs: 10,
    effectMs: 500,
    bufferMs: 8000,
    rttMs: 200,
  });
  const start = decide(target, [], capabilities, undefined, 0);
  expect(start.sync).toBe("settling");
  const ack = provider.play(binding, 500);
  clock.advanceTo(10);
  await ack;
  const early = await readAt(provider, clock, 20);
  expect(early?.track).toBeNull();
  let { memory } = start;
  const checkBuffer = async (time: number) => {
    const observed = await readAt(provider, clock, time);
    expect(observed?.phase).toBe("buffering");
    const result = decide(
      target,
      [observed],
      capabilities,
      memory,
      clock.now()
    );
    expect(result.actions).toEqual([]);
    ({ memory } = result);
  };
  await checkBuffer(1000);
  await checkBuffer(3000);
  await checkBuffer(8000);
  expect((await readAt(provider, clock, 9000))?.positionMs).toBe(1100);
});
test("dérive constante 1700 ms avec U = 350 ms -> exactement un seek puis |e| < 1500 sur les 2 échantillons suivants (FakeProvider)", async () => {
  const clock = FakeClock();
  const provider = new FakeProvider(clock, capabilities, {
    ackMs: 10,
    effectMs: 500,
    bufferMs: 0,
    rttMs: 200,
  });
  provider.manualChange(binding, 1700);
  let memory: FollowerMemory | undefined;
  const errors: number[] = [];
  const step = async (time: number) => {
    const observed = await readAt(provider, clock, time);
    if (!observed) {
      throw new RangeError("Missing physical sample");
    }
    expect(observed.uncertaintyMs).toBe(100);
    errors.push(Math.abs(observed.positionMs - observed.measuredAtMs));
    const result = decide(
      target,
      [observed],
      capabilities,
      memory,
      clock.now()
    );
    ({ memory } = result);
    const [action] = result.actions;
    expect(result.actions.length).toBeLessThanOrEqual(1);
    if (action) {
      if (action.type !== "seek") {
        throw new RangeError("Unexpected transport command");
      }
      const ack = provider.seek(action.positionMs);
      clock.advanceTo(clock.now() + 10);
      await ack;
    }
  };
  await step(1000);
  await step(2000);
  await step(3000);
  await step(4000);
  expect(errors).toEqual([1700, 1700, 0, 0]);
  expect(provider.commands).toEqual([
    { type: "seek", positionMs: 2700, atMs: 2200 },
  ]);
});
test("429 bloque les sondages du périmètre", async () => {
  const clock = FakeClock();
  const account = createPollScope(clock.now);
  const other = createPollScope(clock.now);
  const provider = new FakeProvider(clock, capabilities);
  provider.script(new RateLimited(1000), null);
  const failed = account(provider);
  clock.advanceTo(0);
  await expect(failed).rejects.toThrow(RateLimited);
  const peer = new FakeProvider(clock, capabilities);
  peer.manualChange(binding, 0);
  clock.advanceTo(999);
  const blocked = account(peer);
  const open = other(peer);
  clock.advanceTo(999);
  expect(await blocked).toBeNull();
  expect((await open)?.sampleN).toBe(1);
  clock.advanceTo(1000);
  const retry = account(peer);
  const scripted = other(provider);
  clock.advanceTo(1000);
  expect((await retry)?.sampleN).toBe(2);
  expect(await scripted).toBeNull();
});
test("tasks sharing a deadline run FIFO including nested tasks", () => {
  const clock = FakeClock();
  const order: number[] = [];
  clock.schedule(2, () => order.push(4));
  clock.schedule(1, () => {
    order.push(clock.now());
    clock.schedule(1, () => order.push(3));
  });
  clock.schedule(1, () => order.push(2));
  clock.advanceTo(2);
  expect(order).toEqual([1, 2, 3, 4]);
});
test("physical seek snaps to grid and playback ends at local duration", async () => {
  const clock = FakeClock();
  const provider = new FakeProvider(clock, {
    ...capabilities,
    seekGranularityMs: 1000,
  });
  provider.manualChange(binding, 0);
  const seek = provider.seek(208_700);
  clock.advanceTo(0);
  await seek;
  expect((await readAt(provider, clock, 0))?.positionMs).toBe(209_000);
  const end = await readAt(provider, clock, 1001);
  expect(end?.positionMs).toBe(210_000);
  expect(end?.phase).toBe("ended");
});
test("a delayed pause freezes at effect time, not ACK", async () => {
  const clock = FakeClock();
  const provider = new FakeProvider(clock, capabilities, {
    ackMs: 0,
    effectMs: 120,
  });
  provider.manualChange(binding, 1000);
  const ack = provider.pause();
  clock.advanceTo(0);
  await ack;
  const paused = await readAt(provider, clock, 500);
  expect(paused?.phase).toBe("paused");
  expect(paused?.positionMs).toBe(1120);
});

test("in-flight Spotify autoplay across pause and resume still plays the next title", async () => {
  const clock = FakeClock();
  const provider = new FakeProvider(clock, capabilities, {
    ackMs: 10,
    effectMs: 500,
    rttMs: 400,
  });
  const playing = {
    ...target,
    playback: { ...target.playback, canonicalDurationMs: 213_000 },
  };
  const paused = {
    ...playing,
    playback: {
      ...playing.playback,
      status: "paused",
      playbackRev: 1,
      anchorPositionMs: 212_020,
      anchorServerTimeMs: 212_020,
    },
  } as const;
  const resumed = {
    ...playing,
    playback: {
      ...paused.playback,
      status: "playing",
      playbackRev: 2,
      anchorServerTimeMs: 212_080,
    },
  } as const;
  const next = {
    ...playing,
    playback: {
      ...playing.playback,
      currentItemId: "next",
      playbackRev: 3,
      anchorServerTimeMs: 213_060,
    },
  };
  let memory: FollowerMemory | undefined;
  const step = async (
    room: FollowerTarget,
    batch: (Observation | null)[] = []
  ) => {
    const result = decide(room, batch, capabilities, memory, clock.now());
    ({ memory } = result);
    expect(result.actions.length).toBeLessThanOrEqual(1);
    const [action] = result.actions;
    if (action) {
      if (action.type !== "play") {
        throw new Error(`Unexpected ${action.type} during handoff`);
      }
      const ack = provider.play(action.ref, action.positionMs);
      clock.advanceTo(clock.now() + 10);
      await ack;
    }
    return result.sync;
  };
  const observe = (at: number) => {
    clock.advanceTo(at);
    return provider.observe();
  };
  const confirm = async (start: number) => {
    const request = observe(start);
    clock.advanceTo(start + 400);
    return await step(playing, [await request]);
  };
  await step(playing);
  expect(await confirm(400)).toBe("syncing");
  expect(await confirm(900)).toBe("synced");
  clock.advanceTo(210_000);
  expect(await step(playing)).toBe("waitingTail");
  clock.advanceTo(210_001);
  provider.manualChange({ ...binding, providerTrackId: "autoplay" }, 0);
  const first = observe(211_700);
  const second = observe(211_800);
  clock.advanceTo(212_020);
  await step(paused);
  clock.advanceTo(212_080);
  await step(resumed);
  clock.advanceTo(212_100);
  expect(await step(resumed, [await first])).toBe("waitingTail");
  clock.advanceTo(212_200);
  expect(await step(resumed, [await second])).toBe("waitingTail");
  clock.advanceTo(213_060);
  await step(next);
  expect(provider.commands).toEqual([
    { type: "play", ref: binding, positionMs: 500, atMs: 0 },
    { type: "play", ref: binding, positionMs: 500, atMs: 213_060 },
  ]);
  const verify = observe(213_800);
  clock.advanceTo(214_200);
  expect(await verify).toMatchObject({
    track: binding,
    positionMs: 940,
    phase: "playing",
  });
});
