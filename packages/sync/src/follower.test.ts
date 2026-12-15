import { expect, test } from "bun:test";
import type { Observation } from "./adapter";
import type { FollowerMemory, FollowerTarget } from "./follower";
import { decide } from "./follower";
import type { PlaybackState } from "./playback";
import { positionAt } from "./playback";

const binding = {
  provider: "spotify",
  providerTrackId: "song",
  providerDurationMs: 210_000,
} as const;
const other = { ...binding, providerTrackId: "other" };
const playback = {
  status: "playing",
  currentItemId: "a",
  canonicalDurationMs: 213_000,
  anchorPositionMs: 0,
  anchorServerTimeMs: 0,
  rate: 1,
  queueVersion: 1,
  playbackRev: 1,
} as const;
const target = {
  binding,
  playback,
  clock: { status: "ready", offsetMs: 0, uncertaintyMs: 0 },
} as const;
const next = {
  ...target,
  playback: {
    ...playback,
    currentItemId: "b",
    playbackRev: 2,
    anchorServerTimeMs: 213_000,
  },
};
const caps = {
  initialLatencyMs: 500,
  seekGranularityMs: 1,
  minCommandIntervalMs: 250,
  observationStalenessMs: 250,
  reportsState: true,
};
const sample = (
  ms: number,
  drift = 0,
  patch: Partial<Observation> = {}
): Observation => ({
  track: binding,
  isPlaying: true,
  phase: "playing",
  measuredAtMs: ms,
  positionMs: ms + drift,
  sampleN: ms,
  uncertaintyMs: 100,
  ...patch,
});
const pair = (drift: number, end = 11_000) => [
  sample(end - 750, drift),
  sample(end, drift),
];
const follow = (
  observations: (Observation | null)[],
  now = 11_000,
  memory?: FollowerMemory
) => decide(target, observations, caps, memory, now);
const paused = (ms: number) =>
  sample(ms, 0, { phase: "paused", isPlaying: false });
const aligned = () => {
  const start = follow([], 0);
  const settled = follow([sample(500)], 600, start.memory);
  return follow([sample(1000)], 1100, settled.memory);
};

test("dérive retardée mais à l'heure sans seek", () => {
  const result = follow(pair(0), 15_000);
  expect(result.actions).toEqual([]);
  expect(result.sync).toBe("synced");
});
test("1500 exact", () => {
  expect(follow(pair(-1500)).actions).toEqual([]);
});
test("deux violations -> un seek", () => {
  const first = follow([sample(10_250, 1501)], 10_250);
  expect(first.actions).toEqual([]);
  expect(follow([sample(11_000, 1501)], 11_000, first.memory).actions).toEqual([
    { type: "seek", positionMs: 11_500 },
  ]);
});
const grid = { ...caps, seekGranularityMs: 1000 };
test("12 650 ms -> 13 s sur grille 1 s", () => {
  expect(decide(target, pair(-2000), grid, undefined, 12_150).actions).toEqual([
    { type: "seek", positionMs: 13_000 },
  ]);
});
test("jamais de seek à la durée", () => {
  expect(
    decide(target, pair(-2000, 209_400), grid, undefined, 209_400).actions
  ).toEqual([{ type: "seek", positionMs: 209_000 }]);
});
test("210 s vs 213 s attend 3 s", () => {
  const tail = follow(
    [sample(210_000, 0, { phase: "ended", isPlaying: false })],
    210_000
  );
  expect(tail.sync).toBe("waitingTail");
  expect(follow([], 212_999, tail.memory).sync).toBe("waitingTail");
});
test("inverse coupe", () => {
  const long = {
    ...target,
    binding: { ...binding, providerDurationMs: 215_000 },
  };
  const start = decide(long, [], caps, undefined, 0);
  expect(
    decide(long, [sample(213_000)], caps, start.memory, 213_000).actions
  ).toEqual([{ type: "pause" }]);
});
test("binding manquant", () => {
  const missing = { ...next, binding: null };
  const free = decide(missing, [], caps, undefined, 213_000);
  expect(free.sync).toBe("unavailable");
  expect(free.actions).toEqual([]);
  expect(decide(missing, [], caps, aligned().memory, 213_000).actions).toEqual([
    { type: "pause" },
  ]);
});
test("null progress", () => {
  const result = follow([null]);
  expect(result.actions).toEqual([]);
  expect(result.sync).toBe("syncing");
});
test("changement manuel collant", () => {
  const first = follow(
    [sample(9000, 0, { track: other })],
    9000,
    aligned().memory
  );
  expect(first.actions).toEqual([]);
  expect(first.sync).toBe("syncing");
  const second = follow(
    [sample(10_000, 0, { track: other })],
    10_000,
    first.memory
  );
  expect(second.sync).toBe("diverged");
  expect(decide(next, [], caps, second.memory, 213_000).sync).toBe("diverged");
  expect(
    decide({ ...next, rejoin: true }, [], caps, second.memory, 213_000)
      .actions[0]?.type
  ).toBe("play");
});
test("identité attendue pendant chargement non confondue", () => {
  const loading = [100, 200].map((ms) =>
    sample(ms, 0, { track: other, phase: "buffering" })
  );
  const result = follow([...loading, ...pair(0)], 11_000, follow([], 0).memory);
  expect(result.sync).toBe("synced");
});
test("complétion obsolète ne marque pas synced", () => {
  const current = follow([sample(11_000)]);
  const late = sample(10_000, 0, { sampleN: 12_000 });
  expect(follow([late, sample(11_000)], 12_000, current.memory).sync).toBe(
    "syncing"
  );
});
test("Spotify (RTT 200 ms, `observationStalenessMs` 250) à dérive 0 atteint `synced` en 2 échantillons", () => {
  const first = follow([sample(10_000)], 10_100);
  expect(first.sync).toBe("syncing");
  expect(follow([sample(11_000)], 11_100, first.memory).sync).toBe("synced");
});
test("Spotify à dérive 600 ms reste synced", () => {
  expect(follow(pair(600)).sync).toBe("synced");
});
test("échantillon avec U > 500 inconclusif", () => {
  const uncertain = sample(10_500, 0, { uncertaintyMs: 251 });
  expect(follow([sample(10_000), uncertain]).sync).toBe("syncing");
  expect(
    follow([sample(10_000, 1700), uncertain, sample(11_000, 1700)]).actions[0]
      ?.type
  ).toBe("seek");
});
test("autoplay Spotify d'un autre titre pendant `waitingTail` ne compte pas comme divergence et n'empêche pas le `play` de la frontière suivante", () => {
  const autoplay = [211_000, 212_000].map((ms) =>
    sample(ms, 0, { track: other })
  );
  const tail = follow(autoplay, 212_000, follow([], 0).memory);
  expect(tail.sync).toBe("waitingTail");
  expect(
    decide(next, autoplay, caps, tail.memory, 213_000).actions[0]?.type
  ).toBe("play");
});
test("opposite signs cancel a violation", () => {
  expect(follow([sample(9000, 1600), sample(11_000, -1600)]).actions).toEqual(
    []
  );
});
test("749 ms is too close even on delayed delivery", () => {
  expect(follow([sample(9000, 1600), sample(9749, 1600)]).actions).toEqual([]);
});
test("unknown phase and unmeasured RTT cannot trigger correction", () => {
  expect(
    follow([
      sample(8000, 1600),
      sample(9000, 1600, { phase: "unknown" }),
      sample(10_000, 1600, { uncertaintyMs: null }),
    ]).actions
  ).toEqual([]);
});
test("settling starts five quiet seconds and updates latency by a quarter", () => {
  const launched = follow([], 0);
  const quiet = follow(
    [sample(900, -400), ...pair(1800, 5899)],
    5899,
    launched.memory
  );
  expect(quiet.actions).toEqual([]);
  expect(follow(pair(1800, 7000), 7000, quiet.memory).actions).toEqual([
    { type: "seek", positionMs: 7600 },
  ]);
});
test("third automatic correction blocked until rolling window expires", () => {
  const first = follow(pair(2000));
  const again = (ms: number, memory: FollowerMemory) =>
    follow([sample(ms - 6000), ...pair(2000, ms)], ms, memory);
  const second = again(18_000, first.memory);
  expect(second.actions[0]?.type).toBe("seek");
  const third = again(25_000, second.memory);
  expect(third.sync).toBe("blocked");
  expect(third.actions).toEqual([]);
  expect(
    follow(pair(2000, 41_000), 41_000, third.memory).actions[0]?.type
  ).toBe("seek");
});
test("a paused arrival never starts the provider", () => {
  const stopped = { ...playback, status: "paused" } as const;
  expect(
    decide({ ...target, playback: stopped }, [], caps, undefined, 0).actions
  ).toEqual([]);
});
test("new occurrence of the same song plays from its own anchor", () => {
  const start = follow([], 0);
  expect(decide(next, [], caps, start.memory, 214_000).actions).toEqual([
    { type: "play", ref: binding, positionMs: 1500 },
  ]);
});
test("a missing binding never pauses a newly observed unrelated title", () => {
  const start = follow([], 0);
  const unrelated = sample(1000, 0, { track: other });
  expect(
    decide({ ...target, binding: null }, [unrelated], caps, start.memory, 1000)
      .actions
  ).toEqual([]);
});
test("a timer tick leaves an already aligned provider alone", () => {
  expect(follow([], 12_000, follow(pair(0)).memory).actions).toEqual([]);
});
test("an early local ended event stays waiting through timer ticks", () => {
  const end = sample(209_800, 0, { phase: "ended", isPlaying: false });
  const tail = follow([end], 209_800);
  expect(follow([], 209_900, tail.memory).sync).toBe("waitingTail");
});

test("hold needs two accurate reports but never seeks a paused player", () => {
  const room = {
    ...target,
    playback: {
      ...playback,
      status: "paused",
      anchorPositionMs: 2000,
      anchorServerTimeMs: 2000,
      playbackRev: 2,
    },
  } as const;
  const stop = decide(room, [], caps, aligned().memory, 2000);
  const onTarget = (ms: number) => ({ ...paused(ms), positionMs: 2000 });
  const first = decide(room, [onTarget(2600)], caps, stop.memory, 2700);
  expect(first.sync).toBe("syncing");
  const second = decide(room, [onTarget(3400)], caps, first.memory, 3500);
  expect(second.sync).toBe("synced");
  const drift = decide(
    room,
    [paused(9000), paused(10_000)],
    caps,
    second.memory,
    10_100
  );
  expect([drift.sync, drift.actions]).toEqual(["syncing", []]);
});
test.each(["null", "stale"])(
  "unavailable never pauses foreign playback after a %s completion",
  (suffix) => {
    const skip = {
      ...target,
      binding: null,
      playback: {
        ...playback,
        currentItemId: "b",
        playbackRev: 2,
        anchorServerTimeMs: 2300,
      },
    };
    const wrong = sample(2000, 0, { track: other });
    const late = suffix === "null" ? null : sample(1200);
    const result = decide(skip, [wrong, late], caps, aligned().memory, 2400);
    expect(result.sync).toBe("unavailable");
    expect(result.actions).toEqual([]);
    expect(decide(skip, [], caps, result.memory, 3000).actions).toEqual([]);
  }
);

test("U=501 cannot restart paused playback on an unchanged target", () => {
  const uncertain = { ...paused(7000), uncertaintyMs: 251 };
  const result = follow([uncertain], 7251, aligned().memory);
  expect(result.actions).toEqual([]);
  expect(follow([], 8000, result.memory).actions).toEqual([]);
});

test("foreign identity still revokes ownership when the clock is syncing", () => {
  const clock = {
    status: "syncing",
    offsetMs: null,
    uncertaintyMs: null,
  } as const;
  const wrong = sample(2000, 0, { track: other });
  const observed = decide(
    { ...target, clock },
    [wrong],
    caps,
    aligned().memory,
    2100
  );
  expect(
    decide({ ...target, binding: null }, [], caps, observed.memory, 2400)
      .actions
  ).toEqual([]);
});

test("an earlier play confirmation cannot override a newer foreign identity", () => {
  const foreign = sample(1000, 0, { track: other, phase: "unknown" });
  const batch = follow([sample(500), foreign], 1100, follow([], 0).memory);
  expect(
    decide({ ...target, binding: null }, [], caps, batch.memory, 1500).actions
  ).toEqual([]);
});

test("a revision alone cannot turn a pending replay into a new launch", () => {
  const start = follow([], 0);
  const revised = { ...target, playback: { ...playback, playbackRev: 2 } };
  expect(
    decide(revised, [paused(700)], caps, start.memory, 800).actions
  ).toEqual([]);
  expect(decide(revised, [], caps, start.memory, 800).actions).toEqual([]);
});

test("automatic play stays silent throughout the five seconds after settling", () => {
  const result = follow([paused(1500)], 1600, aligned().memory);
  expect(result.actions).toEqual([]);
  expect(follow([paused(5499)], 5599, result.memory).actions).toEqual([]);
  expect(follow([paused(5500)], 5600, result.memory).actions).toEqual([
    { type: "play", ref: binding, positionMs: 6100 },
  ]);
});

test("two automatic seeks block a third automatic play in the rolling window", () => {
  let { memory } = aligned();
  for (const time of [7000, 14_000]) {
    const seek = follow(
      [sample(time - 750, 1700), sample(time, 1700)],
      time + 100,
      memory
    );
    expect(seek.actions[0]?.type).toBe("seek");
    ({ memory } = follow([sample(time + 600)], time + 700, seek.memory));
  }
  const third = follow([paused(21_000)], 21_100, memory);
  expect(third.sync).toBe("blocked");
  expect(third.actions).toEqual([]);
  expect(follow([paused(37_000)], 37_100, third.memory).actions[0]?.type).toBe(
    "play"
  );
});

test("automatic plays spend the same budget as drift seeks", () => {
  let { memory } = aligned();
  for (const time of [7000, 13_000]) {
    const replay = follow([paused(time)], time + 100, memory);
    expect(replay.actions[0]?.type).toBe("play");
    ({ memory } = follow([sample(time + 600)], time + 700, replay.memory));
  }
  expect(follow([paused(19_000)], 19_100, memory).sync).toBe("blocked");
  const third = follow(
    [sample(19_000, 1700), sample(20_000, 1700)],
    20_100,
    memory
  );
  expect(third.actions).toEqual([]);
  expect(third.sync).toBe("blocked");
});

test("only launch, not an ordinary tick, can start playback without evidence", () => {
  const start = follow([], 0);
  expect(start.actions).toEqual([
    { type: "play", ref: binding, positionMs: 500 },
  ]);
  expect(follow([], 600, start.memory).actions).toEqual([]);
  expect(follow([paused(900)], 1000, start.memory).actions).toEqual([]);
});

test("unknown phase alone cannot confirm a violation or trigger play", () => {
  const first = follow([sample(7000, 1800)], 7100, aligned().memory);
  const unknown = sample(8000, 1800, { phase: "unknown" });
  expect(follow([unknown], 8100, first.memory).actions).toEqual([]);
  expect(
    follow([{ ...unknown, isPlaying: false }], 8100, first.memory).actions
  ).toEqual([]);
});

test("old playing identity before predicted effect is not a manual switch", () => {
  const start = follow([], 0);
  const old = [100, 200].map((ms) => sample(ms, 0, { track: other }));
  const loading = follow(old, 300, start.memory);
  expect(loading.sync).toBe("settling");
  expect(follow([sample(500), sample(1000)], 1100, loading.memory).sync).toBe(
    "synced"
  );
});

test("automatic pauses need conclusive evidence, quiet time and remaining budget", () => {
  const stopped = {
    ...target,
    playback: {
      ...playback,
      status: "paused",
      playbackRev: 2,
      anchorPositionMs: 1200,
      anchorServerTimeMs: 1200,
    },
  } as const;
  const host = decide(stopped, [], caps, aligned().memory, 1200);
  expect(host.actions).toEqual([{ type: "pause" }]);
  const settled = decide(stopped, [paused(1700)], caps, host.memory, 1800);
  expect(
    decide(stopped, [sample(2500)], caps, settled.memory, 2600).actions
  ).toEqual([]);
  expect(
    decide(
      stopped,
      [sample(7000, 0, { uncertaintyMs: 251 })],
      caps,
      settled.memory,
      7251
    ).actions
  ).toEqual([]);
  let { memory } = settled;
  for (const time of [7000, 13_000]) {
    const correction = decide(
      stopped,
      [sample(time)],
      caps,
      memory,
      time + 100
    );
    expect(correction.actions).toEqual([{ type: "pause" }]);
    ({ memory } = decide(
      stopped,
      [paused(time + 600)],
      caps,
      correction.memory,
      time + 700
    ));
  }
  const third = decide(stopped, [sample(19_000)], caps, memory, 19_100);
  expect(third.sync).toBe("blocked");
  expect(third.actions).toEqual([]);
});

const foreign = (time: number) => sample(time, 0, { track: other });

test("arrival adopts the room track even before clock synchronization", () => {
  const cold = {
    ...target,
    clock: { status: "syncing", offsetMs: null, uncertaintyMs: null },
  } as const;
  const arrival = decide(cold, [sample(1000)], caps, undefined, 1100);
  expect(arrival.actions).toEqual([]);
  expect(follow([], 1500, arrival.memory).actions).toEqual([]);
  const switched = decide(
    cold,
    [foreign(2000), foreign(3000)],
    caps,
    arrival.memory,
    3100
  );
  const ready = follow([], 4000, switched.memory);
  expect([switched.sync, ready.sync, ready.actions]).toEqual([
    "diverged",
    "diverged",
    [],
  ]);
});

test("a host pause during cold rejoin still stops the confirmed player", () => {
  const clock = {
    status: "syncing",
    offsetMs: null,
    uncertaintyMs: null,
  } as const;
  const rejoin = decide(
    { ...target, clock, rejoin: true },
    [],
    caps,
    aligned().memory,
    5000
  );
  const seen = decide(
    { ...target, clock },
    [sample(6000)],
    caps,
    rejoin.memory,
    6100
  );
  const stopped = {
    ...playback,
    status: "paused",
    anchorPositionMs: 7000,
    anchorServerTimeMs: 7000,
    playbackRev: 2,
  } as const;
  const coldPause = decide(
    { ...target, playback: stopped, clock },
    [],
    caps,
    seen.memory,
    7000
  );
  const recovered = decide(
    { ...target, playback: stopped },
    [],
    caps,
    coldPause.memory,
    8000
  );
  expect(coldPause.actions).toEqual([]);
  expect(recovered.actions).toEqual([{ type: "pause" }]);
  // The same rejoin without an intervening host pause must still launch.
  expect(follow([], 8000, seen.memory).actions).toEqual([
    { type: "play", ref: binding, positionMs: 8500 },
  ]);
});

test("divergence confirmée pendant la resynchronisation d'horloge reste collante", () => {
  const local = { ...caps, observationStalenessMs: 0 };
  const cold = {
    ...target,
    clock: { status: "syncing", offsetMs: 0, uncertaintyMs: 251 },
  } as const;
  const start = decide(target, [], local, undefined, 0);
  const owned = decide(
    target,
    [sample(500), sample(1000)],
    local,
    start.memory,
    1100
  );
  const first = decide(cold, [foreign(8000)], local, owned.memory, 8100);
  expect(first.actions).toEqual([]);
  const second = decide(cold, [foreign(9000)], local, first.memory, 9100);
  expect(second.sync).toBe("diverged");
  const recovered = decide(
    target,
    [paused(10_000)],
    local,
    second.memory,
    10_100
  );
  expect(recovered.actions).toEqual([]);
  expect(recovered.sync).toBe("diverged");
  const delayed = decide(next, [null], local, recovered.memory, 213_000);
  expect(delayed.sync).toBe("diverged");
  expect(delayed.actions).toEqual([]);
  expect(
    decide({ ...next, rejoin: true }, [], local, delayed.memory, 214_000)
      .actions[0]?.type
  ).toBe("play");
});

test("occurrence neuve sur piste étrangère : prise de contrôle par play initial", () => {
  const launch = follow([foreign(8000), foreign(9000)], 9100);
  expect(launch.actions).toEqual([
    { type: "play", ref: binding, positionMs: 9600 },
  ]);
  const loading = follow(
    [foreign(10_000), foreign(11_000)],
    11_100,
    launch.memory
  );
  expect(loading.actions).toEqual([]);
  expect(loading.sync).toBe("settling");
  const confirmed = follow(
    [sample(12_000), sample(13_000)],
    13_100,
    loading.memory
  );
  expect(confirmed.sync).toBe("synced");
});

const transition = {
  ...next,
  playback: { ...next.playback, anchorServerTimeMs: 7000 },
};
test("a single foreign report freezes launch of the next occurrence", () => {
  const first = decide(
    transition,
    [foreign(8000)],
    caps,
    aligned().memory,
    8100
  );
  expect(first.actions).toEqual([]);
  const second = decide(transition, [foreign(9000)], caps, first.memory, 9100);
  expect(second.sync).toBe("diverged");
  expect(second.actions).toEqual([]);
});
test("piste changée après prise de contrôle : diverged collant", () => {
  const batch = decide(
    transition,
    [foreign(8000), foreign(9000)],
    caps,
    aligned().memory,
    9100
  );
  expect(batch.sync).toBe("diverged");
  expect(batch.actions).toEqual([]);
  expect(
    decide(transition, [sample(10_000)], caps, batch.memory, 10_100).sync
  ).toBe("diverged");
});

test("pause de fin canonique hors budget mais jamais sur piste étrangère", () => {
  const long = {
    ...target,
    binding: { ...binding, providerDurationMs: 216_000 },
  };
  const start = decide(long, [], caps, undefined, 185_000);
  let { memory } = decide(
    long,
    [sample(185_500), sample(186_000)],
    caps,
    start.memory,
    186_100
  );
  for (const time of [200_000, 209_000]) {
    const replay = decide(long, [paused(time)], caps, memory, time + 100);
    expect(replay.actions[0]?.type).toBe("play");
    ({ memory } = decide(
      long,
      [sample(time + 600)],
      caps,
      replay.memory,
      time + 700
    ));
  }
  const atEnd = (observations: (Observation | null)[]) =>
    decide(long, observations, caps, memory, 213_000);
  expect(atEnd([]).actions).toEqual([{ type: "pause" }]);
  expect(atEnd([sample(213_000)]).actions).toEqual([{ type: "pause" }]);
  expect(atEnd([foreign(213_000)]).actions).toEqual([]);
  expect(atEnd([null]).actions).toEqual([]);
  expect(atEnd([sample(213_000, 0, { phase: "buffering" })]).actions).toEqual(
    []
  );
});

test("a pending initial play cannot authorize a stop before track confirmation", () => {
  const launch = follow([], 0);
  expect(
    decide({ ...next, binding: null }, [], caps, launch.memory, 213_000).actions
  ).toEqual([]);
  expect(decide(next, [null], caps, aligned().memory, 213_000).actions).toEqual(
    []
  );
  expect(
    decide({ ...target, binding: null }, [null], caps, aligned().memory, 7000)
      .actions
  ).toEqual([]);
});

test("the canonical cut requires ownership even when the song matches", () => {
  const long = {
    ...target,
    binding: { ...binding, providerDurationMs: 216_000 },
  };
  const start = decide(long, [], caps, undefined, 212_000);
  expect(decide(long, [null], caps, start.memory, 213_000).actions).toEqual([]);
  expect(decide(long, [], caps, start.memory, 213_000).actions).toEqual([]);
  expect(
    decide(long, [sample(213_000)], caps, undefined, 213_000).actions
  ).toEqual([]);
  const uncertain = sample(213_000, 0, { uncertaintyMs: 251 });
  expect(
    decide(long, [uncertain], caps, start.memory, 213_000).actions
  ).toEqual([{ type: "pause" }]);
});

test("a resolved binding relaunches the stopped occurrence at its current position", () => {
  const missing = { ...target, binding: null };
  const stop = decide(missing, [], caps, aligned().memory, 7000);
  expect(stop.actions).toEqual([{ type: "pause" }]);
  const stopped = decide(missing, [paused(7500)], caps, stop.memory, 7600);
  expect(stopped.actions).toEqual([]);
  const resumed = follow([], 8000, stopped.memory);
  expect(resumed.actions).toEqual([
    { type: "play", ref: binding, positionMs: 8500 },
  ]);
  expect(follow([], 8300, resumed.memory).actions).toEqual([]);
});

test("a 500 ms uncertainty permits correction, 501 ms cannot settle a replay", () => {
  const replay = follow(
    [{ ...paused(7000), uncertaintyMs: 250 }],
    7250,
    aligned().memory
  );
  expect(replay.actions[0]?.type).toBe("play");
  const uncertain = follow(
    [sample(8000, 0, { uncertaintyMs: 251 })],
    8251,
    replay.memory
  );
  expect(uncertain.actions).toEqual([]);
  const pending = follow([paused(9499)], 9599, uncertain.memory);
  expect([pending.sync, pending.actions]).toEqual(["settling", []]);
  // An inconclusive sample did not start a quiet period. After expiry
  // the first conclusive mismatch can recover the lost command.
  expect(follow([paused(9500)], 9600, pending.memory).actions).toEqual([
    { type: "play", ref: binding, positionMs: 10_100 },
  ]);
});

test("a missing binding verifies a lost stop after the prior play's quiet window", () => {
  const missing = { ...target, binding: null };
  const stop = decide(missing, [], caps, aligned().memory, 1500);
  expect(stop.actions).toEqual([{ type: "pause" }]);
  expect(stop.wakeAtMs).toBe(3750);
  const quiet = decide(missing, [sample(3850)], caps, stop.memory, 3950);
  expect(quiet.actions).toEqual([]);
  expect(quiet.wakeAtMs).toBe(5500);
  const check = decide(missing, [], caps, quiet.memory, 5500);
  expect(check.actions).toEqual([]);
  expect(check.wakeAtMs).toBe(13_750);
  const retry = decide(missing, [sample(13_850)], caps, check.memory, 13_950);
  expect(retry.actions).toEqual([{ type: "pause" }]);
  const done = decide(missing, [paused(14_500)], caps, retry.memory, 14_600);
  expect(decide(missing, [], caps, done.memory, 19_500).wakeAtMs).toBeNull();
});

test("a playing confirmation during resync still gives a measured delay on recovery", () => {
  const local = { ...caps, initialLatencyMs: 100, observationStalenessMs: 0 };
  const start = decide(target, [], local, undefined, 0);
  const clock = {
    status: "syncing",
    offsetMs: null,
    uncertaintyMs: null,
  } as const;
  const cold = decide(
    { ...target, clock },
    [sample(3000, -1700)],
    local,
    start.memory,
    3100
  );
  const ready = decide(target, [sample(6000, -1700)], local, cold.memory, 6100);
  expect(ready.actions).toEqual([]);
  const corrected = decide(
    target,
    pair(-1700, 12_000),
    local,
    ready.memory,
    12_000
  );
  expect(corrected.actions).toEqual([{ type: "seek", positionMs: 12_525 }]);
});

test("a paused outgoing report cannot retire a late incoming play", () => {
  const handoff = {
    ...transition,
    binding: { ...binding, providerTrackId: "incoming" },
  };
  const outgoing = {
    ...target,
    playback: {
      ...playback,
      status: "paused",
      playbackRev: 2,
      anchorServerTimeMs: 6500,
      anchorPositionMs: 6500,
    },
  } as const;
  const previous = decide(outgoing, [], caps, aligned().memory, 6500);
  const launched = decide(handoff, [], caps, previous.memory, 7000);
  const hold = {
    ...handoff,
    playback: {
      ...handoff.playback,
      status: "paused",
      playbackRev: 4,
      anchorServerTimeMs: 7250,
      anchorPositionMs: 250,
    },
  } as const;
  const stopped = decide(hold, [], caps, launched.memory, 7250);
  const old = decide(hold, [paused(9550)], caps, stopped.memory, 9650);
  const arrived = decide(
    hold,
    [
      sample(9800, 0, { track: handoff.binding, positionMs: 600 }),
      sample(10_800, 0, { track: handoff.binding, positionMs: 1600 }),
    ],
    caps,
    old.memory,
    10_900
  );
  expect(launched.actions[0]?.type).toBe("play");
  expect(stopped.actions).toEqual([{ type: "pause" }]);
  expect(arrived.actions).toEqual([]);
  expect(arrived.sync).toBe("syncing");
});

test("a manual switch while an automatic replay settles remains protected", () => {
  const replay = follow([paused(7000)], 7100, aligned().memory);
  const switched = follow([foreign(7200), foreign(7300)], 7400, replay.memory);
  expect(switched.sync).toBe("diverged");
  expect(follow([sample(8000)], 8100, switched.memory).sync).toBe("diverged");
});

test("foreign confirmations measured before the local tail survive late delivery", () => {
  const delayed = follow(
    [foreign(208_000), foreign(209_000)],
    211_000,
    aligned().memory
  );
  expect(delayed.sync).toBe("diverged");
  expect(decide(next, [], caps, delayed.memory, 213_000).actions).toEqual([]);
});

test("autoplay following an early ended event in one batch stays in the tail", () => {
  const end = sample(209_000, 0, { phase: "ended", isPlaying: false });
  const tail = follow(
    [end, foreign(209_300), foreign(209_600)],
    209_700,
    aligned().memory
  );
  expect(tail.sync).toBe("waitingTail");
  expect(decide(next, [], caps, tail.memory, 213_000).actions[0]?.type).toBe(
    "play"
  );
});

test("the tail cuts only the still-playing owned title at the canonical boundary", () => {
  const tail = follow(
    [sample(211_000, -6000, { uncertaintyMs: 251 })],
    211_251,
    aligned().memory
  );
  expect(tail.sync).toBe("waitingTail");
  expect(follow([], 213_000, tail.memory).actions).toEqual([{ type: "pause" }]);
  expect(follow([foreign(212_900)], 213_000, tail.memory).actions).toEqual([]);
  const finished = follow([sample(211_000, -1500)], 211_100, aligned().memory);
  expect(follow([], 213_000, finished.memory).actions).toEqual([]);
});

test("an aligned player adopted on arrival permits transport recovery", () => {
  const observed = follow(pair(0));
  expect(follow([paused(12_000)], 12_100, observed.memory).actions).toEqual([
    { type: "play", ref: binding, positionMs: 12_600 },
  ]);
});

test("a waitingTail timer between two pre-tail confirmations cannot authorize boundary play", () => {
  const first = follow([foreign(199_950)], 200_050, aligned().memory);
  expect(first.actions).toEqual([]);
  const tick = follow([], 210_000, first.memory);
  expect(tick.sync).toBe("waitingTail");
  const second = follow([foreign(209_950)], 210_050, tick.memory);
  const boundary = decide(next, [], caps, second.memory, 213_000);
  expect([second.sync, boundary.sync, boundary.actions]).toEqual([
    "diverged",
    "diverged",
    [],
  ]);
  expect(decide(next, [], caps, tick.memory, 213_000).actions).toEqual([]);
});

const stoppedBeforeConfirmation = {
  ...target,
  playback: {
    ...playback,
    status: "paused",
    playbackRev: 2,
    anchorPositionMs: 550,
    anchorServerTimeMs: 550,
  },
} as const;

test("a host pause before the first matching observation cannot lose ownership on resume", () => {
  let decision = follow([], 0);
  for (const observation of [
    sample(600),
    sample(1100),
    foreign(8000),
    foreign(9000),
  ]) {
    decision = decide(
      stoppedBeforeConfirmation,
      [observation],
      caps,
      decision.memory,
      observation.measuredAtMs + 100
    );
  }
  const resumed = {
    ...target,
    playback: {
      ...stoppedBeforeConfirmation.playback,
      status: "playing",
      playbackRev: 3,
      anchorServerTimeMs: 10_000,
    },
  } as const;
  const resume = decide(resumed, [], caps, decision.memory, 10_000);
  expect([decision.sync, resume.sync, resume.actions]).toEqual([
    "diverged",
    "diverged",
    [],
  ]);
});

test("a handoff batch can both confirm the outgoing play and prove a manual switch", () => {
  const result = decide(
    transition,
    [sample(500), sample(1000), foreign(8000), foreign(9000)],
    caps,
    follow([], 0).memory,
    9100
  );
  expect([result.sync, result.actions]).toEqual(["diverged", []]);
});

test("a host pause cannot invalidate an in-flight identity measured before the command", () => {
  const stopped = {
    ...stoppedBeforeConfirmation,
    playback: {
      ...stoppedBeforeConfirmation.playback,
      anchorPositionMs: 2000,
      anchorServerTimeMs: 2000,
    },
  };
  const host = decide(stopped, [], caps, aligned().memory, 2000);
  expect(host.actions).toEqual([{ type: "pause" }]);
  const first = decide(stopped, [foreign(1950)], caps, host.memory, 2050);
  const second = decide(stopped, [foreign(3000)], caps, first.memory, 3100);
  expect(second.sync).toBe("diverged");
});

const autoAt = (time: number) => sample(time, -210_001, { track: other });

test("actual autoplay measured in the outgoing tail can arrive with the next target", () => {
  const { memory } = aligned();
  const deferred = decide(next, [null], caps, memory, 213_000);
  expect(deferred.actions).toEqual([]);
  const autoplay = [autoAt(211_000), autoAt(212_000)];
  const end = sample(209_000, 0, { phase: "ended", isPlaying: false });
  const early = [end, foreign(209_300), foreign(209_600)];
  const revised = {
    ...next,
    playback: {
      ...next.playback,
      playbackRev: 3,
      anchorPositionMs: 500,
      anchorServerTimeMs: 213_050,
    },
  };
  for (const batch of [autoplay, early]) {
    const immediate = decide(next, batch, caps, memory, 213_000);
    const late = decide(revised, batch, caps, deferred.memory, 213_100);
    expect(immediate.actions).toEqual([
      { type: "play", ref: binding, positionMs: 500 },
    ]);
    expect(late.actions).toEqual([
      { type: "play", ref: binding, positionMs: 1050 },
    ]);
  }
});

test("an ended response measured before launch cannot turn a later switch into autoplay", () => {
  const launch = follow([], 1000);
  const old = sample(950, 0, { phase: "ended", isPlaying: false });
  const switched = follow(
    [old, sample(1500), foreign(8000), foreign(9000)],
    9100,
    launch.memory
  );
  expect(switched.sync).toBe("diverged");
  expect(decide(next, [], caps, switched.memory, 213_000).actions).toEqual([]);
});

test("the canonical cut still applies while a confirmed occurrence replays", () => {
  const long = {
    ...target,
    binding: { ...binding, providerDurationMs: 216_000 },
  };
  const start = decide(long, [], caps, undefined, 0);
  const owned = decide(long, [sample(500)], caps, start.memory, 600);
  const replay = decide(long, [paused(212_000)], caps, owned.memory, 212_100);
  expect(replay.actions[0]?.type).toBe("play");
  const cut = decide(long, [], caps, replay.memory, 213_000);
  expect(cut.actions).toEqual([{ type: "pause" }]);
  expect(decide(long, [], caps, cut.memory, 214_000).actions).toEqual([]);
});

test("manual confirmations already in flight survive the next issued play", () => {
  const boundary = decide(next, [], caps, aligned().memory, 213_000);
  expect(boundary.actions[0]?.type).toBe("play");
  const delayed = decide(
    next,
    [foreign(208_000), foreign(209_900)],
    caps,
    boundary.memory,
    213_050
  );
  expect(delayed.sync).toBe("diverged");
  const after = decide(next, [sample(213_600)], caps, delayed.memory, 213_700);
  expect([after.sync, after.actions]).toEqual(["diverged", []]);
});

test("the expected incoming title cannot confirm a delayed outgoing suspicion", () => {
  const incoming = {
    ...next,
    binding: { ...binding, providerTrackId: "incoming" },
  };
  const handoff = decide(incoming, [], caps, aligned().memory, 213_000);
  const confirmed = decide(
    incoming,
    [
      foreign(209_999),
      sample(213_500, -213_000, { track: incoming.binding }),
      sample(214_000, -213_000, { track: incoming.binding }),
    ],
    caps,
    handoff.memory,
    214_100
  );
  expect([confirmed.sync, confirmed.actions]).toEqual(["synced", []]);
});

test("either a continuous autoplay or a new post-end title permits handoff", () => {
  const tail = follow([autoAt(212_000)], 212_100, aligned().memory);
  const deferred = decide(next, [null], caps, tail.memory, 213_000);
  const continuous = decide(
    next,
    [autoAt(213_000), autoAt(213_100)],
    caps,
    deferred.memory,
    213_200
  );
  expect(continuous.actions).toEqual([
    { type: "play", ref: binding, positionMs: 700 },
  ]);
  const manual = sample(213_100, 0, {
    track: { ...other, providerTrackId: "chosen" },
    positionMs: 100,
  });
  const switched = decide(next, [manual], caps, deferred.memory, 213_200);
  expect(switched.actions).toEqual([
    { type: "play", ref: binding, positionMs: 700 },
  ]);
});

test("autoplay permits both natural promotion and a skip one millisecond earlier", () => {
  const autoplay = (ms: number) => sample(ms, -210_001, { track: other });
  const tail = follow([autoplay(211_900)], 212_000, aligned().memory);
  const skip = {
    ...next,
    playback: { ...next.playback, anchorServerTimeMs: 212_999 },
  };
  const atDeadline = [autoplay(213_000)];
  const continued = decide(next, atDeadline, caps, tail.memory, 213_100);
  expect(continued.actions).toEqual([
    { type: "play", ref: binding, positionMs: 600 },
  ]);
  const frozen = decide(skip, atDeadline, caps, tail.memory, 213_100);
  expect(frozen.actions).toEqual([
    { type: "play", ref: binding, positionMs: 601 },
  ]);
  const second = decide(
    skip,
    [autoplay(213_200)],
    caps,
    frozen.memory,
    213_300
  );
  expect([second.sync, second.actions]).toEqual(["settling", []]);
});

test("a host rewind out of waitingTail restarts the jam, not the autoplay", () => {
  const tail = follow([autoAt(212_000)], 212_100, aligned().memory);
  const rewind = {
    ...target,
    playback: {
      ...playback,
      playbackRev: 2,
      anchorPositionMs: 5000,
      anchorServerTimeMs: 212_200,
    },
  };
  const resume = decide(rewind, [], caps, tail.memory, 212_200);
  expect(resume.actions).toEqual([
    { type: "play", ref: binding, positionMs: 5500 },
  ]);
  const loading = decide(
    rewind,
    [autoAt(212_300), autoAt(212_400)],
    caps,
    resume.memory,
    212_500
  );
  expect([loading.sync, loading.actions]).toEqual(["settling", []]);
  const manual = decide(
    rewind,
    [sample(212_700, -207_200), foreign(213_000), foreign(213_700)],
    caps,
    loading.memory,
    213_800
  );
  expect([manual.sync, manual.actions]).toEqual(["diverged", []]);
});

test("idle cannot repeat a pending canonical pause", () => {
  const long = {
    ...target,
    binding: { ...binding, providerDurationMs: 216_000 },
  };
  const start = decide(long, [], caps, undefined, 0);
  const playing = decide(long, [sample(500)], caps, start.memory, 600);
  const cut = decide(long, [], caps, playing.memory, 213_000);
  expect(cut.actions).toEqual([{ type: "pause" }]);
  const idle = {
    ...target,
    binding: null,
    playback: {
      status: "idle",
      currentItemId: null,
      playbackRev: 2,
      queueVersion: 2,
    },
  } as const;
  expect(decide(idle, [], caps, cut.memory, 213_300).actions).toEqual([]);
});

test("a delayed local end survives a continuous pause and resume before the nominal tail", () => {
  const pause = {
    ...target,
    playback: {
      ...playback,
      status: "paused",
      playbackRev: 2,
      anchorPositionMs: 209_800,
      anchorServerTimeMs: 209_800,
    },
  } as const;
  const resume = {
    ...target,
    playback: {
      ...pause.playback,
      status: "playing",
      playbackRev: 3,
      anchorServerTimeMs: 209_850,
    },
  } as const;
  const host = decide(pause, [], caps, aligned().memory, 209_800);
  const end = sample(209_750, 0, { phase: "ended", isPlaying: false });
  const late = decide(
    resume,
    [end, foreign(209_780), foreign(209_860)],
    caps,
    host.memory,
    209_900
  );
  expect([late.sync, late.actions]).toEqual(["waitingTail", []]);
  const boundary = {
    ...next,
    playback: { ...next.playback, playbackRev: 4, anchorServerTimeMs: 213_050 },
  };
  expect(
    decide(boundary, [], caps, late.memory, 213_050).actions[0]?.type
  ).toBe("play");
});

const seeded = (seed: number) => {
  let value = seed;
  return (limit: number) => {
    value = (1_664_525 * value + 1_013_904_223) % 2 ** 32;
    return Math.floor((value * limit) / 2 ** 32);
  };
};

type Active = Exclude<PlaybackState, { status: "idle" }>;

const move = (prior: Active, now: number, event: number): Active => {
  const position = positionAt(prior, now);
  const anchor = {
    ...prior,
    playbackRev: prior.playbackRev + 1,
    anchorServerTimeMs: now,
    anchorPositionMs: position,
  };
  if (event === 0 || position === prior.canonicalDurationMs) {
    return {
      ...anchor,
      currentItemId: `item-${now}`,
      status: "playing",
      anchorPositionMs: 0,
    };
  }
  switch (event) {
    case 1:
      return { ...anchor, status: "paused" };
    case 2:
      return { ...anchor, status: "playing" };
    case 3:
      return { ...anchor, anchorPositionMs: 5000 };
    case 4:
      return { ...anchor, anchorPositionMs: binding.providerDurationMs };
    default:
      return prior;
  }
};

const randomClock = (roll: number): FollowerTarget["clock"] => {
  switch (roll) {
    case 0:
      return { status: "syncing", offsetMs: null, uncertaintyMs: null };
    case 1:
      return { status: "syncing", offsetMs: 0, uncertaintyMs: 251 };
    default:
      return target.clock;
  }
};

test("delayed identity follows its measurement across any number of host revisions", () => {
  const draw = seeded(0x20_07_18);
  const { memory } = aligned();
  for (let trial = 0; trial < 256; trial += 1) {
    const midpoint = 210_200 + draw(2300);
    const manual = trial % 2 === 0;
    const seen = manual ? 209_999 - draw(99) : midpoint;
    const report = manual ? foreign : autoAt;
    const first = report(seen - 100);
    const second = report(seen);
    let active: Active = playback;
    let time = midpoint;
    let deadline = 213_000;
    let tick = follow([], 210_000, memory);
    const cycles = 1 + draw(8);
    for (let cycle = 0; cycle < cycles; cycle += 1) {
      time += 1 + draw(4);
      active = move(active, time, 1);
      const clock = randomClock(draw(3));
      tick = decide(
        { ...target, clock, playback: active },
        [],
        caps,
        tick.memory,
        time
      );
      const duration = 1 + draw(4);
      time += duration;
      deadline += duration;
      active = move(active, time, 2);
      tick = decide(
        { ...target, clock, playback: active },
        [],
        caps,
        tick.memory,
        time
      );
    }
    const boundary = {
      ...next,
      playback: {
        ...next.playback,
        playbackRev: active.playbackRev + 1,
        anchorServerTimeMs: deadline,
      },
    };
    const room = { ...target, playback: active, clock: randomClock(draw(3)) };
    for (const batch of [[second], [first, second]]) {
      const late = decide(room, batch, caps, tick.memory, midpoint + 100);
      const handoff = decide(boundary, [], caps, late.memory, deadline);
      expect(late.actions).toEqual([]);
      expect(late.sync).toBe(
        manual && batch.length === 2 ? "diverged" : "waitingTail"
      );
      expect(handoff.actions).toEqual(
        manual ? [] : [{ type: "play", ref: binding, positionMs: 500 }]
      );
    }
  }
});

test("a revision that seeks into the tail cannot hide an earlier manual switch", () => {
  const into = move(playback, 10_000, 4);
  const pausedTail = move(into, 10_020, 1);
  const resumed = move(pausedTail, 10_060, 2);
  let { memory } = aligned();
  for (const active of [into, pausedTail, resumed]) {
    ({ memory } = decide(
      { ...target, playback: active },
      [],
      caps,
      memory,
      active.anchorServerTimeMs
    ));
  }
  const boundary = { ...target, playback: move(resumed, 13_040, 0) };
  const late = (batch: Observation[]) =>
    decide({ ...target, playback: resumed }, batch, caps, memory, 10_200);
  const manual = late([foreign(9800), foreign(9999)]);
  const afterSeek = late([foreign(10_000), foreign(10_040)]);
  expect(manual.sync).toBe("diverged");
  expect(decide(boundary, [], caps, manual.memory, 13_040).actions).toEqual([]);
  expect(afterSeek.sync).toBe("diverged");
  expect(decide(boundary, [], caps, afterSeek.memory, 13_040).actions).toEqual(
    []
  );
});

test("seeded corrective transport and seeks share settlement, uncertainty and rolling limits", () => {
  const draw = seeded(0x20_be_ef);
  for (let trial = 0; trial < 64; trial += 1) {
    const playing = trial % 2 === 0;
    const room = playing ? target : stoppedBeforeConfirmation;
    let { memory } = aligned();
    let quietUntil = 5500;
    if (!playing) {
      const host = decide(room, [], caps, memory, 1200);
      ({ memory } = decide(room, [paused(1700)], caps, host.memory, 1800));
      quietUntil = 6700;
    }
    const times: number[] = [];
    let pending: "play" | "pause" | "seek" | undefined;
    let now = 1800;
    for (let step = 0; step < 64; step += 1) {
      // Even at the maximum EWMA the next measurement is past the effect.
      now += 2350 + draw(800);
      const ms = now - 100;
      const clock = randomClock(draw(12));
      const uncertaintyMs = [100, 250, 251, null][draw(4)] ?? null;
      const isPlaying = draw(3) === 0 ? !playing : playing;
      const drift = draw(2) === 0 && !pending ? 1700 : 0;
      const observed = sample(ms, 0, {
        uncertaintyMs,
        isPlaying,
        phase: isPlaying ? "playing" : "paused",
        positionMs: positionAt(room.playback, ms) + drift,
      });
      const result = decide({ ...room, clock }, [observed], caps, memory, now);
      ({ memory } = result);
      const reliable =
        clock.status === "ready" &&
        uncertaintyMs !== null &&
        uncertaintyMs <= 250;
      if (reliable && pending) {
        // Every report is past the 2250 ms effect horizon. A lost
        // command spends budget but only visible effects start quiet.
        if (isPlaying === playing) {
          quietUntil = ms + 5000;
        }
        pending = undefined;
      }
      const full = now - (times.at(-2) ?? Number.NEGATIVE_INFINITY) < 30_000;
      if (!reliable || pending || ms < quietUntil || full) {
        expect(result.actions).toEqual([]);
      }
      if (reliable && !pending && ms >= quietUntil && isPlaying !== playing) {
        if (full) {
          expect(result.sync).toBe("blocked");
        } else {
          expect(result.actions[0]?.type).toBe(playing ? "play" : "pause");
        }
      }
      const [action] = result.actions;
      if (action) {
        times.push(now);
        pending = action.type;
      }
    }
  }
});

test("old progress after a lost reposition cannot start a phantom quiet period", () => {
  const started = follow([], 0);
  const jumped = {
    ...target,
    playback: {
      ...playback,
      anchorPositionMs: 5000,
      anchorServerTimeMs: 1312,
      playbackRev: 2,
    },
  };
  const lost = decide(jumped, [], caps, started.memory, 1432);
  expect(lost.actions).toEqual([
    { type: "play", ref: binding, positionMs: 5620 },
  ]);
  const failed = decide(jumped, [null], caps, lost.memory, 3882);
  const failedAgain = decide(jumped, [null], caps, failed.memory, 11_632);
  const one = decide(
    jumped,
    [sample(21_532)],
    caps,
    failedAgain.memory,
    21_632
  );
  expect(one.actions).toEqual([]);
  const two = decide(jumped, [sample(31_532)], caps, one.memory, 31_632);
  expect(two.actions).toEqual([{ type: "seek", positionMs: 35_820 }]);
});

test("a late launch is verified even when the tail leads to an unavailable item", () => {
  const start = follow([], 0);
  const tail = {
    ...target,
    playback: {
      ...playback,
      anchorPositionMs: 211_500,
      anchorServerTimeMs: 1064,
      playbackRev: 2,
    },
  };
  const waiting = decide(tail, [], caps, start.memory, 1064);
  const empty = { ...paused(2350), track: null, positionMs: 0 };
  const early = decide(tail, [empty], caps, waiting.memory, 2450);
  const missing = {
    ...next,
    binding: null,
    playback: { ...next.playback, anchorServerTimeMs: 2564, playbackRev: 3 },
  };
  const handoff = decide(missing, [], caps, early.memory, 2564);
  expect(handoff.actions).toEqual([]);
  expect(handoff.wakeAtMs).toBe(12_250);
  const stop = decide(
    missing,
    [sample(12_350, -2000)],
    caps,
    handoff.memory,
    12_450
  );
  expect(stop.actions).toEqual([{ type: "pause" }]);
});
