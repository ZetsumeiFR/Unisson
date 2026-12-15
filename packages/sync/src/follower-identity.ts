import type { Observation, ProviderRef } from "./adapter";
import type { PlaybackState } from "./playback";
import { positionAt } from "./playback";
import type { Binding } from "./protocol";

interface Claim {
  readonly item: string;
  readonly ref: ProviderRef;
}

type Ownership =
  | { readonly kind: "free" }
  | { readonly kind: "requested"; readonly claim: Claim }
  | {
      readonly kind: "owned";
      readonly claim: Claim;
      readonly transport:
        | "active"
        | "paused"
        | "uncertain"
        | { readonly autoplay: ProviderRef; readonly untilMs: number };
    }
  | {
      readonly kind: "suspect";
      readonly claim: Claim;
      readonly incoming?: Claim;
    }
  | { readonly kind: "diverged" };

export interface Timeline {
  readonly binding: Binding | null;
  readonly offsetMs: number;
  readonly playback: PlaybackState;
}

interface Frame {
  readonly ended: boolean;
  readonly owner: Ownership;
  readonly timeline: Timeline;
}

type Change =
  | { readonly at: number; readonly type: "room"; readonly timeline: Timeline }
  | {
      readonly at: number;
      readonly type: "play";
      readonly claim: Claim;
      readonly effectAt: number;
    };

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

export const inTail = ({ timeline, ended }: Frame, ms: number) => {
  const { playback, binding, offsetMs } = timeline;
  if (playback.status === "idle" || !binding || beforeAnchor(timeline, ms)) {
    return false;
  }
  const position = positionAt(playback, ms + offsetMs);
  return (
    position < playback.canonicalDurationMs &&
    (ended || position >= binding.providerDurationMs)
  );
};

const continuedAutoplay = ({ owner }: Frame, sample: Identified) =>
  owner.kind === "owned" &&
  typeof owner.transport === "object" &&
  sample.measuredAtMs < owner.transport.untilMs &&
  same(sample.track, owner.transport.autoplay);

const identify = (frame: Frame, sample: Observation): Ownership => {
  const { owner, timeline } = frame;
  if (owner.kind === "free" || owner.kind === "diverged") {
    return owner;
  }
  const { claim } = owner;
  if (!identifiable(sample)) {
    // An ambiguous foreign title vetoes a stop but neither confirms nor
    // cancels a suspected manual switch.
    if (owner.kind === "owned" && !same(sample.track, claim.ref)) {
      return { kind: "owned", claim, transport: "uncertain" };
    }
    return owner;
  }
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
  // A deferred handoff may see the same autoplay again after the boundary.
  // Another identity is not covered by that observation.
  if (continuedAutoplay(frame, sample)) {
    return owner;
  }
  if (
    claim.item === timeline.playback.currentItemId &&
    same(claim.ref, timeline.binding) &&
    inTail(frame, sample.measuredAtMs)
  ) {
    const autoplay = {
      autoplay: sample.track,
      untilMs: Number.POSITIVE_INFINITY,
    };
    return owner.kind === "suspect" ? owner : { ...owner, transport: autoplay };
  }
  return owner.kind === "suspect"
    ? { kind: "diverged" }
    : { kind: "suspect", claim };
};

const request = (
  owner: Ownership,
  { claim, effectAt }: Extract<Change, { type: "play" }>
): Ownership => {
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
    if (typeof owner.transport === "object") {
      return { ...owner, transport: { ...owner.transport, untilMs: effectAt } };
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
  if (owner.kind !== "owned" || typeof owner.transport !== "object") {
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
    transport: { ...owner.transport, untilMs: Number.NEGATIVE_INFINITY },
  };
};

const advance = (frame: Frame, change: Change): Frame => {
  if (change.type === "play") {
    return {
      timeline: frame.timeline,
      owner: request(frame.owner, change),
      ended: false,
    };
  }
  // An early local end survives a pause/resume, but not a seek or a new item.
  return {
    timeline: change.timeline,
    owner: carryOwner(frame, change.timeline),
    ended: frame.ended && continuous(frame.timeline, change.timeline),
  };
};

export const present = ({ cursor, changes }: IdentityHistory) =>
  changes.reduce(advance, cursor);

export const begin = (timeline: Timeline): IdentityHistory => ({
  cursor: { timeline, owner: { kind: "free" }, ended: false },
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
  at: number,
  latency: number
): IdentityHistory => ({
  cursor: history.cursor,
  changes: [
    ...history.changes,
    { type: "play", claim, at, effectAt: at + latency },
  ],
});

export const observeIdentity = (
  history: IdentityHistory,
  fresh: readonly (Observation | null)[]
): IdentityHistory => {
  let { cursor } = history;
  const { changes } = history;
  let index = 0;
  for (const sample of fresh) {
    if (!sample) {
      continue;
    }
    const ms = sample.measuredAtMs;
    let change = changes[index];
    while (change && change.at <= ms) {
      cursor = advance(cursor, change);
      index += 1;
      change = changes[index];
    }
    const { timeline } = cursor;
    const ended =
      cursor.ended ||
      (sample.phase === "ended" &&
        same(sample.track, timeline.binding) &&
        !beforeAnchor(timeline, ms));
    cursor = { timeline, owner: identify(cursor, sample), ended };
  }
  return { cursor, changes: changes.slice(index) };
};
