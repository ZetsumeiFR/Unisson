import { expect, test } from "bun:test";
import type { Observation } from "./adapter";
import type { FollowerMemory, FollowerTarget } from "./follower";
import { decide } from "./follower";
import { FakeClock, FakeProvider } from "./testing";

const song = {
  provider: "spotify",
  providerTrackId: "song",
  providerDurationMs: 210_000,
} as const;
const auto = { ...song, providerTrackId: "auto" };
const chosen = { ...song, providerTrackId: "chosen" };
const incoming = { ...song, providerTrackId: "incoming" };
const caps = {
  initialLatencyMs: 500,
  minCommandIntervalMs: 250,
  observationStalenessMs: 250,
  reportsState: true,
  seekGranularityMs: 1,
};
const cold = {
  status: "syncing",
  offsetMs: null,
  uncertaintyMs: null,
} as const;
const first = {
  binding: song,
  clock: { status: "ready", offsetMs: 0, uncertaintyMs: 0 },
  playback: {
    currentItemId: "a",
    status: "playing",
    anchorPositionMs: 0,
    anchorServerTimeMs: 0,
    canonicalDurationMs: 213_000,
    playbackRev: 1,
    queueVersion: 1,
    rate: 1,
  },
} as const;
const second = {
  ...first,
  playback: {
    ...first.playback,
    currentItemId: "b",
    playbackRev: 2,
    anchorServerTimeMs: 213_000,
  },
};

const follower = () => {
  let memory: FollowerMemory | undefined;
  return (
    room: FollowerTarget,
    now: number,
    ...batch: (Observation | null)[]
  ) => {
    const result = decide(room, batch, caps, memory, now);
    ({ memory } = result);
    return result;
  };
};

const playerAtTail = async (
  effectMs = 500,
  initial: FollowerTarget = first
) => {
  const step = follower();
  const clock = FakeClock();
  const provider = new FakeProvider(clock, caps, {
    ackMs: 10,
    effectMs,
    rttMs: 200,
  });
  const acks: Promise<void>[] = [];
  const apply = (
    room: FollowerTarget,
    now: number,
    ...batch: Observation[]
  ) => {
    clock.advanceTo(now);
    const result = step(room, now, ...batch);
    const [action] = result.actions;
    if (action) {
      if (result.actions.length !== 1 || action.type !== "play") {
        throw new Error("Unexpected correction during provider handoff");
      }
      acks.push(provider.play(action.ref, action.positionMs));
    }
    return result.sync;
  };
  const observe = async (ms: number) => {
    clock.advanceTo(ms - 100);
    const pending = provider.observe();
    clock.advanceTo(ms + 100);
    await Promise.all(acks.splice(0));
    const sample = await pending;
    if (!sample) {
      throw new Error("Expected physical provider progress");
    }
    return sample;
  };
  const poll = async (room: FollowerTarget, ms: number) =>
    apply(room, ms + 100, await observe(ms));
  apply(initial, 0);
  await poll(initial, 600);
  await poll(initial, 10_600);
  apply(initial, 210_000);
  return { apply, clock, observe, poll, provider };
};

test("the outgoing end before replay effect cannot hide two manual switches", async () => {
  const { apply, clock, observe, poll, provider } = await playerAtTail();
  apply(second, 213_000);
  const previous = await observe(213_100);
  expect(previous).toMatchObject({
    track: song,
    positionMs: 210_000,
    phase: "ended",
  });
  const early = apply(second, 213_200, previous);
  const started = await poll(second, 223_100);
  const aligned = await poll(second, 233_100);
  clock.advanceTo(234_000);
  provider.manualChange(chosen, 5000);
  const suspect = await poll(second, 243_100);
  const diverged = await poll(second, 253_100);
  const third = {
    ...second,
    binding: incoming,
    playback: {
      ...second.playback,
      currentItemId: "c",
      playbackRev: 3,
      anchorServerTimeMs: 254_000,
    },
  };
  const handoff = apply(third, 254_000);
  expect(await observe(254_700)).toMatchObject({
    track: chosen,
    positionMs: 25_700,
    phase: "playing",
  });
  expect([early, started, aligned, suspect, diverged, handoff]).toEqual([
    "settling",
    "syncing",
    "synced",
    "syncing",
    "diverged",
    "diverged",
  ]);
  expect(provider.commands).toEqual([
    { type: "play", ref: song, atMs: 0, positionMs: 500 },
    { type: "play", ref: song, atMs: 213_000, positionMs: 500 },
  ]);
});

test.each(["unknown", "buffering"] as const)(
  "known autoplay survives %s during a cold-clock host pause",
  async (phase) => {
    const { apply, clock, observe, poll, provider } = await playerAtTail();
    clock.advanceTo(210_001);
    provider.manualChange(auto, 0);
    expect(await poll(first, 211_000)).toBe("waitingTail");
    const pause = {
      ...first,
      playback: {
        ...first.playback,
        status: "paused",
        playbackRev: 2,
        anchorPositionMs: 211_500,
        anchorServerTimeMs: 211_500,
      },
    } as const;
    apply(pause, 211_500);
    const physical = await observe(241_000);
    expect(physical).toMatchObject({ track: auto, positionMs: 30_999 });
    apply({ ...pause, clock: cold }, 241_100, {
      ...physical,
      phase,
      isPlaying: false,
    });
    const resume = {
      ...first,
      playback: {
        ...pause.playback,
        status: "playing",
        playbackRev: 3,
        anchorServerTimeMs: 269_500,
      },
    } as const;
    apply(resume, 269_500);
    const next = {
      ...second,
      binding: incoming,
      playback: {
        ...second.playback,
        playbackRev: 4,
        anchorServerTimeMs: 271_000,
      },
    };
    const boundary = await poll(next, 271_000);
    await poll(next, 281_000);
    expect(await observe(291_000)).toMatchObject({
      track: incoming,
      phase: "playing",
      positionMs: 20_000,
    });
    expect(boundary).toBe("settling");
    expect(provider.commands.at(-1)).toEqual({
      type: "play",
      ref: incoming,
      positionMs: 600,
      atMs: 271_100,
    });
  }
);

const sample = (
  ms: number,
  positionMs: number,
  track: Observation["track"] = song,
  phase: Observation["phase"] = "playing"
): Observation => ({
  track,
  phase,
  isPlaying: phase === "playing",
  measuredAtMs: ms,
  positionMs,
  sampleN: ms,
  uncertaintyMs: 100,
});

const alignedFollower = () => {
  const step = follower();
  step(first, 0);
  step(first, 1100, sample(500, 500), sample(1000, 1000));
  return step;
};

test.each(["unknown", "buffering"] as const)(
  "%s cannot turn continuous autoplay into a manual switch",
  (phase) => {
    const step = alignedFollower();
    step(first, 211_100, sample(211_000, 999, auto));
    const ambiguous = step(first, 212_100, sample(212_000, 1999, auto, phase));
    expect([ambiguous.sync, ambiguous.actions]).toEqual(["waitingTail", []]);
    const boundary = step(second, 213_100, sample(213_000, 2999, auto));
    const loading = step(second, 213_400, sample(213_300, 3299, auto));
    expect(boundary.actions).toEqual([
      { type: "play", ref: song, positionMs: 600 },
    ]);
    expect([loading.sync, loading.actions]).toEqual(["settling", []]);
  }
);

test.each(["playing", "paused", "ended"] as const)(
  "a previous %s sample cannot settle a replay but the player remains ours",
  (phase) => {
    const step = alignedFollower();
    step(second, 213_000);
    const stale = step(
      second,
      213_450,
      sample(213_100, 209_900, song, phase),
      sample(213_350, 210_000, song, phase)
    );
    expect([stale.sync, stale.actions]).toEqual(["settling", []]);
    expect(step({ ...second, binding: null }, 213_480).actions).toEqual([
      { type: "pause" },
    ]);
    const loading = step(
      { ...second, binding: null },
      214_100,
      sample(213_700, 0, auto),
      sample(214_000, 300, auto)
    );
    // Paused before the end is not a credible auto-advance.
    expect(loading.sync).toBe(phase === "paused" ? "diverged" : "unavailable");
  }
);

test("an outgoing end in the handoff batch is not evidence that the next item ended", () => {
  const step = alignedFollower();
  const boundary = step(
    second,
    213_100,
    sample(213_000, 210_000, song, "ended")
  );
  expect(boundary.actions).toEqual([
    { type: "play", ref: song, positionMs: 600 },
  ]);
});

test("a stale end after the latency estimate still cannot start a phantom tail", () => {
  const step = alignedFollower();
  step(second, 213_000);
  const stale = step(
    { ...second, clock: cold },
    213_900,
    sample(213_600, 210_000, song, "ended"),
    null,
    sample(213_800, 210_000, song, "buffering")
  );
  expect(stale.sync).toBe("syncing");
  const active = step(
    second,
    215_100,
    sample(214_000, 600),
    sample(215_000, 1600)
  );
  expect([active.sync, active.actions]).toEqual(["synced", []]);
  expect(step(second, 216_100, sample(216_000, 0, chosen)).actions).toEqual([]);
  expect(step(second, 217_100, sample(217_000, 1000, chosen)).sync).toBe(
    "diverged"
  );
});

test("fresh progress supersedes an old end; a real early end still waits", () => {
  const step = alignedFollower();
  step(first, 150_100, sample(150_000, 210_000, song, "ended"));
  const playing = step(
    first,
    152_100,
    sample(151_000, 151_000),
    sample(152_000, 152_000)
  );
  expect(playing.sync).toBe("synced");
  const ended = step(first, 209_500, sample(209_400, 210_000, song, "ended"));
  expect(ended.sync).toBe("waitingTail");
  const autoplay = step(
    first,
    209_900,
    sample(209_600, 100, auto),
    sample(209_800, 300, auto)
  );
  expect(autoplay.sync).toBe("waitingTail");
  expect(step(second, 213_000).actions[0]?.type).toBe("play");
});

test("ambiguous tail and boundary batches preserve the confirmed autoplay identity", () => {
  for (const track of [auto, song, chosen, null]) {
    const step = alignedFollower();
    step(
      first,
      212_900,
      sample(211_000, 999, auto),
      sample(212_000, 1999, track, "unknown"),
      sample(212_400, 210_000, song, "ended"),
      sample(212_800, 2799, track, "buffering")
    );
    const deferred = step(
      second,
      213_100,
      sample(213_000, 2999, auto, "buffering")
    );
    expect(deferred.actions).toEqual([]);
    const clear = step(second, 213_400, sample(213_300, 3299, auto));
    expect(clear.actions).toEqual([
      { type: "play", ref: song, positionMs: 900 },
    ]);
  }
});

test("a second title after our end is still free-running playback", () => {
  for (const phase of ["unknown", "buffering", "ended"] as const) {
    const step = alignedFollower();
    step(first, 210_600, sample(210_500, 499, auto));
    step(first, 211_100, sample(211_000, 999, auto, phase));
    const suspect = step(first, 211_500, sample(211_400, 0, chosen));
    expect(suspect.actions).toEqual([]);
    const secondChoice = step(
      { ...first, clock: cold },
      212_600,
      sample(211_800, 400, chosen, "buffering"),
      sample(212_500, 1100, chosen)
    );
    expect(secondChoice.sync).toBe("waitingTail");
    const boundary = step(second, 213_000);
    expect([boundary.sync, boundary.actions]).toEqual([
      "settling",
      [{ type: "play", ref: song, positionMs: 500 }],
    ]);
  }
});

test("a fresh post-end title after uncertainty permits exactly one handoff", () => {
  const step = alignedFollower();
  step(first, 211_100, sample(211_000, 999, auto));
  step(first, 212_100, sample(212_000, 0, chosen, "unknown"));
  const handoff = step(second, 213_100, sample(213_000, 1000, chosen));
  expect(handoff.actions).toEqual([
    { type: "play", ref: song, positionMs: 600 },
  ]);
  const loading = step(second, 213_400, sample(213_300, 1300, chosen));
  expect([loading.sync, loading.actions]).toEqual(["settling", []]);
});

test("sparse polling must not lengthen the provider's replay startup window", () => {
  const step = follower();
  step(first, 0);
  step(first, 10_100, sample(10_000, 10_000));
  const replay = step(second, 213_000);
  expect(replay.actions).toEqual([
    { type: "play", ref: song, positionMs: 500 },
  ]);
  step(second, 213_700, sample(213_600, 600));
  const changed = step(
    second,
    216_100,
    sample(215_000, 0, chosen),
    sample(216_000, 1000, chosen)
  );
  expect([changed.sync, changed.actions]).toEqual(["diverged", []]);
});

test("a late end from the previous run cannot jump over 208 seconds of replay", () => {
  const step = alignedFollower();
  step(second, 213_000);
  const confirmed = step(
    second,
    214_100,
    sample(213_600, 600),
    sample(214_000, 1000)
  );
  expect(confirmed.sync).toBe("synced");
  const impossible = step(
    second,
    214_300,
    sample(214_200, 210_000, song, "ended")
  );
  const manual = step(
    second,
    216_100,
    sample(215_000, 0, chosen),
    sample(216_000, 1000, chosen)
  );
  expect(manual.sync).toBe("diverged");
  expect([impossible.sync, impossible.actions]).toEqual(["synced", []]);
});

test("a credible early end is reversible when playback resumes before the tail", () => {
  const step = alignedFollower();
  const ended = step(first, 209_100, sample(209_000, 210_000, song, "ended"));
  expect(ended.sync).toBe("waitingTail");
  const resumed = step(
    first,
    209_900,
    sample(209_400, 209_400),
    sample(209_800, 209_800)
  );
  expect([resumed.sync, resumed.actions]).toEqual(["synced", []]);
});

test("the first poll may report a real early end without granting ownership", () => {
  const step = follower();
  step(first, 0);
  const ended = step(first, 209_900, sample(209_800, 210_000, song, "ended"));
  expect([ended.sync, ended.actions]).toEqual(["waitingTail", []]);
  expect(step({ ...first, binding: null }, 210_100).actions).toEqual([]);
});

test("a fast physical restart is visible before the expected latency", async () => {
  const { apply, clock, observe, poll, provider } = await playerAtTail(200);
  apply(second, 213_000);
  const restarted = await observe(213_250);
  expect(restarted).toMatchObject({ phase: "playing", positionMs: 475 });
  apply(second, 213_350, restarted);
  const aligned = await poll(second, 213_450);
  clock.advanceTo(215_000);
  provider.manualChange(chosen, 0);
  await poll(second, 216_000);
  const manual = await poll(second, 217_000);
  expect([aligned, manual]).toEqual(["synced", "diverged"]);
});

test("a slow replay cannot settle from the still-running longer recording", async () => {
  const binding = { ...song, providerDurationMs: 216_000 };
  const { apply, observe, poll } = await playerAtTail(900, {
    ...first,
    binding,
  });
  const repeat = { ...second, binding };
  apply(repeat, 213_000);
  const previous = await observe(213_600);
  expect(previous).toMatchObject({ phase: "playing", positionMs: 213_200 });
  expect(apply(repeat, 213_700, previous)).toBe("settling");
  expect(await poll(repeat, 213_800)).toBe("settling");
  expect(await poll(repeat, 214_000)).toBe("syncing");
});
