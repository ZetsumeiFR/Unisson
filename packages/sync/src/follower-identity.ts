import type { Observation, ProviderRef } from "./adapter";
import type { PlaybackState } from "./playback";
import { positionAt } from "./playback";
import type { Binding } from "./protocol";

// Comparing two provider readings needs less slack than comparing a
// provider's position with the room. Neither controls the seek threshold.
const REPLAY_JITTER_MS = 250;
const ROOM_POSITION_TOLERANCE_MS = 1500;

interface Claim {
  readonly at: number;
  readonly item: string;
  readonly positionMs: number;
  readonly ref: Binding;
}

interface Autoplay {
  readonly observed: Identified;
  readonly recheck: boolean;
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
      readonly interrupted: boolean;
      readonly unexpected: Identified;
    }
  | { readonly kind: "diverged" };

export interface Timeline {
  readonly binding: Binding | null;
  readonly offsetMs: number;
  readonly playback: PlaybackState;
}

interface Launch extends Claim {
  readonly effectAt: number;
  readonly type: "play";
}

interface Measured {
  readonly followsRoom: boolean;
  readonly playbackRev: number;
  readonly sample: Observation;
}

interface Starting {
  readonly launch: Launch;
  readonly outgoing: Claim | null;
  readonly previous: Measured | null;
}

// Position and end reports describe a particular run of a recording. A play
// starts a new run even when the item and provider ids are unchanged.
type Progress = "unstarted" | "tracking" | "ended" | Starting;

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

// A room seek or a new binding can introduce another local tail. In that
// case, use the listener's own clock and progress to establish continuity.
const uninterrupted = (previous: Identified, current: Identified) => {
  const duration =
    current.track.providerDurationMs ?? previous.track.providerDurationMs;
  const advance = current.positionMs - previous.positionMs;
  const elapsed = current.measuredAtMs - previous.measuredAtMs;
  return (
    (duration === undefined ||
      Math.max(previous.positionMs, current.positionMs) <= duration) &&
    advance >= -REPLAY_JITTER_MS &&
    advance <= elapsed + REPLAY_JITTER_MS
  );
};

const foreignIdentity = (
  frame: Frame,
  owner: Confirmed,
  sample: Identified
): Ownership => {
  const { claim, autoplay } = owner;
  if (autoplay && sample.measuredAtMs < autoplay.untilMs) {
    if (
      same(sample.track, autoplay.observed.track) &&
      (!autoplay.recheck || uninterrupted(autoplay.observed, sample))
    ) {
      return {
        kind: "owned",
        claim,
        transport: "released",
        autoplay: { ...autoplay, observed: sample },
      };
    }
    // A second selection in the tail is not the autoplay we observed.
  } else if (
    claim.item === frame.timeline.playback.currentItemId &&
    same(claim.ref, frame.timeline.binding) &&
    inTail(frame, sample.measuredAtMs)
  ) {
    if (owner.kind === "suspect") {
      // The title was already unexpected before this local end. Seeing it
      // again is confirmation, not evidence that the provider auto-advanced.
      return same(sample.track, owner.unexpected.track) &&
        (!owner.interrupted || uninterrupted(owner.unexpected, sample))
        ? { kind: "diverged" }
        : owner;
    }
    return {
      kind: "owned",
      claim,
      autoplay: {
        observed: sample,
        recheck: false,
        untilMs: Number.POSITIVE_INFINITY,
      },
      transport: "released",
    };
  }
  return owner.kind === "suspect"
    ? { kind: "diverged" }
    : {
        kind: "suspect",
        claim,
        autoplay,
        unexpected: sample,
        interrupted: false,
      };
};

const observeTransport = (owner: Ownership, sample: Observation): Ownership => {
  if (owner.kind !== "owned") {
    return owner;
  }
  // An ambiguous report cannot invent a new identity or erase the last
  // known one. It can still make a transport command unsafe.
  if (same(sample.track, owner.autoplay?.observed.track ?? null)) {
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

const request = (owner: Ownership, claim: Launch): Ownership => {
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
      return {
        ...owner,
        autoplay: {
          ...owner.autoplay,
          recheck: false,
          untilMs: claim.effectAt,
        },
      };
    }
    return { kind: "owned", claim, transport: "active" };
  }
  return { kind: "requested", claim };
};

const sameRecording = (previous: Timeline, next: Timeline) =>
  previous.playback.currentItemId === next.playback.currentItemId &&
  same(previous.binding, next.binding);

const continuous = (previous: Timeline, next: Timeline) => {
  const { playback } = next;
  return (
    playback.status !== "idle" &&
    sameRecording(previous, next) &&
    positionAt(previous.playback, playback.anchorServerTimeMs) ===
      playback.anchorPositionMs
  );
};

// Compare the two anchors at the host's effective time, not the last poll.
// A redundant revision is not a launch; a position change is a new target.
export const redirectsPlayback = (previous: Timeline, next: Timeline) =>
  previous.playback.status !== next.playback.status ||
  !continuous(previous, next);

const currentClaim = (claim: Claim, timeline: Timeline) =>
  claim.item === timeline.playback.currentItemId &&
  same(claim.ref, timeline.binding);

const carryProgress = (frame: Frame, next: Timeline): Progress => {
  const { timeline, progress } = frame;
  // An early local end survives a pause and resume at the same position.
  // A seek, even on the same recording, replaces the progress expectation.
  if (!continuous(timeline, next)) {
    return "unstarted";
  }
  if (
    progress !== "ended" &&
    timeline.playback.status !== next.playback.status
  ) {
    return "unstarted";
  }
  return progress;
};

const withinTail = (frame: Frame, next: Timeline) => {
  const { playback, binding } = next;
  const { timeline } = frame;
  return (
    playback.status !== "idle" &&
    binding !== null &&
    sameRecording(timeline, next) &&
    playback.anchorPositionMs >= binding.providerDurationMs &&
    playback.anchorPositionMs < playback.canonicalDurationMs &&
    inTail(frame, playback.anchorServerTimeMs - timeline.offsetMs)
  );
};

const carryOwner = (frame: Frame, next: Timeline): Ownership => {
  const { owner, timeline } = frame;
  if (owner.kind !== "owned" && owner.kind !== "suspect") {
    return owner;
  }
  // Moving the room clock within the same local tail does not restart
  // the listener's player or erase an observed autoplay title.
  if (continuous(timeline, next) || withinTail(frame, next)) {
    return owner;
  }
  // A discontinuous seek can create a new tail. Keep the command freeze
  // but do not assume that this tail followed the prior playback interval.
  const carried =
    owner.kind === "suspect" ? { ...owner, interrupted: true } : owner;
  if (!owner.autoplay) {
    return carried;
  }
  // The host can rewind while a poll or the clock is unavailable. Recheck
  // physical continuity until the replacement play is actually issued.
  if (sameRecording(timeline, next)) {
    return {
      ...carried,
      autoplay: { ...owner.autoplay, recheck: true },
    };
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
  if (next.binding && natural) {
    return carried;
  }
  return {
    ...carried,
    autoplay: { ...owner.autoplay, untilMs: Number.NEGATIVE_INFINITY },
  };
};

const advance = (frame: Frame, change: Change): Frame => {
  if (change.type === "play") {
    const prior = "claim" in frame.owner ? frame.owner.claim : null;
    const repeated =
      prior && same(frame.observed?.sample.track ?? null, change.ref);
    const outgoing =
      prior && frame.progress === "unstarted" && same(prior.ref, change.ref)
        ? prior
        : null;
    return {
      observed: frame.observed,
      timeline: frame.timeline,
      owner: request(frame.owner, change),
      progress: currentClaim(change, frame.timeline)
        ? {
            launch: change,
            outgoing,
            previous: repeated ? frame.observed : null,
          }
        : frame.progress,
    };
  }
  return {
    observed: frame.observed,
    timeline: change.timeline,
    owner: carryOwner(frame, change.timeline),
    progress: carryProgress(frame, change.timeline),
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
  claim: Pick<Claim, "item" | "ref">,
  positionMs: number,
  at: number,
  startupMs: number
): IdentityHistory => ({
  cursor: history.cursor,
  changes: [
    ...history.changes,
    {
      type: "play",
      ...claim,
      positionMs,
      at,
      effectAt: at + startupMs,
    },
  ],
});

const project = (observed: Observation, ms: number) =>
  observed.positionMs + (observed.isPlaying ? ms - observed.measuredAtMs : 0);

const stillPrevious = (
  { launch, outgoing, previous }: Starting,
  sample: Identified
) => {
  if (!same(sample.track, launch.ref)) {
    return false;
  }
  const { positionMs, measuredAtMs } = sample;
  const elapsed = measuredAtMs - launch.at;
  const advanceMs = positionMs - launch.positionMs;
  const outsideLaunch =
    advanceMs < -REPLAY_JITTER_MS || advanceMs > elapsed + REPLAY_JITTER_MS;
  // The earlier command could have taken effect at any time after dispatch.
  // Its reachable range can veto a physically impossible new position, never
  // confer ownership. A point estimate would miss slow provider effects.
  if (outgoing && outsideLaunch) {
    const furthest = Math.min(
      outgoing.ref.providerDurationMs,
      outgoing.positionMs + (measuredAtMs - outgoing.at)
    );
    if (
      positionMs >= outgoing.positionMs - REPLAY_JITTER_MS &&
      positionMs <= furthest + REPLAY_JITTER_MS
    ) {
      return true;
    }
  }
  if (!previous) {
    return false;
  }
  const projected = Math.min(
    launch.ref.providerDurationMs,
    project(previous.sample, measuredAtMs)
  );
  const matchesOld = Math.abs(positionMs - projected) <= REPLAY_JITTER_MS;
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
  if (matchesOld && previous.followsRoom && outsideLaunch) {
    return true;
  }
  return measuredAtMs < launch.effectAt;
};

const priorRun = (
  { progress, timeline, observed }: Frame,
  sample: Observation
) => {
  // Before launch, an outgoing end can resolve transport uncertainty. There
  // is no incoming progress to qualify it against or let it settle yet.
  if (progress === "unstarted" || !identifiable(sample)) {
    return false;
  }
  const { binding, playback, offsetMs } = timeline;
  const starting = typeof progress === "object";
  if (starting && stillPrevious(progress, sample)) {
    return true;
  }
  if (sample.phase !== "ended" || !binding || !same(sample.track, binding)) {
    return false;
  }
  const room = positionAt(playback, sample.measuredAtMs + offsetMs);
  if (starting) {
    // Until the first live match there is no position history for this run.
    // The room alone can corroborate an early end, never the outgoing player.
    return binding.providerDurationMs > room + ROOM_POSITION_TOLERANCE_MS;
  }
  // Old physical samples can distinguish replays, but cannot corroborate
  // a terminal report against a different room anchor.
  const local =
    observed?.playbackRev === playback.playbackRev &&
    same(observed.sample.track, binding)
      ? project(observed.sample, sample.measuredAtMs)
      : 0;
  const end =
    sample.positionMs > 0 ? sample.positionMs : binding.providerDurationMs;
  return end > Math.max(room, local) + ROOM_POSITION_TOLERANCE_MS;
};

const progressAfter = (
  { timeline, progress, owner }: Frame,
  sample: Observation
): Progress => {
  if (
    progress === "unstarted" ||
    !identifiable(sample) ||
    !same(sample.track, timeline.binding) ||
    beforeAnchor(timeline, sample.measuredAtMs)
  ) {
    return progress;
  }
  if (
    sample.phase === "playing" ||
    (typeof progress === "object" && sample.phase === "paused")
  ) {
    return "tracking";
  }
  if (sample.phase !== "ended") {
    return progress;
  }
  const current =
    typeof progress === "object" ||
    owner.kind === "free" ||
    (owner.kind === "owned" && currentClaim(owner.claim, timeline));
  return current ? "ended" : progress;
};

const measured = (
  { timeline, observed }: Frame,
  sample: Observation
): Measured | null => {
  if (!identifiable(sample) || sample.phase === "ended") {
    return observed;
  }
  const { playback, offsetMs, binding } = timeline;
  const expected = positionAt(playback, sample.measuredAtMs + offsetMs);
  const followsRoom =
    same(sample.track, binding) &&
    Math.abs(sample.positionMs - expected) <= ROOM_POSITION_TOLERANCE_MS;
  return { sample, followsRoom, playbackRev: playback.playbackRev };
};

export const observeIdentity = (
  history: IdentityHistory,
  fresh: readonly (Observation | null)[]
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
    if (priorRun(cursor, sample)) {
      continue;
    }
    accepted.push(sample);
    cursor = {
      observed: measured(cursor, sample),
      timeline: cursor.timeline,
      owner: identify(cursor, sample),
      progress: progressAfter(cursor, sample),
    };
  }
  return { history: { cursor, changes: changes.slice(index) }, accepted };
};
