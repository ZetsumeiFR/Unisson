import type { Capabilities, Observation, ProviderCommand } from "./adapter";
import { snapPosition } from "./adapter";
import type { ClockEstimate } from "./clock";
import type { IdentityHistory, Timeline } from "./follower-identity";
import {
  beforeAnchor,
  begin,
  identifiable,
  inTail,
  observeIdentity,
  played,
  present,
  revise,
  same,
} from "./follower-identity";
import type { PlaybackState } from "./playback";
import { positionAt } from "./playback";
import type { Binding, Member } from "./protocol";

export interface FollowerTarget {
  readonly binding: Binding | null;
  readonly clock: ClockEstimate;
  readonly playback: PlaybackState;
  /** One-shot explicit user consent to take over playback again. */
  readonly rejoin?: boolean;
}

// Each decision mutates only a private copy. Nested records are immutable.
interface State {
  accurate: boolean;
  corrections: readonly number[];
  history: IdentityHistory;
  lastCommand: number;
  latency: number;
  measured: number;
  pending: ProviderCommand | null;
  quietUntil: number;
  sampleN: number;
  start: "arrival" | "transport" | null;
  sync: Member["sync"];
  violation: { readonly sign: number; readonly since: number } | null;
}

/** Opaque carry-forward value for one follower. */
export type FollowerMemory = Readonly<State>;
interface Decision {
  readonly actions: readonly ProviderCommand[];
  readonly memory: FollowerMemory;
  readonly sync: Member["sync"];
}

type Intent =
  | {
      readonly source: "target";
      readonly command: Exclude<ProviderCommand, { type: "seek" }>;
    }
  | {
      readonly source: "correction";
      readonly command: ProviderCommand;
      readonly sample: Observation;
    };

const MAX_DRIFT_MS = 1500;
const bounded = (latency: number) => Math.max(0, Math.min(2000, latency));
const initial = (caps: Capabilities, timeline: Timeline): State => ({
  history: begin(timeline),
  sync: "syncing",
  start: "arrival",
  sampleN: -1,
  measured: Number.NEGATIVE_INFINITY,
  latency: bounded(caps.initialLatencyMs),
  lastCommand: Number.NEGATIVE_INFINITY,
  pending: null,
  quietUntil: Number.NEGATIVE_INFINITY,
  corrections: [],
  accurate: false,
  violation: null,
});

const resetDrift = (state: State) => {
  state.violation = null;
  state.accurate = false;
};

const prepare = (
  target: FollowerTarget,
  caps: Capabilities,
  memory: FollowerMemory | undefined,
  now: number
): State => {
  const { playback, binding, clock, rejoin } = target;
  const prior = memory && present(memory.history).timeline;
  const offsetMs =
    clock.status === "ready" ? clock.offsetMs : (prior?.offsetMs ?? 0);
  const timeline = { playback, binding, offsetMs };
  if (!(memory && prior)) {
    return initial(caps, timeline);
  }
  const state = { ...memory };
  const changed = prior.playback.currentItemId !== playback.currentItemId;
  const revised =
    changed || prior.playback.playbackRev !== playback.playbackRev;
  const resolved = binding !== null && !same(binding, prior.binding);
  const rebound =
    resolved ||
    binding?.providerDurationMs !== prior.binding?.providerDurationMs;
  if (rejoin) {
    state.history = begin(timeline);
  } else if (revised || rebound || offsetMs !== prior.offsetMs) {
    state.history = revise(memory.history, timeline, revised, now);
  }
  if (rejoin || revised || rebound) {
    resetDrift(state);
    state.sync = "syncing";
  }
  if (changed) {
    state.corrections = [];
  }
  if (rejoin) {
    state.pending = null;
  }
  if (
    rejoin ||
    changed ||
    resolved ||
    (revised && memory.sync === "waitingTail") ||
    prior.playback.status !== playback.status
  ) {
    state.start = "transport";
  }
  return state;
};

const acceptBatch = (
  state: State,
  observations: readonly (Observation | null)[],
  now: number
) => {
  const fresh: (Observation | null)[] = [];
  for (const sample of observations) {
    if (sample) {
      if (
        sample.sampleN <= state.sampleN ||
        sample.measuredAtMs < state.measured ||
        sample.measuredAtMs > now
      ) {
        continue;
      }
      state.sampleN = sample.sampleN;
      state.measured = sample.measuredAtMs;
    }
    fresh.push(sample);
  }
  // Identity remains evidence during clock resync, even when a new anchor
  // makes that same sample unusable for drift or command settlement.
  const { history, accepted } = observeIdentity(
    state.history,
    fresh,
    MAX_DRIFT_MS
  );
  state.history = history;
  return accepted;
};

const uncertaintyOf = (
  sample: Observation,
  clock: ClockEstimate,
  capabilities: Capabilities
) =>
  (clock.uncertaintyMs ?? Number.POSITIVE_INFINITY) +
  (sample.uncertaintyMs ?? Number.POSITIVE_INFINITY) +
  capabilities.observationStalenessMs;

const conclusive = (
  sample: Observation,
  clock: ClockEstimate,
  capabilities: Capabilities
) =>
  capabilities.reportsState &&
  sample.track !== null &&
  (sample.phase === "playing" || sample.phase === "paused") &&
  sample.uncertaintyMs !== null &&
  sample.uncertaintyMs >= 0 &&
  Number.isFinite(sample.positionMs) &&
  uncertaintyOf(sample, clock, capabilities) <= 500;

const settle = (state: State, sample: Observation) => {
  if (!state.pending) {
    return true;
  }
  const elapsed = sample.measuredAtMs - state.lastCommand;
  if (
    (state.pending.type === "seek" && elapsed < state.latency) ||
    (state.pending.type === "play" && !sample.isPlaying) ||
    (state.pending.type === "pause" && sample.isPlaying)
  ) {
    state.sync = "settling";
    return false;
  }
  state.latency = bounded(state.latency * 0.75 + elapsed * 0.25);
  state.quietUntil = sample.measuredAtMs + 5000;
  state.pending = null;
  return true;
};

const recordDrift = (
  state: State,
  sample: Observation,
  error: number,
  uncertainty: number
) => {
  const accurate = Math.abs(error) + uncertainty <= 1000;
  state.sync = accurate && state.accurate ? "synced" : "syncing";
  state.accurate = accurate;
  if (
    Math.abs(error) <= MAX_DRIFT_MS ||
    sample.measuredAtMs < state.quietUntil
  ) {
    state.violation = null;
    return false;
  }
  const sign = Math.sign(error);
  if (state.violation?.sign !== sign) {
    state.violation = { sign, since: sample.measuredAtMs };
    return false;
  }
  return sample.measuredAtMs - state.violation.since >= 750;
};

/** Times are local monotonic milliseconds. Pass new samples in delivery order;
 * an empty batch is a transport/timer tick, not a null progress response. */
export const decide = (
  target: FollowerTarget,
  observations: readonly (Observation | null)[],
  capabilities: Capabilities,
  memory: FollowerMemory | undefined,
  nowMs: number
): Decision => {
  const { playback, clock, binding } = target;
  const state = prepare(target, capabilities, memory, nowMs);
  const result = (sync: Member["sync"]): Decision => {
    state.sync = sync;
    return { actions: [], memory: state, sync };
  };
  const fresh = acceptBatch(state, observations, nowMs);
  const frame = present(state.history);
  const { owner, timeline } = frame;
  if (owner.kind === "diverged") {
    return result("diverged");
  }
  if (owner.kind === "suspect") {
    resetDrift(state);
    state.sync = "syncing";
  }
  state.corrections = state.corrections.filter((time) => nowMs - time < 30_000);
  const last = fresh.at(-1);
  const canPause = owner.kind === "owned" && owner.transport === "active";
  const commandDenial = (intent: Intent): Member["sync"] | undefined => {
    const { command } = intent;
    if (
      owner.kind === "suspect" ||
      (owner.kind === "owned" && owner.transport === "uncertain") ||
      last === null ||
      (last && !identifiable(last)) ||
      nowMs - state.lastCommand < capabilities.minCommandIntervalMs ||
      (command.type === "pause" &&
        (!canPause || state.pending?.type === "pause"))
    ) {
      return state.sync;
    }
    if (intent.source === "target") {
      return;
    }
    const { sample } = intent;
    // A matching, already-running player may be aligned in place. Resuming
    // or pausing it additionally requires our confirmed play for this item.
    const ownsItem =
      owner.kind === "owned" &&
      owner.claim.item === playback.currentItemId &&
      same(owner.claim.ref, binding);
    const inPlace =
      command.type === "seek" && owner.kind === "free" && sample.isPlaying;
    if (
      state.pending ||
      sample.measuredAtMs < state.quietUntil ||
      !(ownsItem || inPlace) ||
      !same(sample.track, binding) ||
      !conclusive(sample, clock, capabilities)
    ) {
      return state.sync;
    }
    if (state.corrections.length >= 2) {
      return "blocked";
    }
  };
  const issue = (
    intent: Intent,
    sync: Member["sync"] = "settling"
  ): Decision => {
    const refusal = commandDenial(intent);
    if (refusal) {
      return result(refusal);
    }
    const { command } = intent;
    if (intent.source === "correction") {
      state.corrections = [...state.corrections, nowMs];
    }
    if (command.type === "play" && playback.status !== "idle") {
      // The EWMA includes time until our next poll. It projects the launch
      // position but must not extend the provider's expected startup window.
      state.history = played(
        state.history,
        { item: playback.currentItemId, ref: command.ref },
        command.positionMs,
        nowMs,
        bounded(capabilities.initialLatencyMs)
      );
    }
    state.start = null;
    state.lastCommand = nowMs;
    state.pending = command;
    resetDrift(state);
    state.sync = sync;
    return { actions: [command], memory: state, sync };
  };
  const stop = (sync: "inactive" | "unavailable") => {
    state.sync = sync;
    return issue({ source: "target", command: { type: "pause" } }, sync);
  };
  if (playback.status === "idle") {
    return stop("inactive");
  }
  if (!binding) {
    return stop("unavailable");
  }
  const waiting = inTail(frame, nowMs);
  if (clock.status !== "ready" || clock.uncertaintyMs > 250) {
    return result(waiting ? "waitingTail" : "syncing");
  }
  const serverNow = nowMs + clock.offsetMs;
  if (positionAt(playback, serverNow) >= playback.canonicalDurationMs) {
    return stop("inactive");
  }
  if (waiting) {
    return result("waitingTail");
  }
  const projected = () =>
    snapPosition(
      positionAt(playback, serverNow + state.latency),
      capabilities.seekGranularityMs,
      Math.min(binding.providerDurationMs, playback.canonicalDurationMs)
    );
  const play = () => ({
    type: "play" as const,
    ref: binding,
    positionMs: projected(),
  });
  const transport = () => {
    if (owner.kind === "suspect") {
      return result("syncing");
    }
    if (state.start && playback.status === "paused" && canPause) {
      return issue({ source: "target", command: { type: "pause" } });
    }
    const launch =
      state.start === "transport" ||
      (state.start === "arrival" &&
        (!observations.length || last?.phase === "paused")) ||
      (owner.kind === "free" && last?.track && !same(last.track, binding));
    if (playback.status === "playing" && launch) {
      return issue({ source: "target", command: play() });
    }
  };
  const immediate = transport();
  if (immediate) {
    return immediate;
  }
  const evaluate = (sample: Observation | null): Intent | undefined => {
    if (!(sample && identifiable(sample))) {
      state.sync = sample?.phase === "buffering" ? "buffering" : "syncing";
      return;
    }
    if (!same(sample.track, binding)) {
      resetDrift(state);
      return;
    }
    state.start = null;
    if (!conclusive(sample, clock, capabilities)) {
      state.sync = "syncing";
      return;
    }
    if (!settle(state, sample)) {
      return;
    }
    if (sample.isPlaying !== (playback.status === "playing")) {
      state.sync = "syncing";
      resetDrift(state);
      return {
        source: "correction",
        sample,
        command: sample.isPlaying ? { type: "pause" } : play(),
      };
    }
    const error =
      sample.positionMs -
      positionAt(playback, sample.measuredAtMs + clock.offsetMs);
    const uncertainty = uncertaintyOf(sample, clock, capabilities);
    if (recordDrift(state, sample, error, uncertainty)) {
      return {
        source: "correction",
        sample,
        command: { type: "seek", positionMs: projected() },
      };
    }
  };
  let action: Intent | undefined;
  for (const sample of fresh) {
    if (
      sample &&
      (sample.measuredAtMs < state.lastCommand ||
        beforeAnchor(timeline, sample.measuredAtMs))
    ) {
      continue;
    }
    action = evaluate(sample);
  }
  return action ? issue(action) : result(state.sync);
};
