import type {
  Capabilities,
  Observation,
  ProviderCommand,
  ProviderRef,
} from "./adapter";
import { snapPosition } from "./adapter";
import type { ClockEstimate } from "./clock";
import type { PlaybackState } from "./playback";
import { positionAt } from "./playback";
import type { Binding, Member } from "./protocol";

export interface FollowerTarget {
  /** Process a transport revision without racing an outstanding player read. */
  readonly awaitingObservation?: boolean;
  readonly binding: Binding | null;
  readonly clock: ClockEstimate;
  readonly playback: PlaybackState;
  /** One-shot explicit user consent to take over playback again. */
  readonly rejoin?: boolean;
}

type Sync = Member["sync"];
type Command = ProviderCommand["type"];
const NEVER = Number.POSITIVE_INFINITY;
const MAX_DRIFT_MS = 1500;
const JITTER_MS = 250;
const QUIET_MS = 5000;
const RECHECK_MS = 10_000;
const WINDOW_MS = 30_000;
const BUDGET = 2;
const bounded = (ms: number) => Math.max(0, Math.min(2000, ms));
const key = (track: ProviderRef) =>
  `${track.provider}:${track.providerTrackId}`;

// Only the room determines the target. Revisions and estimated clock offsets
// do not identify a new play: its epoch identifies the moving position.
interface Want {
  epoch?: number;
  item: string | null;
  kind: "idle" | "unavailable" | "over" | "hold" | "play";
  rate?: number;
  track?: string;
}

const same = (a: Want, b: Want | null) =>
  b !== null &&
  a.kind === b.kind &&
  a.item === b.item &&
  a.track === b.track &&
  a.epoch === b.epoch &&
  a.rate === b.rate;

const activeWant = (
  playback: Exclude<PlaybackState, { status: "idle" }>,
  binding: Binding
): Want => {
  const {
    currentItemId: item,
    rate,
    anchorPositionMs,
    anchorServerTimeMs,
  } = playback;
  const track = key(binding);
  const epoch = anchorServerTimeMs - anchorPositionMs / rate;
  return playback.status === "playing"
    ? { kind: "play", item, track, epoch, rate }
    : { kind: "hold", item, track };
};

const targetOf = (
  { playback, binding, clock }: FollowerTarget,
  now: number,
  slack: number
) => {
  const item = playback.currentItemId;
  const silent = (kind: "idle" | "unavailable" | "over") => ({
    want: { kind, item, track: undefined },
    binding: null,
    next: NEVER,
    tail: false,
    near: false,
    label:
      kind === "unavailable" ? ("unavailable" as const) : ("inactive" as const),
  });
  if (playback.status === "idle") {
    return silent("idle");
  }
  if (!binding) {
    return silent("unavailable");
  }
  if (clock.status !== "ready" || clock.uncertaintyMs > 250) {
    return null;
  }
  const position = positionAt(playback, now + clock.offsetMs);
  if (position >= playback.canonicalDurationMs) {
    return silent("over");
  }
  const { rate, anchorPositionMs, anchorServerTimeMs } = playback;
  const want = activeWant(playback, binding);
  const tail = position >= binding.providerDurationMs;
  const end = tail
    ? playback.canonicalDurationMs
    : Math.min(playback.canonicalDurationMs, binding.providerDurationMs);
  return {
    want,
    binding,
    tail,
    near: position >= binding.providerDurationMs - slack,
    next:
      playback.status === "playing"
        ? anchorServerTimeMs + (end - anchorPositionMs) / rate - clock.offsetMs
        : NEVER,
    label: tail ? ("waitingTail" as const) : undefined,
  };
};
type Target = NonNullable<ReturnType<typeof targetOf>>;

interface Launch {
  readonly at: number;
  readonly duration: number;
  readonly position: number;
  readonly track: string;
  readonly type: "play" | "seek";
  readonly wasRunning: boolean;
}
interface Run {
  readonly duration: number;
  readonly end: number;
  readonly since: number;
  readonly track: string;
}
interface ListenerSide {
  diverged: boolean;
  issued: readonly Launch[];
  ownAt: number;
  pausedAt: number;
  recheck: Pick<Run, "duration" | "track"> | null;
  released: boolean;
  run: Run | null;
  strike: number | null;
}
const listener = (previous?: Readonly<ListenerSide>): ListenerSide => ({
  issued: [],
  run: null,
  // Rejoin clears control, not the physical audio. Only fresh confirmation
  // can reclaim an already running title if the queue ends during rejoin.
  recheck:
    previous &&
    !previous.diverged &&
    !previous.released &&
    previous.strike === null &&
    previous.run &&
    Number.isFinite(previous.run.end)
      ? { track: previous.run.track, duration: previous.run.duration }
      : null,
  ownAt: -NEVER,
  strike: null,
  diverged: false,
  released: false,
  pausedAt: -NEVER,
});
const earliest = (launch: Launch) =>
  launch.at + launch.duration - launch.position;
const endFloor = (side: ListenerSide, at: number, staleness: number) => {
  let end = side.run?.end ?? NEVER;
  for (const launch of side.issued) {
    if (launch.at <= at) {
      // If the effect predates the last own reading, its remaining time
      // is already represented by run.end. Otherwise it can start no
      // earlier than the capture of that reading.
      const start = Math.max(launch.at, side.ownAt - staleness);
      end = Math.min(end, start + launch.duration - launch.position);
    }
  }
  return end;
};

interface Seen {
  confirmed?: Launch;
  delay?: number;
  kind: "own" | "explained" | "strike" | "none";
  run?: Run;
}
const valid = (o: Observation) =>
  o.phase !== "unknown" &&
  o.phase !== "buffering" &&
  (o.track !== null || o.phase === "paused" || o.phase === "ended");
const predictedEnd = (o: Observation, duration: number) =>
  o.isPlaying ? o.measuredAtMs + duration - o.positionMs : NEVER;

const matches = (launch: Launch, o: Observation, slack: number) => {
  if (o.phase === "ended") {
    return earliest(launch) <= o.measuredAtMs + slack;
  }
  const advance = o.positionMs - launch.position;
  if (advance < -JITTER_MS) {
    return false;
  }
  return o.isPlaying
    ? advance <= o.measuredAtMs - launch.at + JITTER_MS
    : launch.type === "seek" && advance <= JITTER_MS;
};

const foreign = (
  side: ListenerSide,
  o: Observation,
  slack: number,
  staleness: number
): Seen => {
  const at = o.measuredAtMs;
  if (!side.run) {
    return { kind: "none" };
  }
  if (side.strike !== null) {
    side.diverged ||= at > side.strike;
    return { kind: "strike" };
  }
  // A provider can free-run through any number of titles after ours ends.
  if (
    Math.max(at - o.positionMs, side.ownAt) >=
    endFloor(side, at, staleness) - slack
  ) {
    side.released = true;
    return { kind: "explained" };
  }
  side.strike = at;
  return { kind: "strike" };
};

const recordRun = (
  side: ListenerSide,
  o: Observation,
  track: string,
  slack: number,
  confirmed?: Launch
) => {
  const { run } = side;
  const at = o.measuredAtMs;
  if (confirmed) {
    const { duration } = confirmed;
    const end =
      o.phase === "ended"
        ? Math.min(at, earliest(confirmed))
        : predictedEnd(o, duration);
    side.run = { track, duration, end, since: confirmed.at };
  } else if (run?.track === track) {
    if (o.phase !== "ended") {
      side.run = { ...run, end: predictedEnd(o, run.duration) };
    } else if (at >= run.end - slack) {
      side.run = { ...run, end: Math.min(at, run.end) };
    }
  }
};

// Only commands and provider measurements change control. A position match
// can estimate latency, but cannot rule out a previous run at that position.
const observe = (
  side: ListenerSide,
  o: Observation,
  slack: number,
  horizon: number,
  staleness: number
): Seen => {
  if (!(o.track && valid(o))) {
    return { kind: "none" };
  }
  const track = key(o.track);
  const at = o.measuredAtMs;
  const { run: prior, released } = side;
  const eligible = (l: Launch) => l.track === track && l.at <= at;
  const reach = (l: Launch) => eligible(l) && matches(l, o, slack);
  const exact = side.issued.findLast(reach);
  const loaded = side.issued.find((l) => eligible(l) && l.type === "play");
  const known = prior !== null && prior.track === track;
  if (!(exact || loaded || known)) {
    return foreign(side, o, slack, staleness);
  }
  // Repeat is also free-running playback. A new run starting after the
  // predicted end is not a drift of almost an entire track.
  if (
    known &&
    !exact &&
    !loaded &&
    o.isPlaying &&
    prior.duration > slack &&
    at - o.positionMs >= prior.end - slack &&
    side.strike === null
  ) {
    side.released = true;
    return { kind: "explained" };
  }
  const confirmed =
    exact ?? (!known && o.phase !== "ended" ? loaded : undefined);
  recordRun(side, o, track, slack, confirmed);
  side.strike = null;
  side.ownAt = at;
  side.released = o.phase === "ended";
  // With two unverified plays of the same recording, the first report may
  // reflect the earlier play. Do not learn an artificially short latency.
  const sample = prior === null ? side.issued.find(reach) : exact;
  const delay =
    sample && o.isPlaying
      ? at - sample.at - (o.positionMs - sample.position)
      : undefined;
  // Effects are ordered. Retire only the prefix preceding the first command
  // that could explain a changed recording or a break in its progression.
  // A mere position match on an uninterrupted recording proves neither.
  let replacedBefore = -NEVER;
  if (!known && confirmed && loaded) {
    replacedBefore = loaded.at;
  } else if (
    known &&
    exact &&
    o.isPlaying &&
    Math.abs(predictedEnd(o, prior.duration) - prior.end) > staleness
  ) {
    replacedBefore = side.issued.find(reach)?.at ?? -NEVER;
  }
  side.issued = side.issued.filter((l) => {
    if (l.at < replacedBefore) {
      return false;
    }
    // On a replay, a previously observed launch can be superseded, but
    // one that has never been seen could still land after this report.
    const observed = l.at === prior?.since;
    if (observed && confirmed && l.at < confirmed.at) {
      return false;
    }
    // A paused outgoing position cannot cancel a later, still loading
    // command whose starting position the player has not even reached.
    const reached =
      l.position <= o.positionMs && o.positionMs <= l.position + at - l.at;
    const pausedAfter = l.at <= side.pausedAt && side.pausedAt <= at;
    // A verified playing-to-paused transition also orders the commands
    // when the provider clamped the launch below its catalogue duration.
    const stopped =
      observed ||
      (released && l === loaded && reached) ||
      (pausedAfter &&
        (l.wasRunning || reached || at >= side.pausedAt + horizon));
    if (l.track === track && o.phase === "paused" && stopped) {
      return false;
    }
    // A late effect is not a listener switch simply because it missed H.
    const late = l.at > (confirmed?.at ?? -NEVER);
    return l.at + horizon > at || (late && l.at + 2 * horizon > at);
  });
  return { kind: "own", run: side.run ?? undefined, confirmed, delay };
};

interface State {
  accurate: boolean;
  applied: Want | null;
  appliedAt: number;
  corrections: readonly number[];
  item: string | null;
  lastCommand: number;
  latency: number;
  measured: number;
  missingReport: boolean;
  pending: Command | null;
  pendingLaunch?: Launch;
  quietUntil: number;
  sampleN: number;
  side: ListenerSide;
  sync: Sync;
  violation: { readonly sign: number; readonly since: number } | null;
}
/** Opaque carry-forward value for one follower. */
export type FollowerMemory = Readonly<
  Omit<State, "side"> & { side: Readonly<ListenerSide> }
>;

/** Evidence for a local stop on disposal. A binding is not a claim: only
 * the adopted/confirmed run or a newer outstanding play can own the audio. */
export const ownsPlayback = (
  memory: FollowerMemory | undefined,
  track: ProviderRef
): boolean => {
  if (!memory || memory.side.diverged) {
    return false;
  }
  const { run, issued, released, strike } = memory.side;
  const id = key(track);
  if (run?.track === id && !released && strike === null) {
    return true;
  }
  return issued.some(
    (launch) =>
      launch.type === "play" &&
      launch.track === id &&
      launch.at > (run?.since ?? -NEVER)
  );
};

interface Decision {
  readonly actions: readonly ProviderCommand[];
  /** Accepted evidence without the proposed command, for a rejected dispatch. */
  readonly beforeCommand?: FollowerMemory;
  readonly memory: FollowerMemory;
  readonly sync: Sync;
  /** Local monotonic deadline. Re-evaluate deferred transport with []; if
   * evidence is outstanding, verify even when regular polling has stopped. */
  readonly wakeAtMs: number | null;
}

// Project a follower decision to the durable member state. Like prepare(),
// only explicit rejoin resets a diverged listener, never a later observation.
export const projectFollow = (
  follow: Member["follow"],
  input: Pick<Decision, "sync"> | { readonly rejoin: true }
): Pick<Member, "follow" | "sync"> | null => {
  if ("rejoin" in input) {
    return follow === "diverged" ? { follow: "on", sync: "syncing" } : null;
  }
  if (follow !== "on") {
    return null;
  }
  return {
    follow: input.sync === "diverged" ? "diverged" : "on",
    sync: input.sync,
  };
};

const prepare = (
  memory: FollowerMemory | undefined,
  target: FollowerTarget,
  caps: Capabilities,
  now: number
): State => {
  const item = target.playback.currentItemId;
  const corrections =
    memory?.item === item
      ? memory.corrections.filter((t) => now - t < WINDOW_MS)
      : [];
  if (memory && !target.rejoin) {
    return { ...memory, side: { ...memory.side }, item, corrections };
  }
  return {
    applied: null,
    appliedAt: -NEVER,
    item,
    side: listener(memory?.side),
    latency: memory?.latency ?? bounded(caps.initialLatencyMs),
    lastCommand: memory?.lastCommand ?? -NEVER,
    pending: null,
    quietUntil: -NEVER,
    corrections,
    violation: null,
    accurate: false,
    measured: memory?.measured ?? -NEVER,
    missingReport: target.rejoin === true,
    sampleN: memory?.sampleN ?? -1,
    sync: "syncing",
  };
};

const settle = (s: State, o: Observation, seen: Seen, horizon: number) => {
  if (!s.pending) {
    return true;
  }
  // The player can confirm a command during clock resync. Estimate only
  // from a conclusive report with a physically attainable effect delay.
  const launch = s.pendingLaunch;
  const delay = launch
    ? o.measuredAtMs - launch.at - (o.positionMs - launch.position)
    : NEVER;
  const resumed =
    o.isPlaying &&
    launch &&
    seen.run?.track === launch.track &&
    matches(launch, o, 0) &&
    delay <= horizon;
  const landed =
    s.pending === "pause"
      ? seen.kind === "own" && !o.isPlaying
      : resumed || (!o.isPlaying && seen.confirmed?.at === s.lastCommand);
  if (landed) {
    s.quietUntil = o.measuredAtMs + QUIET_MS;
    if (resumed) {
      s.latency = bounded(
        0.75 * s.latency + 0.25 * bounded(seen.delay ?? delay)
      );
    }
  } else if (o.measuredAtMs < s.lastCommand + horizon) {
    return false;
  }
  s.pending = null;
  s.pendingLaunch = undefined;
  s.sync = "syncing";
  return true;
};

const accuracy = (s: State, error: number, uncertainty: number) => {
  const accurate = Math.abs(error) + uncertainty <= 1000;
  s.sync = accurate && s.accurate ? "synced" : "syncing";
  s.accurate = accurate;
};

const drift = (
  s: State,
  at: number,
  error: number,
  uncertainty: number
): Command | undefined => {
  accuracy(s, error, uncertainty);
  if (Math.abs(error) <= MAX_DRIFT_MS || at < s.quietUntil) {
    s.violation = null;
    return;
  }
  const sign = Math.sign(error);
  if (s.violation?.sign !== sign) {
    s.violation = { sign, since: at };
  } else if (at - s.violation.since >= 750) {
    return "seek";
  }
};

const correction = (
  s: State,
  target: Target,
  o: Observation,
  seen: Seen,
  error: number,
  uncertainty: number
): Command | undefined => {
  const own = seen.kind === "own";
  const wanted = own && o.track && key(o.track) === target.want.track;
  if (target.want.kind !== "play" || target.tail) {
    if (target.want.kind === "hold" && wanted && !o.isPlaying) {
      accuracy(s, error, uncertainty);
    } else {
      s.sync = "syncing";
      s.accurate = false;
    }
    if (
      own &&
      o.isPlaying &&
      (!target.tail || (seen.run?.duration ?? 0) - o.positionMs > MAX_DRIFT_MS)
    ) {
      return "pause";
    }
    return;
  }
  if (wanted && o.isPlaying) {
    return drift(s, o.measuredAtMs, error, uncertainty);
  }
  s.accurate = false;
  s.violation = null;
  const exhausted =
    wanted &&
    o.phase === "ended" &&
    seen.run &&
    seen.run.end <= o.measuredAtMs &&
    seen.run.since >= s.appliedAt;
  if (target.near || exhausted) {
    s.sync = "waitingTail";
    return;
  }
  s.sync = "syncing";
  return "play";
};

const targetCommand = (
  s: State,
  target: Target,
  now: number,
  horizon: number
): Command | undefined => {
  const { want, tail } = target;
  if (want.kind === "play" && !tail) {
    return "play";
  }
  const { run, issued, released } = s.side;
  if (!run || s.pending === "pause") {
    return;
  }
  const live = !released && Number.isFinite(run.end);
  const margin = tail || want.kind === "over" ? MAX_DRIFT_MS : 0;
  // Idle and unavailable are not polled. Stop the last known running
  // title there even when a predicted end has elapsed.
  const cutoff =
    target.label === "unavailable" || want.kind === "idle"
      ? -NEVER
      : now + margin;
  const inFlight = issued.some(
    (l) =>
      (!released || l === s.pendingLaunch) &&
      (l.type === "play" || live) &&
      earliest(l) + horizon > now + margin
  );
  if (inFlight || (live && run.end > cutoff)) {
    return "pause";
  }
};

const issue = (ctx: Context, type: Command): ProviderCommand => {
  const { state: s, input, now, caps, horizon } = ctx;
  s.pending = type;
  s.side.recheck = null;
  s.lastCommand = now;
  s.accurate = false;
  s.violation = null;
  if (type === "pause") {
    s.pendingLaunch = undefined;
    s.side.pausedAt = now;
    return { type };
  }
  const { binding, playback, clock } = input;
  if (!binding || playback.status !== "playing" || clock.offsetMs === null) {
    throw new Error("Missing playback target");
  }
  const duration = binding.providerDurationMs;
  const positionMs = snapPosition(
    positionAt(playback, now + clock.offsetMs + s.latency),
    caps.seekGranularityMs,
    Math.min(duration, playback.canonicalDurationMs)
  );
  s.pendingLaunch = {
    type,
    at: now,
    track: key(binding),
    duration,
    position: positionMs,
    wasRunning:
      !s.side.released &&
      Number.isFinite(s.side.run?.end) &&
      s.side.ownAt >= s.side.pausedAt + horizon,
  };
  s.side.issued = [...s.side.issued, s.pendingLaunch];
  return type === "play"
    ? { type, ref: binding, positionMs }
    : { type, positionMs };
};

interface Context {
  caps: Capabilities;
  goal: Target | null;
  horizon: number;
  input: FollowerTarget;
  now: number;
  slack: number;
  state: State;
}

const evaluate = (
  ctx: Context,
  o: Observation,
  seen: Seen
): Command | undefined => {
  const { caps, goal, horizon, input, slack, state: s } = ctx;
  if (!goal || o.measuredAtMs < s.lastCommand || seen.kind === "strike") {
    return;
  }
  const { clock, playback } = input;
  const uncertainty =
    (clock.uncertaintyMs ?? NEVER) +
    (o.uncertaintyMs ?? NEVER) +
    caps.observationStalenessMs;
  if (
    !(
      caps.reportsState &&
      uncertainty <= 500 &&
      (o.uncertaintyMs ?? -1) >= 0 &&
      Number.isFinite(o.positionMs)
    )
  ) {
    s.missingReport = true;
    s.sync = "syncing";
    return;
  }
  s.missingReport = false;
  // A tail or pause can pass directly to idle/unavailable without another
  // poll. Keep the chance to verify and stop a late launch through that gap.
  let wait = horizon;
  if (goal.want.kind !== "play" || goal.tail) {
    wait = Math.max(
      s.side.run ? horizon : 2 * horizon,
      s.quietUntil - s.lastCommand
    );
  }
  if (!settle(s, o, seen, wait)) {
    s.sync = "settling";
    return;
  }
  if (!same(goal.want, s.applied)) {
    return;
  }
  // An impossible end inside the quiet window cannot undo verified progress.
  if (
    o.phase === "ended" &&
    seen.run &&
    seen.run.since >= s.appliedAt &&
    o.measuredAtMs < seen.run.end - slack &&
    o.measuredAtMs < s.quietUntil
  ) {
    return;
  }
  const error =
    o.positionMs - positionAt(playback, o.measuredAtMs + (clock.offsetMs ?? 0));
  return correction(s, goal, o, seen, error, uncertainty);
};

const adopt = (
  { state: s, goal, input }: Context,
  o: Observation,
  arrival: boolean
) => {
  const { binding, playback } = input;
  const { recheck } = s.side;
  s.side.recheck = null;
  if (recheck && o.track && key(o.track) === recheck.track && o.isPlaying) {
    s.side.run = {
      ...recheck,
      end: predictedEnd(o, recheck.duration),
      since: -NEVER,
    };
    return;
  }
  if (
    !binding ||
    playback.status === "idle" ||
    goal?.want.kind === "over" ||
    s.side.run ||
    !o.track ||
    key(o.track) !== key(binding) ||
    o.phase === "paused"
  ) {
    return;
  }
  const duration = binding.providerDurationMs;
  s.side.run = {
    track: key(o.track),
    duration,
    end: o.phase === "ended" ? o.measuredAtMs : predictedEnd(o, duration),
    since: -NEVER,
  };
  // On rejoin a matching report restores control even before clock recovery,
  // but cannot discharge the explicit request to implement the new target.
  if (arrival) {
    s.applied = goal?.want ?? activeWant(playback, binding);
  }
};

const missing = (s: State, report: Observation | null) => {
  s.missingReport = true;
  s.sync = report?.phase === "buffering" ? "buffering" : "syncing";
  if (report?.track && s.side.run && key(report.track) !== s.side.run.track) {
    s.side.released = true;
  }
};

const accept = (
  ctx: Context,
  observations: readonly (Observation | null)[],
  arrival: boolean
) => {
  const { horizon, now, slack, state: s } = ctx;
  let blind = false;
  let intent: Command | undefined;
  for (const o of observations) {
    if (o) {
      if (
        o.sampleN <= s.sampleN ||
        o.measuredAtMs < s.measured ||
        o.measuredAtMs > now
      ) {
        continue;
      }
      s.sampleN = o.sampleN;
      s.measured = o.measuredAtMs;
    }
    intent = undefined;
    if (!(o && valid(o))) {
      blind = true;
      missing(s, o);
      continue;
    }
    blind = false;
    if (!s.applied) {
      adopt(ctx, o, arrival);
    }
    intent = evaluate(
      ctx,
      o,
      observe(s.side, o, slack, horizon, ctx.caps.observationStalenessMs)
    );
  }
  return { blind, intent };
};

const verification = ({ state, now, horizon, goal }: Context) => {
  // An old title at the horizon can expire a retry without proving that
  // the newer play never landed. Verify it once more on a silent target.
  const launch = state.side.issued.at(-1);
  const unverified =
    launch?.type === "play" &&
    launch.at > (state.side.run?.since ?? -NEVER) &&
    state.measured < launch.at + 2 * horizon;
  const at = state.lastCommand + horizon;
  // Rejoin releases control history but cannot cancel a physical effect
  // already on its way. A pre-effect report is not a terminal result.
  const afterReset = !state.side.run && state.measured < at;
  if (!(state.pending || unverified || afterReset)) {
    return NEVER;
  }
  if (at > now) {
    return at;
  }
  if (goal?.want.kind === "play") {
    return NEVER;
  }
  // A failed command verification is not a successful silent stop. Retry
  // only this outstanding check at the normal polling interval.
  return at + (1 + Math.floor((now - at) / RECHECK_MS)) * RECHECK_MS;
};

const recheck = ({ state, goal, now }: Context) => {
  const { side } = state;
  const running = !side.released && Number.isFinite(side.run?.end);
  // A tick can retry a vetoed target, but cannot supply missing evidence.
  // Only a confirmed stop or release can quiesce a silent target.
  if (
    !goal ||
    goal.want.kind === "play" ||
    running ||
    state.missingReport ||
    state.pending ||
    side.strike !== null
  ) {
    return now + RECHECK_MS;
  }
  return NEVER;
};

const result = (
  ctx: Context,
  sync: Sync,
  actions: ProviderCommand[] = [],
  deferred = NEVER
): Decision => {
  const { state: s, now, goal } = ctx;
  s.sync = sync;
  const next = Math.min(
    deferred,
    verification(ctx),
    recheck(ctx),
    s.quietUntil > now ? s.quietUntil : NEVER,
    goal?.next ?? NEVER
  );
  const wakeAtMs =
    sync !== "diverged" && next > now && next < NEVER ? next : null;
  return { actions, memory: s, sync, wakeAtMs };
};

const dispatch = (
  ctx: Context,
  goal: Target,
  intent: Command,
  changed: boolean
) => {
  const { state: s, now } = ctx;
  const { label, want } = goal;
  const beforeCommand = { ...s, side: { ...s.side } };
  if (changed) {
    s.applied = want;
    if (intent === "play") {
      s.appliedAt = now;
    }
  } else {
    if (s.pending || s.measured < s.quietUntil) {
      return result(ctx, label ?? s.sync);
    }
    if (s.corrections.length >= BUDGET) {
      return result(ctx, "blocked");
    }
    s.corrections = [...s.corrections, now];
  }
  const command = issue(ctx, intent);
  return { ...result(ctx, label ?? "settling", [command]), beforeCommand };
};

const apply = (
  ctx: Context,
  goal: Target,
  batch: ReturnType<typeof accept>
) => {
  const { state: s, now, horizon, caps } = ctx;
  const { label, want } = goal;
  const changed = !same(want, s.applied);
  const intent = changed ? targetCommand(s, goal, now, horizon) : batch.intent;
  if (!intent) {
    // A pending first launch might still prove ownership. Keep a required
    // stop armed until its verification, even if the room stopped polling.
    if (changed && (s.side.run || !(s.pending === "play" || s.missingReport))) {
      s.applied = want;
    }
    return result(ctx, label ?? s.sync);
  }
  const available = s.lastCommand + caps.minCommandIntervalMs;
  if (batch.blind || ctx.input.awaitingObservation || now < available) {
    const retry =
      available > now
        ? available
        : now + Math.max(1, caps.minCommandIntervalMs);
    const deferred = changed ? retry : NEVER;
    const waiting = goal.near && s.side.released && want.kind === "play";
    return result(
      ctx,
      label ?? (waiting ? "waitingTail" : s.sync),
      [],
      deferred
    );
  }
  return dispatch(ctx, goal, intent, changed);
};

/** Pass reports in delivery order. [] is a timer/transport event, not a null report. */
export const decide = (
  target: FollowerTarget,
  observations: readonly (Observation | null)[],
  capabilities: Capabilities,
  memory: FollowerMemory | undefined,
  nowMs: number
): Decision => {
  const slack = capabilities.endSlackMs ?? 2000;
  const horizon =
    (capabilities.maxEffectMs ?? 2000) + capabilities.observationStalenessMs;
  const goal = targetOf(target, nowMs, slack);
  const state = prepare(memory, target, capabilities, nowMs);
  const ctx = {
    goal,
    state,
    input: target,
    now: nowMs,
    caps: capabilities,
    slack,
    horizon,
  };
  if (goal !== null && !same(goal.want, state.applied)) {
    state.violation = null;
    state.accurate = false;
    state.sync = "syncing";
  }
  const batch = accept(ctx, observations, !(memory || target.rejoin));
  if (state.side.diverged) {
    return result(ctx, "diverged");
  }
  if (!goal) {
    return result(
      ctx,
      memory?.sync === "waitingTail" ? "waitingTail" : "syncing"
    );
  }
  if (state.side.strike !== null) {
    return result(ctx, goal.label ?? "syncing");
  }
  return apply(ctx, goal, batch);
};
