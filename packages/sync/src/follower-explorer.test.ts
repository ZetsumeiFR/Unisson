import { expect, test } from "bun:test";
import type { Capabilities, Observation } from "./adapter";
import type { FollowerMemory } from "./follower";
import { decide } from "./follower";
import {
  chosen,
  first,
  incoming,
  player,
  song,
  spotify,
  targetAt,
} from "./follower-fixture";
import { explore } from "./follower-world";

for (const mode of ["quiet", "loss", "listener"] as const) {
  test(`closed loop ${mode}: 5000 worlds from seed 3000000`, () => {
    const counts = explore(mode, 3_000_000, 5000);
    const dimensions: (keyof typeof counts)[] = [
      "decisions",
      "commands",
      "live",
      "resync",
      "rejoin",
      "batched",
      "reordered",
      "crossfade",
      "wakes",
      "wakeChecks",
      mode === "loss" ? "loss" : "slow",
    ];
    if (mode === "listener") {
      dimensions.push("protected", "confirmed", "earlyPicks");
    }
    for (const dimension of dimensions) {
      expect(counts[dimension], dimension).toBeGreaterThan(0);
    }
  }, 60_000);
}

test("closed loop replacement: 5000 overlapping handoffs protect early and late picks", () => {
  const counts = explore("replacement", 3_000_000, 5000);
  expect(counts.replacements).toBe(5000);
  expect(counts.confirmed).toBe(5000);
  expect(counts.earlyPicks).toBeGreaterThan(0);
  expect(counts.earlyPicks).toBeLessThan(5000);
}, 10_000);

test("closed loop unavailable: 5000 failed handoff polls without regular polling", () => {
  const counts = explore("unavailable", 3_000_000, 5000);
  expect(counts.blindStops).toBe(5000);
  expect(counts.live).toBe(5000);
  expect(counts.wakeChecks).toBeGreaterThanOrEqual(5000);
}, 10_000);

test("review seeds: late physical launch and repeat sign changes recover", () => {
  const stop = explore("quiet", 221_066_538, 1);
  expect(stop.live).toBeGreaterThan(0);
  expect(stop.slow).toBe(1);
  for (const seed of [221_023_019, 221_025_718, 221_079_811]) {
    const counts = explore("loss", seed, 1);
    expect(counts.loss).toBe(1);
    expect(counts.live).toBeGreaterThan(0);
  }
});

const physicalHandoff = async (
  profile: Capabilities,
  effectMs: number,
  duration: number,
  startMs: number,
  replay: boolean,
  verified: boolean
) => {
  const outgoing = { ...song, providerDurationMs: duration };
  const a = targetAt(outgoing, "a", 0, 1);
  const b = targetAt(
    replay ? song : incoming,
    "b",
    duration + 3000,
    2,
    startMs
  );
  const rig = player(profile, effectMs);
  const join = Math.max(0, duration - 7000);
  rig.step(a, join);
  if (!verified) {
    rig.provider.script(null);
  }
  await rig.poll(a, join + 4700);
  rig.step(a, duration);
  const deadline = duration + 3000;
  const edge = await rig.poll(b, deadline);
  const after = await rig.observe(deadline + 20_000);
  if (
    edge.actions[0]?.type !== "play" ||
    after?.phase !== "playing" ||
    after.track !== b.binding
  ) {
    throw new Error(
      `I2 physical silence: ${JSON.stringify({ profile, effectMs, duration, startMs, replay, verified, after })}`
    );
  }
};

test("I2 exhaustive physical handoffs include unverified joins and short tracks", async () => {
  const traces: Promise<void>[] = [];
  for (const effect of [0, 20, 500, 1800, 3000]) {
    for (const grid of [1, 1000]) {
      const caps = { ...spotify, seekGranularityMs: grid };
      for (const duration of [6000, 210_000]) {
        for (const position of [0, 45_000]) {
          for (const replay of [true, false]) {
            for (const verified of [false, true]) {
              traces.push(
                physicalHandoff(
                  caps,
                  effect,
                  duration,
                  position,
                  replay,
                  verified
                )
              );
            }
          }
        }
      }
    }
  }
  expect(await Promise.all(traces)).toHaveLength(160);
});

const gateInputs = (playing: boolean, now: number) => {
  const at = now - 100;
  const sample = (
    ms: number,
    drift: number,
    patch: Partial<Observation> = {}
  ): Observation => ({
    sampleN: ms,
    measuredAtMs: ms,
    uncertaintyMs: 100,
    track: song,
    positionMs: (playing ? ms : 3000) + drift,
    isPlaying: playing,
    phase: playing ? "playing" : "paused",
    ...patch,
  });
  const mismatch = sample(at, 0, {
    isPlaying: !playing,
    phase: playing ? "paused" : "playing",
  });
  const high = sample(at, 1700);
  const prior = sample(at - 750, 1700);
  return {
    seek: [prior, high],
    mismatch: [mismatch],
    settle: [sample(at, 0)],
    invalid: [
      [null],
      [high],
      [prior, sample(at, 1500)],
      [prior, sample(at, -1700)],
      [sample(at - 749, 1700), high],
      [prior, { ...high, uncertaintyMs: 251 }],
      [{ ...mismatch, uncertaintyMs: 251 }],
      [{ ...mismatch, phase: "unknown" as const }],
      [{ ...mismatch, phase: "buffering" as const }],
      [{ ...mismatch, track: chosen }],
    ],
  };
};

const gateWords = async (
  profile: Capabilities,
  playing: boolean,
  probe = decide
) => {
  const rig = player(profile, profile.initialLatencyMs);
  rig.step(first, 0);
  const initial = await rig.poll(first, 2000);
  const room = {
    ...first,
    playback: {
      ...first.playback,
      status: "paused",
      playbackRev: 2,
      anchorPositionMs: 3000,
      anchorServerTimeMs: 3000,
    },
  } as const;
  const target = playing ? first : room;
  const issue = (at: number, memory: FollowerMemory) => {
    const { seek, mismatch } = gateInputs(playing, at);
    return decide(target, playing ? seek : mismatch, profile, memory, at);
  };
  const settle = (at: number, memory: FollowerMemory) =>
    decide(target, gateInputs(playing, at).settle, profile, memory, at);
  if (!playing) {
    rig.step(room, 3000);
  }
  const ready = playing ? initial : await rig.poll(room, 4000);
  const one = issue(12_000, ready.memory);
  const quiet = settle(14_000, one.memory);
  const two = issue(21_000, quiet.memory);
  const full = settle(23_000, two.memory);
  const spent = playing ? "seek" : "pause";
  if (one.actions[0]?.type !== spent || two.actions[0]?.type !== spent) {
    throw new Error("I3 could not establish the two-correction transcript");
  }
  // Only external issue/settle times determine these deadlines.
  const contexts = [
    [12_000, ready, true],
    [12_400, one, false],
    [17_000, quiet, false],
    [30_000, full, false],
    [42_000, full, true],
  ] as const;
  let count = 0;
  const correction = playing ? "play" : "pause";
  for (const [ms, prior, open] of contexts) {
    const { seek, mismatch, invalid } = gateInputs(playing, ms);
    const cases = [
      { batch: seek, expected: open && playing ? "seek" : undefined },
      { batch: mismatch, expected: open ? correction : undefined },
      ...invalid.map((batch) => ({ batch, expected: undefined })),
    ];
    for (const { batch, expected } of cases) {
      const { actions } = probe(target, batch, profile, prior.memory, ms);
      if (actions.length > 1 || actions[0]?.type !== expected) {
        throw new Error(
          `I3 ${JSON.stringify({ profile, playing, ms, batch, expected, actions })}`
        );
      }
      count += 1;
    }
  }
  return count;
};

test("I3 corrections require conclusive evidence, settlement, quiet and remaining budget", async () => {
  const profiles = [100, 500].flatMap((initialLatencyMs) =>
    [1, 1000].map((seekGranularityMs) => ({
      ...spotify,
      initialLatencyMs,
      seekGranularityMs,
    }))
  );
  const paths = profiles.flatMap((caps) => [
    gateWords(caps, true),
    gateWords(caps, false),
  ]);
  expect(await Promise.all(paths)).toEqual(new Array(8).fill(60));
});

// Negative controls for the oracles: inject one bad behavior into an otherwise
// real closed loop. Check the violated rule, not just that the world throws.
test("A detects counting autoplay as a listener switch", () => {
  const mutant: typeof decide = (target, batch, ...args) => {
    const result = decide(target, batch, ...args);
    return batch.some((o) => o?.track?.providerTrackId.startsWith("auto"))
      ? { ...result, sync: "diverged" }
      : result;
  };
  expect(() => explore("quiet", 3_000_000, 1, mutant)).toThrow("A: divergence");
});

test("B detects a follower that never launches", () => {
  const mutant: typeof decide = (...args) => ({
    ...decide(...args),
    actions: [],
  });
  expect(() => explore("quiet", 3_000_000, 1, mutant)).toThrow("B: wanted");
});

test("C detects a follower that never confirms a manual switch", () => {
  const mutant: typeof decide = (...args) => {
    const result = decide(...args);
    return result.sync === "diverged" ? { ...result, sync: "syncing" } : result;
  };
  expect(() => explore("listener", 3_000_001, 1, mutant)).toThrow(
    "C: second report"
  );
});

test("D detects rearming the target at every tick", () => {
  const mutant: typeof decide = (target, ...args) =>
    decide({ ...target, rejoin: true }, ...args);
  expect(() => explore("quiet", 3_000_000, 1, mutant)).toThrow(
    "D: rolling command budget"
  );
});

test("E detects ignoring observation staleness at the correction gate", async () => {
  const mutant: typeof decide = (target, batch, caps, ...args) =>
    decide(target, batch, { ...caps, observationStalenessMs: 0 }, ...args);
  await expect(gateWords(spotify, true, mutant)).rejects.toThrow("I3 {");
});

test("F detects dropping the wake on a blind unavailable handoff", () => {
  const mutant: typeof decide = (target, batch, ...args) => {
    const result = decide(target, batch, ...args);
    return !target.binding && batch.at(-1) === null
      ? { ...result, wakeAtMs: null }
      : result;
  };
  expect(() => explore("unavailable", 3_000_000, 1, mutant)).toThrow(
    "F: no bounded wake"
  );
});
