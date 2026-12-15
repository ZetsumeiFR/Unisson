import { expect, test } from "bun:test";
import type { Capabilities, Observation } from "./adapter";
import { createPollScope, RateLimited } from "./adapter";
import type { FollowerMemory, FollowerTarget } from "./follower";
import { decide } from "./follower";
import {
  autoplay,
  chosen,
  first,
  incoming,
  player,
  song,
  spotify,
  targetAt,
} from "./follower-fixture";
import type { Binding } from "./protocol";
import { FakeClock, FakeProvider } from "./testing";

const profiles = [100, 500].flatMap((initialLatencyMs) =>
  [1, 1000].map((seekGranularityMs) => ({
    ...spotify,
    initialLatencyMs,
    seekGranularityMs,
  }))
);

const phases = ["playing", "paused", "unknown", "buffering", "ended"] as const;
const identities = [
  "current",
  "outgoing",
  "autoplay",
  "manual",
  "replay",
] as const;
const failures = ["null", "429", "error"] as const;
type Identity = (typeof identities)[number];
type Failure = (typeof failures)[number];
type Letter =
  | { outcome: "ok"; identity: Identity; phase: Observation["phase"] }
  | { outcome: Failure };

// Missing responses have no phase or identity. This is the complete alphabet
// of distinguishable poll outcomes, not a random sample of their product.
const alphabet: Letter[] = [
  ...failures.map((outcome) => ({ outcome })),
  ...identities.flatMap((identity) =>
    phases.map((phase) => ({ outcome: "ok" as const, identity, phase }))
  ),
];

type Revision = "none" | "pause/resume" | "skip";
const revisions: Revision[] = ["none", "pause/resume", "skip"];
const schedule = (revision: Revision, binding: Binding) => {
  const paused = {
    ...first,
    playback: {
      ...first.playback,
      status: "paused",
      playbackRev: 2,
      anchorPositionMs: 210_500,
      anchorServerTimeMs: 210_500,
    },
  } as const;
  const resumed = {
    ...first,
    playback: {
      ...paused.playback,
      status: "playing",
      playbackRev: 3,
      anchorServerTimeMs: 211_500,
    },
  } as const;
  const boundary = { none: 213_000, "pause/resume": 214_000, skip: 212_700 }[
    revision
  ];
  const active = revision === "pause/resume" ? resumed : first;
  const next = targetAt(
    binding,
    "b",
    boundary,
    active.playback.playbackRev + 1
  );
  return {
    revision,
    boundary,
    paused,
    active,
    next,
    times: [207_700, 212_000, boundary, boundary + 1000],
  };
};
type Schedule = ReturnType<typeof schedule>;

const missingPoll = async (
  profile: Capabilities,
  at: number,
  scripted: Failure
) => {
  const clock = FakeClock();
  const provider = new FakeProvider(clock, profile, { rttMs: 200 });
  const poll = createPollScope(clock.now);
  provider.manualChange(song, 0);
  const error =
    scripted === "429" ? new RateLimited(250) : new Error("offline");
  provider.script(scripted === "null" ? null : error);
  clock.advanceTo(at - 100);
  const request = poll(provider);
  clock.advanceTo(at + 100);
  try {
    const sample = await request;
    if (scripted !== "null" || sample !== null) {
      throw new Error("Expected the scripted poll outcome");
    }
    return sample;
  } catch (failure) {
    if (failure !== error || scripted === "null") {
      throw failure;
    }
    return null;
  }
};

const successfulPoll = async (
  profile: Capabilities,
  at: number,
  track: Binding,
  position: number,
  phase: Observation["phase"]
) => {
  const clock = FakeClock();
  const provider = new FakeProvider(clock, profile, {
    bufferMs: 200,
    rttMs: 200,
  });
  clock.advanceTo(at - 100);
  if (phase === "paused" || phase === "buffering") {
    provider.manualChange(track, position);
    const ack =
      phase === "paused" ? provider.pause() : provider.play(track, position);
    clock.advanceTo(clock.now());
    await ack;
  } else {
    const start = phase === "ended" ? track.providerDurationMs : position;
    clock.schedule(at, () => provider.manualChange(track, start));
  }
  const request = provider.observe();
  clock.advanceTo(at + 100);
  const sample = await request;
  if (!sample || sample.track !== track || sample.measuredAtMs !== at) {
    throw new Error("Missing physical sample at requested midpoint");
  }
  if (phase === "unknown") {
    return { ...sample, phase, isPlaying: false };
  }
  if (sample.phase !== phase) {
    throw new Error(`Requested ${phase}, observed ${sample.phase}`);
  }
  return sample;
};

interface Poll {
  readonly letter: Letter;
  readonly sample: Observation | null;
  readonly slot: number;
}

// Share fake I/O among the pure decision branches. A phase override models
// an adapter event (the fake itself never emits "unknown"). Each slot has a
// distinct request number, including when a prior request returned null.
const pollSet = async (plan: Schedule, profile: Capabilities, slot: number) => {
  const at = plan.times[slot];
  if (at === undefined) {
    throw new RangeError("Invalid poll slot");
  }
  const tracks = {
    current: slot === 3 ? plan.next.binding : song,
    outgoing: song,
    autoplay,
    manual: chosen,
    replay: song,
  };
  const positions = {
    current: slot === 3 ? at - plan.boundary : Math.min(at, 209_999),
    outgoing: Math.min(at, 209_999),
    autoplay: at - 207_000,
    manual: at - 193_000,
    replay: Math.max(0, at - plan.boundary),
  };
  const read = async (letter: Letter): Promise<Poll> => {
    if (letter.outcome !== "ok") {
      return {
        letter,
        slot,
        sample: await missingPoll(profile, at, letter.outcome),
      };
    }
    const { phase, identity } = letter;
    const sample = await successfulPoll(
      profile,
      at,
      tracks[identity],
      positions[identity],
      phase
    );
    return { letter, slot, sample: { ...sample, sampleN: slot + 10 } };
  };
  return await Promise.all(alphabet.map(read));
};

interface Trace {
  readonly confirmed: boolean;
  readonly earlier: Poll;
  readonly later: Poll;
  readonly plan: Schedule;
  readonly profile: Capabilities;
}

const violation = (rule: string, trace: Trace): never => {
  const { earlier, later, plan, profile, confirmed } = trace;
  throw new Error(
    `${rule}: ${JSON.stringify({
      confirmed,
      profile,
      revision: plan.revision,
      next: plan.next.binding.providerTrackId,
      earlier,
      later,
    })}`
  );
};

const prefix = async (profile: Capabilities, confirmed: boolean) => {
  const rig = player(profile, profile.initialLatencyMs);
  rig.step(first, 203_000);
  if (!confirmed) {
    rig.provider.script(null);
  }
  return (await rig.poll(first, 204_000)).memory;
};

const timingPairs = [
  [0, 1],
  [0, 2],
  [0, 3],
  [1, 2],
  [1, 3],
  [2, 3],
] as const;

type Decision = ReturnType<typeof decide>;

const live = (sample: Observation | null) =>
  sample?.phase === "playing" || sample?.phase === "paused";

// Until B is commanded, even the room's incoming title can be an
// independent manual choice. An old end is not consent to replace it.
const alien = ({ sample }: Poll) => live(sample) && sample?.track !== song;

const checkDivergence = (trace: Trace, boundary: Decision, end: Decision) => {
  const { earlier, later, confirmed, profile, plan } = trace;
  const firstManual = confirmed && earlier.slot === 0 && alien(earlier);
  if (firstManual && later.slot === 3 && boundary.actions.length) {
    violation("I1 first manual observation did not freeze", trace);
  }
  if (
    firstManual &&
    live(later.sample) &&
    earlier.sample?.track === later.sample?.track &&
    end.sync !== "diverged"
  ) {
    violation("I1 missing second manual confirmation", trace);
  }
  if (boundary.sync !== "diverged" && end.sync !== "diverged") {
    return;
  }
  if (!(live(earlier.sample) && live(later.sample))) {
    violation("I1 divergence without two live reports", trace);
  }
  if (
    end.sync !== "diverged" ||
    end.actions.length ||
    boundary.actions.length
  ) {
    violation("I1 handoff over manual playback", trace);
  }
  const now = plan.boundary + 3000;
  const recovered = decide(first, [], profile, end.memory, now);
  if (recovered.actions.length || recovered.sync !== "diverged") {
    violation("I1 lost divergence on a revision", trace);
  }
  const consent = decide(
    { ...plan.next, rejoin: true },
    [],
    profile,
    recovered.memory,
    now + 1000
  );
  if (consent.actions[0]?.type !== "play") {
    violation("I1 explicit rejoin did not launch", trace);
  }
};

const checkLaunch = (trace: Trace, edge: Decision, end: Decision) => {
  const { plan, profile, earlier, later } = trace;
  const commands =
    edge === end ? edge.actions : [...edge.actions, ...end.actions];
  if (commands.length > 1) {
    violation("I2 duplicate handoff", trace);
  }
  const [command] = commands;
  if (command) {
    if (command.type !== "play" || command.ref !== plan.next.binding) {
      violation("I2 wrong boundary command", trace);
    }
    return;
  }
  if (end.sync === "diverged") {
    if (!(alien(earlier) || alien(later))) {
      violation("I2 false divergence on expected recordings", trace);
    }
    return;
  }
  // Resolve every ambiguous prefix with the owned song still playing. A
  // decision that never retries the armed target cannot pass this suffix.
  const now = plan.boundary + 2100;
  const progress: Observation = {
    measuredAtMs: now - 100,
    sampleN: 14,
    uncertaintyMs: 100,
    track: song,
    positionMs: 209_999,
    isPlaying: true,
    phase: "playing",
  };
  const resolved = decide(plan.next, [progress], profile, end.memory, now);
  const [action] = resolved.actions;
  if (action?.type !== "play" || action.ref !== plan.next.binding) {
    violation("I2 conclusive recovery never launched next item", trace);
  }
  if (!(alien(earlier) || alien(later))) {
    const terminal: Observation = {
      ...progress,
      phase: "ended",
      isPlaying: false,
      positionMs: song.providerDurationMs,
    };
    const retry = decide(plan.next, [terminal], profile, end.memory, now);
    if (retry.actions[0]?.type !== "play") {
      violation("I2 outgoing end left an unambiguous handoff silent", trace);
    }
  }
};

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

const gateWords = async (profile: Capabilities, playing: boolean) => {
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
  const issue = (at: number, memory: FollowerMemory) =>
    decide(target, gateInputs(playing, at).seek, profile, memory, at);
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
  if (one.actions[0]?.type !== "seek" || two.actions[0]?.type !== "seek") {
    throw new Error("I3 could not establish the two-correction transcript");
  }
  // These deadlines come from the externally supplied issue/settle times,
  // never from the reducer's pending state, error counters or quietUntil.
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
      { batch: seek, expected: open ? "seek" : undefined },
      { batch: mismatch, expected: open ? correction : undefined },
      ...invalid.map((batch) => ({ batch, expected: undefined })),
    ];
    for (const { batch, expected } of cases) {
      const { actions } = decide(target, batch, profile, prior.memory, ms);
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
  const paths = profiles.flatMap((caps) => [
    gateWords(caps, true),
    gateWords(caps, false),
  ]);
  expect(await Promise.all(paths)).toEqual(new Array(8).fill(60));
});

const checkIsolation = (trace: Trace, boundary: Decision, end: Decision) => {
  const { later, profile, plan } = trace;
  if (
    !boundary.actions.length ||
    later.slot !== 3 ||
    later.letter.outcome !== "ok" ||
    later.letter.identity !== "outgoing"
  ) {
    return;
  }
  const at = plan.boundary + 2000;
  const stop = decide(
    { ...plan.next, binding: null },
    [],
    profile,
    end.memory,
    at
  );
  if (
    stop.actions.length ||
    end.sync === "synced" ||
    end.sync === "waitingTail"
  ) {
    violation("I4 outgoing evidence controlled the new recording", trace);
  }
  if (live(later.sample) && end.sync !== "settling") {
    violation("I4 outgoing evidence settled the new launch", trace);
  }
  // A stale pause could confer ownership without allowing an immediate stop.
  // Probe that branch independently: there must be no owned title to abandon.
  const foreign = [at, at + 1000].map(
    (ms): Observation => ({
      measuredAtMs: ms,
      sampleN: ms,
      uncertaintyMs: 100,
      track: chosen,
      positionMs: ms - at,
      isPlaying: true,
      phase: "playing",
    })
  );
  const probe = decide(plan.next, foreign, profile, end.memory, at + 1100);
  if (probe.sync === "diverged" || probe.actions.length) {
    violation("I4 outgoing evidence granted ownership", trace);
  }
};

const explore = (trace: Trace, initial: FollowerMemory) => {
  const { plan, profile, earlier, later } = trace;
  let memory = initial;
  const step = (
    room: FollowerTarget,
    now: number,
    ...batch: (Observation | null)[]
  ) => {
    const result = decide(room, batch, profile, memory, now);
    ({ memory } = result);
    return result;
  };
  const poll = (slot: number) =>
    [earlier, later].find((item) => item.slot === slot);
  const pre = poll(0);
  if (pre && step(first, 207_800, pre.sample).actions.length) {
    violation("I3 correction before settlement or during quiet", trace);
  }
  const ticks = [step(first, 210_000)];
  if (plan.revision === "pause/resume") {
    ticks.push(step(plan.paused, 210_500), step(plan.active, 211_500));
  }
  const tail = poll(1);
  if (tail) {
    ticks.push(step(plan.active, 212_100, tail.sample));
  }
  if (ticks.some((result) => result.actions.length)) {
    violation("I3 command in the tail", trace);
  }
  const at = poll(2);
  const edge = at
    ? step(plan.next, plan.boundary + 100, at.sample)
    : step(plan.next, plan.boundary);
  const post = poll(3);
  const end = post ? step(plan.next, plan.boundary + 1100, post.sample) : edge;
  checkDivergence(trace, edge, end);
  checkLaunch(trace, edge, end);
  checkIsolation(trace, edge, end);
};

const enumerate = async (
  profile: Capabilities,
  plan: Schedule,
  confirmed: boolean
) => {
  const initial = await prefix(profile, confirmed);
  const slots = await Promise.all(
    plan.times.map((_, slot) => pollSet(plan, profile, slot))
  );
  let count = 0;
  for (const [left, right] of timingPairs) {
    for (const earlier of slots[left] ?? []) {
      for (const later of slots[right] ?? []) {
        explore({ profile, plan, confirmed, earlier, later }, initial);
        count += 1;
      }
    }
  }
  return count;
};

test.each(profiles)(
  "I1–I4 exhaustive two-poll boundary words for %j",
  async (profile) => {
    const traces = revisions.flatMap((revision) =>
      [incoming, song].flatMap((binding) => {
        const plan = schedule(revision, binding);
        return [
          enumerate(profile, plan, true),
          enumerate(profile, plan, false),
        ];
      })
    );
    // Both initial ownership states × both bindings × three revisions,
    // six ordered pairs of slots and 28 independent outcomes per poll.
    const counts = await Promise.all(traces);
    expect(counts).toEqual(new Array(12).fill(6 * 28 ** 2));
  }
);
