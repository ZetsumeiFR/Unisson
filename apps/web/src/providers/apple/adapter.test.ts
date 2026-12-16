import { expect, test } from "bun:test";
import type { Observation } from "@unisson/sync/adapter";
import type { SyncReport } from "@unisson/sync/protocol";
import { FakeClock } from "@unisson/sync/testing";

import { followApple } from "../../sync/apple-follower";
import { createJamSession } from "../../sync/jam-session";
import {
  commit,
  LEASE,
  LEASE_LOST,
  lab,
  member,
  settled,
  snapshot,
} from "../../sync/testing";
import type { ApplePlayer } from "./adapter";
import { createAppleAdapter, waitForRelease } from "./adapter";

const binding = {
  provider: "apple_music",
  providerDurationMs: 180_000,
  providerTrackId: "123",
} as const;
const playback = {
  anchorPositionMs: 1000,
  anchorServerTimeMs: 10_000,
  canonicalDurationMs: 180_000,
  currentItemId: "item",
  playbackRev: 1,
  queueVersion: 1,
  rate: 1,
  status: "playing",
} as const;
const members = [member("me", { provider: "apple_music" })];

const musicKit = (ready = Promise.resolve()) => {
  const calls: unknown[] = [];
  const listeners = new Map<string, () => void>();
  const player = {
    calls,
    currentPlaybackTime: 0,
    nowPlayingItem: null as { id: string } | null,
    playbackState: 0,
    emit: (name: string) => listeners.get(name)?.(),
    addEventListener(name: string, listener: () => void) {
      listeners.set(name, listener);
    },
    removeEventListener(name: string, listener: () => void) {
      if (listeners.get(name) === listener) {
        listeners.delete(name);
      }
    },
    async setQueue(options: { song: string; startTime: number }) {
      calls.push(options);
      await ready;
      this.nowPlayingItem = { id: options.song };
    },
    seekToTime(seconds: number) {
      calls.push(seconds);
      this.currentPlaybackTime = seconds;
      return Promise.resolve();
    },
    play() {
      calls.push("play");
      this.playbackState = 2;
      return Promise.resolve();
    },
    pause() {
      calls.push("pause");
      // v3 BasePlayer.pause only touches the element while isPlaying.
      if (this.playbackState === 2) {
        this.playbackState = 3;
      }
      return Promise.resolve();
    },
    stop() {
      calls.push("stop");
      this.playbackState = 4;
      this.nowPlayingItem = null;
      return Promise.resolve();
    },
  };
  return player satisfies ApplePlayer;
};

test("before playback the player is paused with a null track", async () => {
  const adapter = createAppleAdapter(musicKit(), FakeClock().now, () => true);
  expect(await adapter.observe()).toEqual({
    isPlaying: false,
    measuredAtMs: 0,
    phase: "paused",
    positionMs: 0,
    sampleN: 1,
    track: null,
    uncertaintyMs: 0,
  });
});

test("queue, seek in seconds, play and queued commands stay ordered", async () => {
  const clock = FakeClock();
  const player = musicKit();
  const adapter = createAppleAdapter(player, clock.now, () => true);
  await Promise.all([
    adapter.play(binding, 12_345),
    adapter.seek(5500),
    adapter.pause(),
  ]);
  expect(player.calls).toEqual([
    { song: "123", startTime: 12.345 },
    12.345,
    "play",
    5.5,
    "pause",
  ]);
  clock.advanceTo(45.25);
  expect(await adapter.observe()).toMatchObject({
    positionMs: 5500,
    measuredAtMs: 45.25,
    track: { providerTrackId: "123" },
  });
  player.nowPlayingItem = { id: "other" };
  await adapter.pause();
  await adapter.seek(0);
  expect(player.calls).toHaveLength(5);
});

test("time and state events distinguish loading, stop and exhaustion", () => {
  const player = musicKit();
  const adapter = createAppleAdapter(player, FakeClock().now, () => true);
  const samples: Observation[] = [];
  const off = adapter.subscribe((sample) => samples.push(sample));
  player.playbackState = 1;
  player.emit("playbackStateDidChange");
  player.nowPlayingItem = { id: "123" };
  player.currentPlaybackTime = 2.25;
  player.playbackState = 2;
  player.emit("playbackTimeDidChange");
  for (const state of [6, 8, 9, 4, 5]) {
    player.playbackState = state;
    player.emit("playbackStateDidChange");
  }
  off();
  player.emit("playbackTimeDidChange");
  expect(samples[1]).toMatchObject({ sampleN: 2, positionMs: 2250 });
  expect(samples.map((sample) => sample.phase)).toEqual([
    "buffering",
    "playing",
    "buffering",
    "buffering",
    "buffering",
    "paused",
    "ended",
  ]);
});

const room = async (player = musicKit()) => {
  const clock = FakeClock();
  const network = lab();
  const reports: SyncReport[] = [];
  const states: string[] = [];
  const session = createJamSession({
    now: clock.now,
    isClosed: () => Promise.resolve(false),
    open: (_, signal) => network.open(signal),
    wait: network.wait,
  });
  session.follow({ jamId: "jam", key: "jam apple" });
  const stream = await network.nextFeed();
  stream.push(snapshot({ binding, playback, members }));
  await settled();
  const loop = followApple({
    jamId: "jam",
    memberId: "me",
    now: clock.now,
    onState: (state) => states.push(state),
    report: (input) => {
      reports.push(input);
      return Promise.resolve();
    },
    session,
  });
  loop.measure({ status: "ready", offsetMs: 10_000.25, uncertaintyMs: 1 });
  const start = async () => {
    await loop.start(() => Promise.resolve(player));
    await settled();
  };
  return {
    clock,
    loop,
    network,
    player,
    reports,
    session,
    start,
    states,
    stream,
  };
};

const transient = [
  { event: "waiting", state: 8 },
  { event: "seeking", state: 6 },
  { event: "loading", state: 1 },
  { event: "stalled", state: 9 },
];

const hostPause = {
  ...playback,
  status: "paused",
  playbackRev: 2,
  anchorPositionMs: 15_250,
  anchorServerTimeMs: 24_250,
} as const;

const afterCorrections = async (state: number) => {
  const { player, start, stream, clock, network, reports } = await room();
  const transition = (next: number) => {
    player.playbackState = next;
    player.emit("playbackStateDidChange");
  };
  await start();
  const seek = player.seekToTime.bind(player);
  const corrections: number[] = [];
  player.seekToTime = async (seconds) => {
    corrections.push(clock.now());
    transition(6);
    await seek(seconds);
    transition(2);
  };

  // Two two-second stalls create real same-sign drift. Deliver each armed
  // deadline on the same local clock, without touching follower memory.
  const changes = new Map([
    [3500, 8],
    [5500, 2],
    [9500, 8],
    [11_500, 2],
    [14_000, state],
  ]);
  let scheduled = 0;
  const advance = async (until: number): Promise<void> => {
    if (clock.now() >= until) {
      return;
    }
    for (const wait of network.waits.slice(scheduled)) {
      if (!wait.signal.aborted) {
        clock.schedule(clock.now() + wait.ms, wait.resolve);
      }
    }
    scheduled = network.waits.length;
    if (player.playbackState === 2) {
      player.currentPlaybackTime += 0.25;
    }
    clock.advanceTo(clock.now() + 250);
    const change = changes.get(clock.now());
    if (change !== undefined) {
      transition(change);
    }
    player.emit("playbackTimeDidChange");
    await settled();
    return advance(until);
  };
  await advance(14_250);
  const pause = async () => {
    stream.push(commit(6, { playback: hostPause, upsertMembers: members }));
    await settled();
  };
  return { advance, corrections, pause, player, reports, stream, transition };
};

test.each(transient)(
  "host pause during $event after two drift corrections survives recovery",
  async ({ state }) => {
    const { advance, corrections, pause, player, reports, transition } =
      await afterCorrections(state);
    expect(corrections).toEqual([6250, 12_250]);
    await pause();
    expect(player.playbackState).toBe(4);
    await advance(14_500);
    if (player.nowPlayingItem && player.playbackState !== 3) {
      transition(2);
    }
    await advance(30_000);
    expect(player.playbackState).toBe(4);
    expect(player.calls.slice(5)).toEqual(["stop"]);
    expect(reports.some(({ sync }) => sync === "blocked")).toBe(false);
  }
);

test("host resume after a stop requeues at the room position during cooldown", async () => {
  const { advance, pause, player, stream } = await afterCorrections(8);
  await pause();
  expect(player.nowPlayingItem).toBeNull();
  await advance(14_500);
  stream.push(
    commit(7, {
      playback: {
        ...hostPause,
        status: "playing",
        playbackRev: 3,
        anchorServerTimeMs: 24_500,
      },
      upsertMembers: members,
    })
  );
  await settled();
  const position = player.currentPlaybackTime;
  expect(position).toBeGreaterThanOrEqual(15.25);
  expect(position).toBeLessThanOrEqual(15.35);
  expect(player.calls.slice(5)).toEqual([
    "stop",
    { song: "123", startTime: position },
    position,
    "play",
  ]);
  expect(player.playbackState).toBe(2);
});

test("host pause verifies an ineffective stop before the next clock tick", async () => {
  const { pause, player } = await afterCorrections(8);
  const stop = player.stop.bind(player);
  player.stop = () => {
    player.stop = stop;
    player.playbackState = 2;
    return Promise.resolve();
  };
  await pause();
  expect(player.playbackState).toBe(4);
  expect(player.nowPlayingItem).toBeNull();
});

test("host pause leaves a foreign buffering recording untouched", async () => {
  const { pause, player } = await afterCorrections(8);
  player.nowPlayingItem = { id: "other" };
  await pause();
  expect(player.calls).toHaveLength(5);
  expect(player.nowPlayingItem.id).toBe("other");
});

test.each(transient)(
  "LEASE_LOST during $event prevents media recovery",
  async ({ state }) => {
    const { clock, start, stream, player, reports } = await room();
    await start();
    clock.advanceTo(900);
    player.playbackState = state;
    player.emit("playbackStateDidChange");
    const count = reports.length;
    stream.push(LEASE_LOST);
    await settled();
    await waitForRelease(player);
    // An unpaused element resumes on canplay/seeked unless it was unloaded.
    if (player.nowPlayingItem && player.playbackState !== 3) {
      player.playbackState = 2;
    }
    player.emit("playbackStateDidChange");
    expect(player.playbackState).toBe(4);
    expect(player.nowPlayingItem).toBeNull();
    expect(player.calls.slice(3)).toEqual(["stop"]);
    expect(reports).toHaveLength(count);
  }
);

test("room exit verifies stop and retries a still-running element", async () => {
  const { player, session, start } = await room();
  await start();
  player.playbackState = 6;
  const stop = player.stop.bind(player);
  let attempts = 0;
  player.stop = () => {
    attempts += 1;
    if (attempts === 1) {
      player.playbackState = 2;
      return Promise.resolve();
    }
    return stop();
  };
  session.follow(null);
  await waitForRelease(player);
  expect(attempts).toBe(2);
  expect(player.playbackState).toBe(4);
});

test("paused takeover never owns a manually started former binding", async () => {
  const { player, network, stream, clock, loop } = await room();
  stream.push(LEASE_LOST);
  await settled();
  loop.takeOver(() => Promise.resolve(player));
  const replacement = await network.nextFeed();
  const paused = { ...playback, status: "paused" } as const;
  replacement.push(
    snapshot({
      members,
      binding,
      playback: paused,
      leaseId: "22222222-2222-4222-8222-222222222222",
    })
  );
  await settled();
  clock.advanceTo(12_000);
  replacement.push(
    commit(6, {
      upsertMembers: members,
      binding: { ...binding, providerTrackId: "456" },
      playback: {
        ...paused,
        anchorPositionMs: 0,
        currentItemId: "next",
        playbackRev: 2,
        queueVersion: 2,
      },
    })
  );
  await settled();
  clock.advanceTo(15_000);
  player.nowPlayingItem = { id: "123" };
  player.playbackState = 2;
  player.emit("nowPlayingItemDidChange");
  clock.advanceTo(16_000);
  player.currentPlaybackTime = 1;
  player.emit("playbackTimeDidChange");
  replacement.push(LEASE_LOST);
  await settled();
  await waitForRelease(player);
  expect(player.calls).toEqual([]);
  expect(player.playbackState).toBe(2);
});

test("a matching recording already playing on arrival is adopted", async () => {
  const { player, start, loop } = await room();
  player.nowPlayingItem = { id: "123" };
  player.currentPlaybackTime = 1;
  player.playbackState = 2;
  await start();
  loop.stop();
  await waitForRelease(player);
  expect(player.calls).toEqual(["pause"]);
  expect(player.playbackState).toBe(3);
});

test("manual play of the paused binding after empty arrival stays unowned", async () => {
  const { player, start, stream, loop } = await room();
  stream.push(
    commit(6, {
      playback: { ...playback, status: "paused" },
      upsertMembers: members,
    })
  );
  await settled();
  await start();
  player.nowPlayingItem = { id: "123" };
  player.playbackState = 2;
  player.emit("nowPlayingItemDidChange");
  loop.stop();
  await waitForRelease(player);
  expect(player.calls).toEqual([]);
  expect(player.playbackState).toBe(2);
});

test("a resolved no-op pause escalates to stop while playback is live", async () => {
  const { start, player, loop } = await room();
  await start();
  player.pause = () => Promise.resolve();
  loop.stop();
  await waitForRelease(player);
  expect(player.calls.slice(3)).toEqual(["stop"]);
  expect(player.playbackState).toBe(4);
});

test("stream end and provider change both stop the old player", async () => {
  const ended = await room();
  const switched = await room();
  await Promise.all([ended.start(), switched.start()]);
  ended.stream.end();
  switched.stream.push(
    commit(6, { upsertMembers: [member("me", { provider: "spotify" })] })
  );
  await settled();
  expect(ended.player.calls.slice(2)).toEqual(["play", "pause"]);
  expect(switched.player.calls.slice(2)).toEqual(["play", "pause"]);
});

test("a new owner waits for the old player's late effect and pause", async () => {
  const pending = Promise.withResolvers<void>();
  const first = await room();
  const { player } = first;
  const play = player.play.bind(player);
  player.play = async () => {
    await pending.promise;
    await play();
  };
  await first.start();
  first.loop.stop();
  const second = await room(player);
  const started = second.start();
  await settled();
  expect(player.calls).toHaveLength(2);
  pending.resolve();
  await started;
  expect(player.calls.slice(2)).toEqual([
    "play",
    "pause",
    { song: "123", startTime: 1.1 },
    1.1,
    "play",
  ]);
  expect(player.playbackState).toBe(2);
});

test("LEASE_LOST silences playback once without waiting for cooldown", async () => {
  const { start, stream, player, reports, loop } = await room();
  await start();
  const count = reports.length;
  stream.push(LEASE_LOST);
  await settled();
  expect(player.playbackState).toBe(3);
  player.emit("playbackTimeDidChange");
  loop.stop();
  expect(player.calls.slice(2)).toEqual(["play", "pause"]);
  expect(reports).toHaveLength(count);
});

test("room exit and unmount share one physical stop", async () => {
  const { start, session, player, loop } = await room();
  await start();
  session.follow(null);
  loop.stop();
  await settled();
  expect(player.calls.slice(2)).toEqual(["play", "pause"]);
  expect(player.playbackState).toBe(3);
});

test("teardown leaves a foreign recording alone", async () => {
  const { start, loop, player } = await room();
  await start();
  player.nowPlayingItem = { id: "another" };
  loop.stop();
  await settled();
  expect(player.calls).toHaveLength(3);
  expect(player.playbackState).toBe(2);
});

test("a late play after LEASE_LOST is immediately paused without reporting", async () => {
  const pending = Promise.withResolvers<void>();
  const { start, stream, player, reports } = await room();
  const play = player.play.bind(player);
  player.play = async () => {
    await pending.promise;
    await play();
  };
  await start();
  stream.push(LEASE_LOST);
  await settled();
  const count = reports.length;
  pending.resolve();
  await settled();
  expect(player.calls.slice(2)).toEqual(["play", "pause"]);
  expect(player.playbackState).toBe(3);
  expect(reports).toHaveLength(count);
});

test("Reprendre ici resumes at the fresh lease's current position", async () => {
  const { start, stream, player, network, clock, loop, reports } = await room();
  await start();
  stream.push(LEASE_LOST);
  await settled();
  loop.takeOver(() => Promise.resolve(player));
  const replacement = await network.nextFeed();
  clock.advanceTo(9000);
  expect(player.playbackState).toBe(3);
  const leaseId = "22222222-2222-4222-8222-222222222222";
  replacement.push(snapshot({ binding, playback, members, leaseId }));
  await settled();
  expect(player.calls.slice(3)).toEqual([
    "pause",
    { song: "123", startTime: 10.1 },
    10.1,
    "play",
  ]);
  expect(reports.at(-1)?.leaseId).toBe(leaseId);
});

test("gesture starts on server time and reports integer drift without echo", async () => {
  const { player, reports, start, stream, clock } = await room();
  expect(player.calls).toEqual([]);
  expect(reports.map((r) => r.sync)).toEqual(["needsGesture"]);
  await start();
  expect(player.calls[1]).toBe(1.1);
  clock.advanceTo(300.5);
  player.currentPlaybackTime = 1.3;
  player.emit("playbackTimeDidChange");
  expect(reports.at(-1)).toMatchObject({
    sync: "synced",
    driftMs: -1,
    observedAtMs: 10_299,
    leaseId: LEASE,
  });
  const count = reports.length;
  stream.push(commit(6, { playback, upsertMembers: members }));
  await settled();
  expect(reports).toHaveLength(count);
  expect(reports.every((r) => Number.isInteger(r.observedAtMs))).toBe(true);
});

test("wake defers pause on unavailable and next occurrence resumes", async () => {
  const { player, reports, start, network, stream, clock } = await room();
  await start();
  stream.push(commit(6, { playback, binding: null, upsertMembers: members }));
  await settled();
  expect(reports.at(-1)?.sync).toBe("unavailable");
  expect(player.calls.at(-1)).toBe("play");
  const wake = network.waits.find((wait) => !wait.signal.aborted);
  expect(wake?.ms).toBe(250);
  clock.advanceTo(250);
  wake?.resolve();
  await settled();
  expect(player.calls.at(-1)).toBe("pause");
  clock.advanceTo(500);
  stream.push(
    commit(7, {
      playback: { ...playback, currentItemId: "next", playbackRev: 2 },
      binding,
      upsertMembers: members,
    })
  );
  await settled();
  expect(player.calls.at(-1)).toBe("play");
});

test("LEASE_LOST cancels an in-flight launch, events and deadlines", async () => {
  const pending = Promise.withResolvers<void>();
  const { start, stream, player, network, reports } = await room(
    musicKit(pending.promise)
  );
  await start();
  player.emit("playbackStateDidChange");
  expect(reports.at(-1)?.sync).toBe("buffering");
  stream.push(LEASE_LOST);
  await settled();
  const count = reports.length;
  pending.resolve();
  player.emit("playbackTimeDidChange");
  stream.push(commit(6, { playback, upsertMembers: members }));
  await start();
  expect(player.calls).toEqual([{ song: "123", startTime: 1.1 }, "pause"]);
  expect(reports).toHaveLength(count);
  expect(network.opened()).toBe(1);
  expect(network.waits.every((wait) => wait.signal.aborted)).toBe(true);
});

test("authorization and playback failure both allow explicit retry", async () => {
  const { loop, player, states, start } = await room();
  await loop.start(() => Promise.reject(new Error("refused")));
  expect(states.at(-1)).toBe("failed");
  await start();
  expect(states.at(-1)).toBe("playing");
  player.emit("mediaPlaybackError");
  expect(states.at(-1)).toBe("failed");
  expect(player.calls.slice(2)).toEqual(["play", "pause"]);
  await start();
  expect(states.at(-1)).toBe("playing");
  loop.stop();
  player.emit("mediaPlaybackError");
  await start();
  expect(player.calls.slice(4)).toEqual([
    { song: "123", startTime: 1.1 },
    1.1,
    "play",
    "pause",
  ]);
});
