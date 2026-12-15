import { expect, test } from "bun:test";
import type { Capabilities, Observation } from "./adapter";
import type { FollowerMemory } from "./follower";
import { decide } from "./follower";
import type { ActiveTarget } from "./follower-fixture";
import {
  autoplay,
  first,
  hostTimeline,
  player,
  recording,
  spotify,
} from "./follower-fixture";
import { positionAt } from "./playback";
import { FakeClock, FakeProvider } from "./testing";

const programs = [
  "none",
  "pause/resume",
  "skip",
  "forward",
  "rewind",
  "within tail",
  "pause/seek/resume",
  "consecutive seeks",
] as const;
type Program = (typeof programs)[number];
const times = [208_000, 211_500, 213_000, 214_500];
const profiles = [
  spotify,
  { ...spotify, initialLatencyMs: 100, seekGranularityMs: 1000 },
];
const manual = recording("manual", 600_000);
const letters = [
  "playing",
  "ended",
  "autoplay",
  "manual",
  "unknown",
  "null",
] as const;
type Letter = (typeof letters)[number];
type Slot = 0 | 1 | 2 | 3;
type Word = readonly (Letter | undefined)[];

interface Event {
  readonly at: number;
  readonly slot?: Slot;
  readonly target: ActiveTarget;
}

const hostEdits = (
  program: Program,
  at: number,
  current: ActiveTarget,
  edit: (time: number, action: number | "next" | "play" | "pause") => void
) => {
  const position = positionAt(current.playback, at);
  switch (program) {
    case "none":
      return;
    case "pause/resume":
      edit(at, "pause");
      edit(at + 500, "play");
      return;
    case "skip":
      edit(at, "next");
      return;
    case "forward":
      edit(at, position + 500);
      return;
    case "rewind":
      // B starts at zero when the operation ties the natural deadline.
      // Enter its tail first so the following operation really is a rewind.
      if (position < 5000) {
        edit(at, 210_500);
      }
      edit(at, 5000);
      return;
    case "within tail":
      if (position < current.binding.providerDurationMs) {
        edit(at, 211_500);
      }
      edit(at, 210_500);
      return;
    case "pause/seek/resume":
      edit(at, "pause");
      edit(at + 100, 210_500);
      edit(at + 500, "play");
      return;
    case "consecutive seeks":
      edit(at, 15_000);
      edit(at + 100, 30_000);
      return;
    default:
      return program satisfies never;
  }
};

const schedule = (program: Program, at: number, tick: boolean) => {
  const host = hostTimeline();
  const events: Event[] = [{ at: 202_000, target: host.target(), slot: 0 }];
  const natural = host.deadline();
  if (tick) {
    events.push({ at: Math.min(at - 800, 210_000), target: host.target() });
  }
  if (at > natural) {
    events.push({ at: natural, target: host.advance(natural) });
  }
  events.push({ at: at - 500, target: host.target(), slot: 1 });
  // Natural promotion wins a tie. The host command then uses B's new fence.
  if (at === natural) {
    events.push({ at, target: host.advance(at) });
  }
  let editedAt = at;
  hostEdits(program, at, host.target(), (time, action) => {
    events.push({ at: time, target: host.revise(time, action) });
    editedAt = time;
  });
  const active = host.target();
  const deadline = host.deadline();
  if (editedAt + 500 >= deadline) {
    throw new Error("Post-revision poll would run after promotion");
  }
  events.push({ at: editedAt + 400, target: active, slot: 2 });
  const incoming = host.advance(deadline);
  if (incoming.playback.currentItemId === active.playback.currentItemId) {
    throw new Error("The authority did not advance at its own deadline");
  }
  events.push({ at: deadline, target: incoming, slot: 3 });
  return { program, at, tick, events, active, incoming, deadline, editedAt };
};
type Plan = ReturnType<typeof schedule>;

const inLocalTail = (target: ActiveTarget, at: number) =>
  positionAt(target.playback, at) >= target.binding.providerDurationMs;

const physical = async (
  profile: Capabilities,
  target: ActiveTarget,
  at: number,
  letter: Letter,
  sampleN: number
): Promise<Observation | null> => {
  const clock = FakeClock();
  const provider = new FakeProvider(clock, profile, { rttMs: 200 });
  const tracks = {
    playing: target.binding,
    ended: target.binding,
    autoplay,
    manual,
    unknown: target.binding,
    null: target.binding,
  };
  const track = tracks[letter];
  const positions = {
    playing: positionAt(target.playback, at),
    ended: track.providerDurationMs,
    autoplay: at - 200_000,
    manual: at - 198_000,
    unknown: 0,
    null: 0,
  };
  if (letter === "null") {
    provider.script(null);
  }
  clock.advanceTo(at - 100);
  const position =
    letter === "ended"
      ? track.providerDurationMs
      : Math.min(positions[letter], track.providerDurationMs - 1);
  clock.schedule(at, () => provider.manualChange(track, position));
  const pending = provider.observe();
  clock.advanceTo(at + 100);
  const observed = await pending;
  if (!observed) {
    if (letter !== "null") {
      throw new Error("Missing physical observation");
    }
    return null;
  }
  if (letter === "unknown") {
    return { ...observed, phase: "unknown", isPlaying: false, sampleN };
  }
  if (observed.phase !== (letter === "ended" ? "ended" : "playing")) {
    throw new Error(`Unexpected phase for ${letter}`);
  }
  return { ...observed, sampleN };
};

// Generate each provider response once, then branch pure decide() calls.
// The final observation is of the outgoing player, before B is dispatched.
const observations = async (plan: Plan, profile: Capabilities) => {
  const polls = plan.events.filter((event) => event.slot !== undefined);
  const sets = await Promise.all(
    polls.map(async ({ at, target }, slot) => {
      const room = slot === 3 ? plan.active : target;
      const entries = await Promise.all(
        letters.map(
          async (letter) =>
            [
              letter,
              await physical(profile, room, at, letter, slot + 10),
            ] as const
        )
      );
      return new Map(entries);
    })
  );
  return (slot: Slot, letter: Letter) => {
    const result = sets[slot]?.get(letter);
    if (result === undefined) {
      throw new Error("Missing explorer input");
    }
    return result;
  };
};

// Omission is not a null response. Keep every combination of three of
// the four measurement slots, and all four-slot words.
const words: Word[] = [];
const buildWords = (prefix: Word, omitted: boolean) => {
  if (prefix.length === 4) {
    words.push(prefix);
    return;
  }
  if (!omitted) {
    buildWords([...prefix, undefined], true);
  }
  for (const letter of letters) {
    buildWords([...prefix, letter], omitted);
  }
};
buildWords([], false);

interface Trial {
  readonly initial: FollowerMemory;
  readonly plan: Plan;
  readonly profile: Capabilities;
  readonly read: Awaited<ReturnType<typeof observations>>;
  readonly word: Word;
}

interface Transcript {
  autoplay: boolean;
  diverged: boolean;
  frozen: boolean;
  lastCommand: number;
  launched: ActiveTarget;
  safe: boolean;
}

const fail = (trial: Trial, rule: string, at: number): never => {
  const { plan, profile, word } = trial;
  throw new Error(
    `${rule} at ${at}: ${JSON.stringify({
      program: plan.program,
      revisionTime: plan.at,
      tick: plan.tick,
      latency: profile.initialLatencyMs,
      word,
    })}`
  );
};

const recordPoll = (
  log: Transcript,
  event: Event,
  letter: Letter,
  sample: Observation | null
) => {
  if (letter === "manual") {
    log.safe = false;
    if (log.frozen) {
      log.diverged = true;
    }
    // The first slot precedes both the local tail and any host edit.
    // The prefix physically confirmed A, so this is not autoplay.
    if (event.slot === 0) {
      log.frozen = true;
    }
  }
  if (letter === "playing") {
    log.autoplay = false;
    if (sample?.track === log.launched.binding) {
      log.frozen = false;
    } else {
      // The room's new title, if never commanded, can be a manual choice.
      log.safe = false;
    }
  }
  if (letter === "autoplay") {
    // A room may pass through an entire occurrence with its play withheld.
    // That item's tail cannot certify a new title on the outgoing player.
    const commanded = event.target.binding === log.launched.binding;
    if (event.slot !== 3 && commanded && inLocalTail(event.target, event.at)) {
      log.autoplay = true;
    } else if (event.slot !== 3 || !log.autoplay) {
      log.safe = false;
      if (
        !commanded &&
        event.slot === 2 &&
        log.launched.binding === first.binding
      ) {
        log.frozen = true;
      }
    }
  }
};

const checkDecision = (
  trial: Trial,
  log: Transcript,
  event: Event,
  result: ReturnType<typeof decide>,
  letter?: Letter
) => {
  const { target, at } = event;
  const { actions, sync } = result;
  if (log.diverged && sync !== "diverged") {
    fail(trial, "I1 lost manual confirmation", at);
  }
  if (log.safe && sync === "diverged") {
    fail(trial, "I2 expected content falsely diverged", at);
  }
  if (sync === "diverged") {
    log.diverged = true;
  }
  if ((log.diverged || log.frozen) && actions.length) {
    fail(trial, "I1 command during manual playback", at);
  }
  const [action] = actions;
  if (!action) {
    return;
  }
  const issued = letter ? at + 100 : at;
  if (
    actions.length !== 1 ||
    issued - log.lastCommand < trial.profile.minCommandIntervalMs ||
    letter === "unknown" ||
    letter === "null" ||
    inLocalTail(target, issued) ||
    action.type === "seek"
  ) {
    fail(trial, "I3 command without eligible input", at);
  }
  log.lastCommand = issued;
  if (action.type === "pause") {
    if (target.playback.status !== "paused") {
      fail(trial, "I3 pause against a playing target", at);
    }
    return;
  }
  if (
    action.type !== "play" ||
    action.ref !== target.binding ||
    target.playback.status !== "playing" ||
    log.launched.playback.playbackRev === target.playback.playbackRev
  ) {
    fail(trial, "I3 wrong or repeated target launch", at);
  }
  log.launched = target;
  log.autoplay = false;
};

// Fork an independent, conclusive poll after each edit program. The real
// word still runs unchanged, including branches with no such poll at all.
const checkRetarget = (
  trial: Trial,
  log: Transcript,
  memory: FollowerMemory
) => {
  const { plan, profile } = trial;
  const { active, editedAt } = plan;
  const at = editedAt + 400;
  if (!log.safe || inLocalTail(active, at)) {
    return;
  }
  const launched =
    log.launched.playback.playbackRev === active.playback.playbackRev;
  const ended: Observation = {
    track: log.launched.binding,
    phase: "ended",
    isPlaying: false,
    positionMs: log.launched.binding.providerDurationMs,
    measuredAtMs: at,
    uncertaintyMs: 100,
    sampleN: 12,
  };
  const result = decide(active, [ended], profile, memory, at + 100);
  if (
    !launched &&
    plan.program !== "none" &&
    result.actions[0]?.type !== "play"
  ) {
    fail(trial, "I2 ended player stranded after host edit", at);
  }
  if (
    positionAt(active.playback, at) < 200_000 &&
    (result.sync === "waitingTail" || result.sync === "diverged")
  ) {
    fail(trial, "I4 old end poisoned new anchor", at);
  }
};

const checkBoundary = (
  trial: Trial,
  log: Transcript,
  memory: FollowerMemory
) => {
  const { plan, profile } = trial;
  const { deadline, incoming } = plan;
  if (log.diverged) {
    const sticky = decide(incoming, [], profile, memory, deadline + 900);
    if (sticky.sync !== "diverged" || sticky.actions.length) {
      fail(trial, "I1 lost sticky divergence", deadline);
    }
    return;
  }
  if (!log.safe || log.launched.binding === incoming.binding) {
    return;
  }
  // The only alien allowed here is a *previously confirmed* autoplay
  // still in the same tail. Never infer this exemption from divergence.
  const observed: Observation = {
    track: log.autoplay ? autoplay : log.launched.binding,
    phase: "playing",
    isPlaying: true,
    positionMs: log.autoplay ? deadline - 199_000 : 209_999,
    measuredAtMs: deadline + 1000,
    uncertaintyMs: 100,
    sampleN: 14,
  };
  const retry = decide(incoming, [observed], profile, memory, deadline + 1100);
  const [action] = retry.actions;
  if (action?.type !== "play" || action.ref !== incoming.binding) {
    fail(trial, "I2 lost natural boundary play", deadline);
  }
};

const explore = (trial: Trial) => {
  const { plan, word, profile, read } = trial;
  const log: Transcript = {
    autoplay: false,
    diverged: false,
    frozen: false,
    lastCommand: 0,
    launched: first,
    safe: true,
  };
  let memory = trial.initial;
  for (const event of plan.events) {
    const { at, target, slot } = event;
    if (slot === 2) {
      checkRetarget(trial, log, memory);
    }
    const letter = slot === undefined ? undefined : word[slot];
    // Promotion still happens even without a poll.
    if (slot !== undefined && slot !== 3 && !letter) {
      continue;
    }
    const batch: (Observation | null)[] = [];
    if (slot !== undefined && letter) {
      const sample = read(slot, letter);
      recordPoll(log, event, letter, sample);
      batch.push(sample);
    }
    const result = decide(
      target,
      batch,
      profile,
      memory,
      letter ? at + 100 : at
    );
    checkDecision(trial, log, event, result, letter);
    ({ memory } = result);
  }
  checkBoundary(trial, log, memory);
};

const runSchedule = async (
  program: Program,
  at: number,
  profile: Capabilities,
  tick: boolean
) => {
  const plan = schedule(program, at, tick);
  const rig = player(profile, profile.initialLatencyMs);
  rig.step(first, 0);
  const initial = (await rig.poll(first, 2000)).memory;
  const read = await observations(plan, profile);
  let count = 0;
  for (const word of words) {
    explore({ initial, plan, profile, read, word });
    count += 1;
  }
  return count;
};

test.each(programs)(
  "I1–I4 three- and four-poll words around host %s at every boundary timing",
  async (program) => {
    const trials = times.flatMap((time) =>
      profiles.flatMap((profile) => [
        runSchedule(program, time, profile, false),
        runSchedule(program, time, profile, true),
      ])
    );
    const counts = await Promise.all(trials);
    expect(counts).toEqual(new Array(16).fill(4 * 6 ** 3 + 6 ** 4));
  }
);
