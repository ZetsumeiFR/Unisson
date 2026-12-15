import type { Observation, ProviderRef } from "./adapter";
import type { PlaybackState } from "./playback";
import { positionAt } from "./playback";
import type { Binding } from "./protocol";

interface Claim {
  readonly item: string;
  readonly ref: Binding;
}

interface Autoplay {
  readonly ref: ProviderRef;
  readonly untilMs: number;
}

type Ownership =
  | { readonly kind: "free" }
  | { readonly kind: "requested"; readonly claim: Claim }
  | {
      readonly kind: "owned";
      readonly autoplay?: Autoplay;
      readonly claim: Claim;
      readonly transport: "active" | "paused" | "uncertain" | "released";
    }
  | {
      readonly kind: "suspect";
      readonly autoplay?: Autoplay;
      readonly claim: Claim;
      readonly incoming?: Claim;
    }
  | { readonly kind: "diverged" };

export interface Timeline {
  readonly binding: Binding | null;
  readonly offsetMs: number;
  readonly playback: PlaybackState;
}

interface Launch {
  readonly at: number;
  readonly claim: Claim;
  readonly effectAt: number;
  readonly positionMs: number;
  readonly type: "play";
}

interface Measured {
  readonly followsRoom: boolean;
  readonly sample: Observation;
}

interface Starting {
  readonly launch: Launch;
  readonly previous: Measured | null;
}

// Position and end reports describe a particular run of a recording. A play
// starts a new run even when the item and provider ids are unchanged.
type Progress = "tracking" | "ended" | Starting;

interface Frame {
  readonly observed: Measured | null;
  readonly owner: Ownership;
  readonly progress: Progress;
  readonly timeline: Timeline;
}

type Change =
  | { readonly at: number; readonly type: "room"; readonly timeline: Timeline }
  | Launch;

// The cursor is the provider's last measurement, not our last decision. Only
// room changes and plays still ahead of that watermark need to be retained.
export interface IdentityHistory {
  readonly changes: readonly Change[];
  readonly cursor: Frame;
}

export const same = (a: ProviderRef | null, b: ProviderRef | null) =>
  a !== null &&
  a.provider === b?.provider &&
  a.providerTrackId === b.providerTrackId;

type Identified = Observation & {
  phase: "playing" | "paused" | "ended";
  track: ProviderRef;
};

export const identifiable = (sample: Observation): sample is Identified =>
  sample.track !== null &&
  sample.phase !== "unknown" &&
  sample.phase !== "buffering";

export const beforeAnchor = ({ playback, offsetMs }: Timeline, ms: number) =>
  playback.status === "idle" || ms + offsetMs < playback.anchorServerTimeMs;

export const inTail = ({ timeline, progress }: Frame, ms: number) => {
  const { playback, binding, offsetMs } = timeline;
  if (playback.status === "idle" || !binding || beforeAnchor(timeline, ms)) {
    return false;
  }
  const position = positionAt(playback, ms + offsetMs);
  return (
    position < playback.canonicalDurationMs &&
    (progress === "ended" || position >= binding.providerDurationMs)
  );
};

type Confirmed = Extract<Ownership, { kind: "owned" | "suspect" }>;

const foreignIdentity = (
  frame: Frame,
  owner: Confirmed,
  sample: Identified
): Ownership => {
  const { claim, autoplay } = owner;
  if (autoplay && sample.measuredAtMs < autoplay.untilMs) {
    if (same(sample.track, autoplay.ref)) {
      return { kind: "owned", claim, transport: "released", autoplay };
    }
    // A second selection in the tail is not the autoplay we observed.
  } else if (
    claim.item === frame.timeline.playback.currentItemId &&
    same(claim.ref, frame.timeline.binding) &&
    inTail(frame, sample.measuredAtMs)
  ) {
    if (owner.kind === "suspect") {
      return owner;
    }
    return {
      kind: "owned",
      claim,
      autoplay: { ref: sample.track, untilMs: Number.POSITIVE_INFINITY },
      transport: "released",
    };
  }
  return owner.kind === "suspect"
    ? { kind: "diverged" }
    : { kind: "suspect", claim, autoplay };
};

const observeTransport = (owner: Ownership, sample: Observation): Ownership => {
  if (owner.kind !== "owned") {
    return owner;
  }
  // An ambiguous report cannot invent a new identity or erase the last
  // known one. It can still make a transport command unsafe.
  if (same(sample.track, owner.autoplay?.ref ?? null)) {
    return owner;
  }
  if (sample.phase === "ended" && same(sample.track, owner.claim.ref)) {
    return owner.autoplay ? owner : { ...owner, transport: "paused" };
  }
  return { ...owner, transport: "uncertain" };
};

const identify = (frame: Frame, sample: Observation): Ownership => {
  const { owner } = frame;
  if (owner.kind === "free" || owner.kind === "diverged") {
    return owner;
  }
  if (!identifiable(sample) || sample.phase === "ended") {
    return observeTransport(owner, sample);
  }
  const { claim } = owner;
  const incoming = owner.kind === "suspect" && owner.incoming;
  const transport = sample.isPlaying ? "active" : "paused";
  if (incoming && same(sample.track, incoming.ref)) {
    return { kind: "owned", claim: incoming, transport };
  }
  if (same(sample.track, claim.ref)) {
    if (incoming) {
      return { kind: "requested", claim: incoming };
    }
    return { kind: "owned", claim, transport };
  }
  if (owner.kind === "requested") {
    return owner;
  }
  return foreignIdentity(frame, owner, sample);
};

const request = (owner: Ownership, { claim, effectAt }: Launch): Ownership => {
  // A late measurement may have frozen playback before an already issued
  // command. Only explicit rejoin can override confirmed divergence.
  if (owner.kind === "diverged") {
    return owner;
  }
  if (owner.kind === "suspect") {
    return { ...owner, incoming: claim };
  }
  if (
    owner.kind === "owned" &&
    owner.claim.item === claim.item &&
    same(owner.claim.ref, claim.ref)
  ) {
    // Rewinding an owned occurrence is not an initial takeover. The known
    // autoplay can still be visible while the replacement is loading.
    if (owner.autoplay) {
      return { ...owner, autoplay: { ...owner.autoplay, untilMs: effectAt } };
    }
    return { kind: "owned", claim, transport: "active" };
  }
  return { kind: "requested", claim };
};

const continuous = (previous: Timeline, next: Timeline) => {
  const { playback } = next;
  return (
    playback.status !== "idle" &&
    previous.playback.currentItemId === playback.currentItemId &&
    same(previous.binding, next.binding) &&
    positionAt(previous.playback, playback.anchorServerTimeMs) ===
      playback.anchorPositionMs
  );
};

const carryOwner = ({ owner, timeline }: Frame, next: Timeline): Ownership => {
  if (!("autoplay" in owner && owner.autoplay)) {
    return owner;
  }
  const prior = timeline.playback;
  const { playback } = next;
  // Only a natural handoff has the outgoing deadline as its anchor. A skip
  // or lost binding cannot certify an unrelated post-transition observation.
  const natural =
    prior.status === "playing" &&
    playback.status !== "idle" &&
    playback.currentItemId !== prior.currentItemId &&
    playback.anchorServerTimeMs ===
      prior.anchorServerTimeMs +
        (prior.canonicalDurationMs - prior.anchorPositionMs) / prior.rate;
  if (next.binding && (natural || continuous(timeline, next))) {
    return owner;
  }
  return {
    ...owner,
    autoplay: { ...owner.autoplay, untilMs: Number.NEGATIVE_INFINITY },
  };
};

const advance = (frame: Frame, change: Change): Frame => {
  if (change.type === "play") {
    // A previous request is not proof of what was actually in the player.
    const repeated =
      "claim" in frame.owner &&
      same(frame.observed?.sample.track ?? null, change.claim.ref);
    return {
      observed: frame.observed,
      timeline: frame.timeline,
      owner: request(frame.owner, change),
      progress: {
        launch: change,
        previous: repeated ? frame.observed : null,
      },
    };
  }
  // An early local end survives a pause/resume, but not a seek or a new item.
  const resetEnd =
    frame.progress === "ended" && !continuous(frame.timeline, change.timeline);
  return {
    observed: frame.observed,
    timeline: change.timeline,
    owner: carryOwner(frame, change.timeline),
    progress: resetEnd ? "tracking" : frame.progress,
  };
};

export const present = ({ cursor, changes }: IdentityHistory) =>
  changes.reduce(advance, cursor);

export const begin = (timeline: Timeline): IdentityHistory => ({
  cursor: {
    timeline,
    observed: null,
    owner: { kind: "free" },
    progress: "tracking",
  },
  changes: [],
});

export const revise = (
  history: IdentityHistory,
  timeline: Timeline,
  revised: boolean,
  now: number
): IdentityHistory => {
  const { playback, offsetMs } = timeline;
  const at =
    revised && playback.status !== "idle"
      ? Math.min(now, playback.anchorServerTimeMs - offsetMs)
      : now;
  // Receipt time of a room commit can be later than a local play issued
  // after its effective anchor. Keep room revisions in authoritative order.
  const changes = [...history.changes];
  const lastRoom = changes.findLast((change) => change.type === "room");
  const effective = Math.max(at, lastRoom?.at ?? at);
  changes.push({ type: "room", timeline, at: effective });
  changes.sort((a, b) => a.at - b.at);
  return { cursor: history.cursor, changes };
};

export const played = (
  history: IdentityHistory,
  claim: Claim,
  positionMs: number,
  at: number,
  startupMs: number
): IdentityHistory => ({
  cursor: history.cursor,
  changes: [
    ...history.changes,
    { type: "play", claim, positionMs, at, effectAt: at + startupMs },
  ],
});

const project = (observed: Observation, ms: number) =>
  observed.positionMs + (observed.isPlaying ? ms - observed.measuredAtMs : 0);

const stillPrevious = (
  { launch, previous }: Starting,
  sample: Identified,
  maxDriftMs: number
) => {
  if (!(previous && same(sample.track, launch.claim.ref))) {
    return false;
  }
  const { positionMs, measuredAtMs } = sample;
  const outgoing = Math.min(
    launch.claim.ref.providerDurationMs,
    project(previous.sample, measuredAtMs)
  );
  const elapsed = measuredAtMs - launch.at;
  const advanceMs = positionMs - launch.positionMs;
  const matchesOld = Math.abs(positionMs - outgoing) <= maxDriftMs;
  // A discontinuity into the requested position proves an early effect.
  // Conversely, uninterrupted progress on the outgoing timeline is not a
  // restart just because an estimated latency elapsed.
  if (
    !matchesOld &&
    sample.isPlaying &&
    advanceMs >= 0 &&
    advanceMs <= elapsed
  ) {
    return false;
  }
  const outsideLaunch =
    advanceMs < -maxDriftMs || advanceMs > elapsed + maxDriftMs;
  if (matchesOld && previous.followsRoom && outsideLaunch) {
    return true;
  }
  return measuredAtMs < launch.effectAt;
};

const priorRun = (
  { progress, timeline, observed }: Frame,
  sample: Observation,
  maxDriftMs: number
) => {
  if (!identifiable(sample)) {
    return false;
  }
  const { binding, playback, offsetMs } = timeline;
  const starting = typeof progress === "object";
  if (starting && stillPrevious(progress, sample, maxDriftMs)) {
    return true;
  }
  if (sample.phase !== "ended" || !binding || !same(sample.track, binding)) {
    return false;
  }
  const room = positionAt(playback, sample.measuredAtMs + offsetMs);
  if (starting) {
    // Until the first live match there is no position history for this run.
    // The room alone can corroborate an early end, never the outgoing player.
    return (
      progress.launch.claim.item !== playback.currentItemId ||
      binding.providerDurationMs > room + maxDriftMs
    );
  }
  // Cached terminal reports can outlive even the first fresh progress event.
  // An end must be reachable from the room or from the player's own progress
  // within the same drift allowance, including players that reset to zero.
  const local =
    observed && same(observed.sample.track, binding)
      ? project(observed.sample, sample.measuredAtMs)
      : 0;
  const end =
    sample.positionMs > 0 ? sample.positionMs : binding.providerDurationMs;
  return end > Math.max(room, local) + maxDriftMs;
};

const progressAfter = (
  { timeline, progress, owner }: Frame,
  sample: Observation
): Progress => {
  if (!identifiable(sample)) {
    return progress;
  }
  if (typeof progress === "object") {
    if (!same(sample.track, progress.launch.claim.ref)) {
      return progress;
    }
    return sample.phase === "ended" ? "ended" : "tracking";
  }
  if (
    !same(sample.track, timeline.binding) ||
    beforeAnchor(timeline, sample.measuredAtMs)
  ) {
    return progress;
  }
  if (sample.phase === "playing") {
    return "tracking";
  }
  if (sample.phase !== "ended") {
    return progress;
  }
  // A local end can shorten the current run, never the incoming occurrence
  // whose launch is still being decided in this very batch.
  const current =
    owner.kind === "free" ||
    (owner.kind === "owned" &&
      owner.claim.item === timeline.playback.currentItemId &&
      same(owner.claim.ref, timeline.binding));
  return current ? "ended" : progress;
};

const measured = (
  { timeline, observed }: Frame,
  sample: Observation,
  maxDriftMs: number
): Measured | null => {
  if (!identifiable(sample) || sample.phase === "ended") {
    return observed;
  }
  const { playback, offsetMs, binding } = timeline;
  const expected = positionAt(playback, sample.measuredAtMs + offsetMs);
  const followsRoom =
    same(sample.track, binding) &&
    Math.abs(sample.positionMs - expected) <= maxDriftMs;
  return { sample, followsRoom };
};

export const observeIdentity = (
  history: IdentityHistory,
  fresh: readonly (Observation | null)[],
  maxDriftMs: number
) => {
  let { cursor } = history;
  const { changes } = history;
  const accepted: (Observation | null)[] = [];
  let index = 0;
  for (const sample of fresh) {
    if (!sample) {
      accepted.push(null);
      continue;
    }
    const ms = sample.measuredAtMs;
    let change = changes[index];
    while (change && change.at <= ms) {
      cursor = advance(cursor, change);
      index += 1;
      change = changes[index];
    }
    // A replay's previous state cannot confirm ownership, settle a command
    // or supply drift. An end alone never proves that a new run has started.
    if (priorRun(cursor, sample, maxDriftMs)) {
      continue;
    }
    accepted.push(sample);
    cursor = {
      observed: measured(cursor, sample, maxDriftMs),
      timeline: cursor.timeline,
      owner: identify(cursor, sample),
      progress: progressAfter(cursor, sample),
    };
  }
  return { history: { cursor, changes: changes.slice(index) }, accepted };
};
