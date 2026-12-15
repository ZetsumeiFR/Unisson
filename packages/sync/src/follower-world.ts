import type { Capabilities, Observation, ProviderCommand } from "./adapter";
import type { FollowerMemory, FollowerTarget } from "./follower";
import { decide } from "./follower";
import {
  authorityTimeline,
  first,
  recording,
  spotify,
} from "./follower-fixture";
import { positionAt } from "./playback";
import type { Binding } from "./protocol";
import { FakeClock, FakeProvider } from "./testing";

type Mode = "quiet" | "loss" | "listener";
type Sample = Observation | null;
type Engine = typeof decide;
const profiles = [
  { provider: "spotify", caps: spotify, interval: 10_000, halfRtt: 100 },
  {
    provider: "youtube_music",
    caps: {
      ...spotify,
      initialLatencyMs: 300,
      minCommandIntervalMs: 500,
      seekGranularityMs: 1000,
    },
    interval: 1000,
    halfRtt: 5,
  },
  {
    provider: "apple_music",
    caps: { ...spotify, initialLatencyMs: 100, observationStalenessMs: 0 },
    interval: 250,
    halfRtt: 5,
  },
] as const;

const random = (seed: number) => {
  let state = seed;
  const draw = () => {
    state = (state * 1_664_525 + 1_013_904_223) % 2 ** 32;
    return state / 2 ** 32;
  };
  const pick = <T>(values: readonly T[]): T => {
    const value = values[Math.floor(draw() * values.length)];
    if (value === undefined) {
      throw new Error("Cannot draw from an empty set");
    }
    return value;
  };
  return { draw, pick };
};

const configuration = (seed: number, mode: Mode) => {
  const { draw, pick } = random(seed);
  const { provider, caps, interval, halfRtt } = pick(profiles);
  const effectMs = pick([50, 300, 500, 900, 1800]);
  const auto = pick(["stop", "repeat", "long", "short"]);
  const crossfadeMs =
    provider === "spotify" && auto !== "stop" ? pick([0, 0, 4000, 12_000]) : 0;
  const local = pick([40_000, 90_000]);
  const track = (id: string, duration = local): Binding => ({
    ...recording(id, duration),
    provider,
  });
  const real = new Map<Binding, number>();
  let previous: Binding | null = null;
  const queue = ["a", "b", "c", "d"].map((id, i) => {
    let binding: Binding | null = track(id);
    if (i && draw() < 0.1) {
      binding = null;
    } else if (previous && draw() < 0.15) {
      binding = previous;
    }
    if (binding) {
      real.set(binding, local + pick([0, 0, -1000, -400, 400, 1000]));
    }
    previous = binding;
    return {
      id,
      binding,
      canonicalDurationMs: local + pick([3000, 3000, 0, -3000, 800, 60_000]),
    };
  });
  let autoCount = 0;
  const next = (current: Binding) => {
    autoCount += 1;
    return auto === "repeat"
      ? current
      : track(`auto${autoCount}`, auto === "short" ? 20_000 : 200_000);
  };
  const capabilities: Capabilities = {
    ...caps,
    endSlackMs: 2000 + crossfadeMs,
  };
  const clock = FakeClock();
  const sim = new FakeProvider(clock, capabilities, {
    effectMs,
    crossfadeMs,
    next: auto === "stop" ? undefined : next,
    durationMs: (ref) => real.get(ref) ?? ref.providerDurationMs,
  });
  return {
    seed,
    mode,
    draw,
    pick,
    track,
    local,
    provider,
    interval,
    halfRtt,
    effectMs,
    auto,
    crossfadeMs,
    caps: capabilities,
    clock,
    sim,
    room: authorityTimeline(queue),
    commitDelay: pick([0, 120]),
    lost: mode === "loss" ? pick([0, 1, 2, 3, 4, 5]) : -1,
    // One command fault per world: a drop or a transient overrun, not both.
    slow: mode !== "loss" && draw() < 0.2 ? pick([0, 1, 2, 3]) : -1,
  };
};
type World = ReturnType<typeof configuration>;

const counters = () => ({
  decisions: 0,
  commands: 0,
  live: 0,
  protected: 0,
  confirmed: 0,
  loss: 0,
  resync: 0,
  rejoin: 0,
  batched: 0,
  reordered: 0,
  slow: 0,
  crossfade: 0,
  wakes: 0,
});
type Counts = ReturnType<typeof counters>;

interface Manual {
  confirmed?: boolean;
  end: number;
  first?: number;
  track: Binding;
}

// The oracle sees the physical player and public reports/commands, never memory.
class Oracle {
  readonly world: World;
  readonly counts: Counts;
  readonly trace: string[] = [];
  readonly changes: number[] = [0];
  readonly times: number[] = [];
  disturbed = 0;
  listenerActions = 0;
  lastPosition = Number.NEGATIVE_INFINITY;
  end: number | null = null;
  manual?: Manual;
  watermark = 0;
  measured = -1;
  firstProgress = Number.POSITIVE_INFINITY;
  secondProgress = Number.POSITIVE_INFINITY;
  settled = Number.POSITIVE_INFINITY;
  quietUntil = 0;
  lostAt = Number.NEGATIVE_INFINITY;
  recovery = 0;

  constructor(world: World, counts: Counts) {
    this.world = world;
    this.counts = counts;
  }

  listenerAction() {
    this.listenerActions += 1;
    this.end = null;
  }

  fail(rule: string): never {
    const {
      seed,
      mode,
      provider,
      effectMs,
      auto,
      crossfadeMs,
      clock,
      lost,
      slow,
    } = this.world;
    throw new Error(
      `${rule} at ${clock.now()} ${JSON.stringify({ seed, mode, provider, effectMs, auto, crossfadeMs, lost, slow })}\n${this.trace.join("\n")}`
    );
  }

  progress(o: Observation, target: FollowerTarget) {
    const { caps, effectMs, clock } = this.world;
    const at = o.measuredAtMs;
    const playing =
      o.isPlaying &&
      o.track === target.binding &&
      target.playback.status === "playing";
    const expired = at >= this.lostAt + 2000 + caps.observationStalenessMs;
    if (playing && at >= this.lastPosition + effectMs) {
      // The outgoing title cannot start the new title's quiet window.
      // A drop neither starts a new quiet window nor cancels the last one.
      const dropped = this.lastPosition === this.lostAt;
      if (!dropped && at < this.settled) {
        this.settled = at;
        this.quietUntil = at + 5000;
      }
      if (at >= this.quietUntil && (!dropped || expired)) {
        this.firstProgress = Math.min(this.firstProgress, at);
      }
      if (at >= this.firstProgress + 750) {
        this.secondProgress = Math.min(this.secondProgress, at);
      }
    }
    // A retry needs either a transport mismatch, or two observations of
    // the still-playing recording when the lost command was a reposition.
    if (expired && (!playing || at >= this.secondProgress)) {
      this.recovery = Math.min(this.recovery, clock.now() + effectMs);
    }
  }

  report(o: Sample, target: FollowerTarget) {
    if (!o || o.sampleN <= this.watermark || o.measuredAtMs < this.measured) {
      return;
    }
    this.watermark = o.sampleN;
    this.measured = o.measuredAtMs;
    if (o.phase === "unknown" || o.phase === "buffering") {
      return;
    }
    const { caps, sim, effectMs } = this.world;
    const at = o.measuredAtMs;
    if (target.clock.status === "ready") {
      this.progress(o, target);
    }
    if (!o.track) {
      return;
    }
    const state = sim.snapshot();
    if (
      state.origin === "follower" &&
      o.track === state.track &&
      at >=
        this.lastPosition +
          Math.max(2000, effectMs) +
          caps.observationStalenessMs
    ) {
      this.end = at + state.track.providerDurationMs - o.positionMs;
      if (o.phase === "paused") {
        this.end = Number.POSITIVE_INFINITY;
      }
    }
    this.protect(o);
  }

  protect(o: Observation) {
    const { caps } = this.world;
    const at = o.measuredAtMs;
    const choice = this.manual;
    if (!choice || choice.track !== o.track) {
      return;
    }
    if (choice.first === undefined) {
      if (at - o.positionMs < choice.end - (caps.endSlackMs ?? 2000)) {
        choice.first = at;
        this.counts.protected += 1;
      }
    } else if (!choice.confirmed && at - choice.first >= 750) {
      choice.confirmed = true;
      this.counts.confirmed += 1;
    }
  }

  decision(sync: string, actions: readonly ProviderCommand[]) {
    this.counts.decisions += 1;
    if (sync === "diverged" && this.listenerActions === 0) {
      this.fail("A: divergence without a listener");
    }
    if (this.manual?.first !== undefined && actions.length) {
      this.fail("C: command after protected selection");
    }
    if (this.manual?.confirmed && sync !== "diverged") {
      this.fail("C: second report failed to latch divergence");
    }
    if (actions.length > 1) {
      this.fail("D: multiple commands per decision");
    }
  }

  command(command: ProviderCommand, now: number) {
    this.counts.commands += 1;
    this.recovery = 0;
    const last = this.times.at(-1) ?? Number.NEGATIVE_INFINITY;
    if (now - last < this.world.caps.minCommandIntervalMs) {
      this.fail("D: command spacing");
    }
    if (command.type !== "pause") {
      this.lastPosition = now;
      this.firstProgress = Number.POSITIVE_INFINITY;
      this.secondProgress = Number.POSITIVE_INFINITY;
      this.settled = Number.POSITIVE_INFINITY;
      this.end = null;
      this.manual = undefined;
    }
    this.times.push(now);
    const count = this.times.filter((t) => now - t < 30_000).length;
    const changes = this.changes.filter((t) => now - t < 30_000 + 2500).length;
    if (count > 2 * (1 + changes) + 2 * changes) {
      this.fail("D: rolling command budget");
    }
  }

  liveness({ playback, binding }: FollowerTarget, cadence: number) {
    const { clock, sim, effectMs, caps, crossfadeMs } = this.world;
    const now = clock.now();
    if (
      this.listenerActions > 0 ||
      now < this.recovery ||
      now - this.disturbed < 3 * cadence + 9000 + 2 * effectMs
    ) {
      return;
    }
    this.counts.live += 1;
    const state = sim.snapshot();
    const owned = state.isPlaying && state.origin === "follower";
    if (!binding || playback.status !== "playing") {
      if (owned) {
        this.fail("B: follower audio continued while silent");
      }
      return;
    }
    const expected = positionAt(playback, now);
    const gridError = caps.seekGranularityMs / 2 + 150;
    const remaining =
      Math.min(binding.providerDurationMs, playback.canonicalDurationMs) -
      expected;
    if (
      remaining <= 0 &&
      owned &&
      state.durationMs - state.positionMs > 2500 + gridError
    ) {
      this.fail("B: owned audio far from its end in the tail");
    }
    // A crossfading provider can already be on the next title here.
    const wrong = !state.isPlaying || state.track !== binding;
    // Missing polls never excuse a missed launch. A drift seek, by contrast,
    // needs two conclusive reports after settlement and the quiet period.
    const canSeek = now >= this.secondProgress + effectMs;
    if (
      remaining > 3500 + crossfadeMs &&
      (wrong ||
        (canSeek && Math.abs(expected - state.positionMs) > 1500 + gridError))
    ) {
      this.fail(
        `B: wanted ${binding.providerTrackId}@${expected} got ${state.track?.providerTrackId}/${state.phase}@${state.positionMs}`
      );
    }
  }
}

const simulate = (
  world: World,
  counts: Counts,
  engine: Engine,
  tracing: boolean
) => {
  const { draw, pick, caps, sim, clock, room, halfRtt, interval, local } =
    world;
  const { now, schedule } = clock;
  const oracle = new Oracle(world, counts);
  const log = (message: string) => {
    oracle.trace.push(`${now()} ${message}`);
  };
  let target = room.target();
  let memory: FollowerMemory | undefined;
  let wake: number | null = null;
  let verification = -1;
  let expected: Binding | undefined;
  const launched = new Set<Binding>();
  let serial = 0;
  let request = 0;
  let regular = 0;
  let lastDelivered = -1;
  let canonicalCut: number | null = null;
  let diverged = false;
  let buffered: Sample[] = [];
  const cadence = () =>
    world.provider === "spotify" && target.playback.status === "paused"
      ? 30_000
      : interval;

  const issue = (command: ProviderCommand) => {
    oracle.command(command, now());
    if (command.type === "play") {
      expected = command.ref;
      launched.add(command.ref);
    } else if (command.type === "pause") {
      // A lost play may leave an older title we launched on the device.
      const { track } = sim.snapshot();
      if (track && launched.has(track)) {
        expected = track;
      }
    }
    if (oracle.times.length - 1 === world.lost) {
      oracle.disturbed = now();
      oracle.lostAt = now();
      // D16 cannot retry a dropped command on a null/ambiguous poll.
      // A new room target, unlike a correction, never needs that evidence.
      oracle.recovery = Number.POSITIVE_INFINITY;
      counts.loss += 1;
    } else if (oracle.times.length - 1 === world.slow) {
      sim.dispatch(command, expected, 2500);
      oracle.disturbed = now() + 2500;
      counts.slow += 1;
    } else {
      sim.dispatch(command, expected);
    }
    verification =
      now() + (caps.maxEffectMs ?? 2000) + caps.observationStalenessMs;
  };

  const recordCut = () => {
    const { playback } = target;
    if (
      playback.status === "playing" &&
      canonicalCut !== playback.playbackRev &&
      positionAt(playback, now() + (target.clock.offsetMs ?? 0)) >=
        playback.canonicalDurationMs
    ) {
      canonicalCut = playback.playbackRev;
      oracle.changes.push(now());
    }
  };

  const call = (batch: Sample[], rejoin = false) => {
    const result = engine(
      rejoin ? { ...target, rejoin: true } : target,
      batch,
      caps,
      memory,
      now()
    );
    ({ memory } = result);
    diverged = result.sync === "diverged";
    if (
      tracing &&
      (rejoin ||
        !batch.length ||
        result.actions.length ||
        now() - (oracle.times.at(-1) ?? 0) <= 3000 ||
        oracle.manual ||
        interval === 10_000)
    ) {
      log(
        `${rejoin ? "rejoin " : ""}${target.playback.currentItemId}/${target.playback.status} ${batch.map((o) => `${o?.sampleN}:${o?.track?.providerTrackId}/${o?.phase}@${o?.positionMs}`).join(",")} -> ${result.sync} ${JSON.stringify(result.actions)}`
      );
    }
    for (const sample of batch) {
      oracle.report(sample, target);
    }
    oracle.decision(result.sync, result.actions);
    // A local canonical cut may precede the authority's commit by the clock
    // offset and network delay. It is a target transition, not a correction.
    recordCut();
    for (const command of result.actions) {
      issue(command);
    }
    const at = result.wakeAtMs;
    if (at !== wake && at !== null) {
      if (!(at > now())) {
        oracle.fail("D: non-future wake");
      }
      schedule(at, () => {
        if (wake !== at) {
          return;
        }
        counts.wakes += 1;
        if (at >= verification && (at - verification) % 10_000 === 0) {
          poll();
        }
        call([]);
      });
    }
    wake = at;
    return result.sync;
  };

  const deliver = (sample: Sample, id: number) => {
    if (id < lastDelivered) {
      counts.reordered += 1;
    }
    lastDelivered = Math.max(lastDelivered, id);
    if (!buffered.length && draw() < 0.08 && interval < 10_000) {
      buffered.push(sample);
      return;
    }
    if (buffered.length) {
      counts.batched += 1;
    }
    buffered.push(sample);
    call(buffered);
    buffered = [];
  };

  const poll = () => {
    const measuredAtMs = now() + halfRtt;
    request += 1;
    const sampleN = request;
    const stale =
      draw() < 0.3 ? Math.min(caps.observationStalenessMs, halfRtt) : 0;
    const fault = draw();
    const delay = draw() < 0.04 ? Math.min(1200, interval + 50) : 0;
    schedule(measuredAtMs - stale, () => {
      const { track, phase, isPlaying, positionMs } = sim.snapshot();
      let sample: Sample = {
        track,
        phase,
        isPlaying,
        positionMs,
        sampleN,
        measuredAtMs,
        uncertaintyMs: halfRtt,
      };
      if (fault < 0.07) {
        sample = null;
      } else if (fault < 0.11) {
        sample = {
          ...sample,
          phase: fault < 0.09 ? "unknown" : "buffering",
          isPlaying: false,
        };
      }
      schedule(measuredAtMs + halfRtt + delay, () => deliver(sample, sampleN));
    });
  };

  const arm = () => {
    regular += 1;
    const generation = regular;
    schedule(now() + cadence(), () => {
      if (regular !== generation) {
        return;
      }
      if (target.clock.status === "ready") {
        oracle.liveness(target, cadence());
      }
      const silent =
        !target.binding || target.playback.status === "idle" || diverged;
      if (!silent || world.provider !== "spotify") {
        poll();
      }
      arm();
    });
  };

  let awaitingClock = false;
  const recordTarget = () => {
    // A play target received during resync cannot take effect before the
    // clock is ready. Count this one change at eligibility, not twice.
    awaitingClock =
      target.clock.status === "syncing" && target.binding !== null;
    if (!awaitingClock) {
      oracle.changes.push(now());
    }
  };
  const commit = (snapshot: FollowerTarget) => {
    oracle.disturbed = now();
    oracle.recovery = 0;
    schedule(now() + world.commitDelay, () => {
      target = { ...snapshot, clock: target.clock };
      recordTarget();
      if (tracing) {
        log(JSON.stringify(target.playback));
      }
      call([]);
      arm();
    });
    boundary();
  };

  const boundary = () => {
    serial += 1;
    const generation = serial;
    const deadline = room.deadline();
    if (Number.isFinite(deadline)) {
      schedule(deadline, () => {
        if (serial === generation) {
          commit(room.advance(now()));
        }
      });
    }
  };

  const near = () => room.deadline() - pick([4500, 3200, 2500, 1500, 600, 80]);
  const host = (left: number) => {
    if (!left || room.target().playback.status === "idle") {
      return;
    }
    const close = draw() < 0.55 && Number.isFinite(room.deadline());
    const at = close ? near() : now() + Math.floor(draw() * 60_000);
    schedule(Math.max(now() + pick([60, 150, 500, 900]), at), () => {
      const { playback } = room.advance(now());
      if (playback.status === "idle") {
        return;
      }
      const transport = playback.status === "playing" ? "pause" : "play";
      const position = pick([
        5000,
        30_000,
        local - 1000,
        local + 500,
        local + 1500,
        local - 4000,
      ]);
      const seek = Math.min(playback.canonicalDurationMs - 1, position);
      const action = pick([transport, "next", seek, seek] as const);
      commit(room.revise(now(), action));
      host(left - 1);
    });
  };

  const listener = (left: number) => {
    if (!left) {
      return;
    }
    const close = draw() < 0.4 && Number.isFinite(room.deadline());
    const at = close
      ? near() + pick([0, 2000, 4000])
      : now() + 3000 + Math.floor(draw() * 70_000);
    schedule(Math.max(now() + 1000, at), () => {
      const state = sim.snapshot();
      const action = pick(["change", "change", "change", "pause", "seek"]);
      if (tracing) {
        log(`listener ${action}`);
      }
      if (action === "change") {
        const track = world.track(`chosen${left}`, 300_000);
        const { end, lastPosition } = oracle;
        if (
          state.origin === "follower" &&
          end !== null &&
          now() - lastPosition > 10_000 &&
          now() < end - (caps.endSlackMs ?? 2000) - 700
        ) {
          oracle.manual = { track, end };
        }
        sim.manualChange(track, pick([0, 5000, 30_000]));
      } else if (action === "pause") {
        sim.manualPause();
      } else if (state.track) {
        sim.manualChange(
          state.track,
          Math.min(state.durationMs - 1000, pick([2000, 20_000, 35_000]))
        );
      }
      oracle.listenerAction();
      listener(left - 1);
    });
  };

  const horizon = 4 * (local + 4000) + 20_000;
  call([]);
  arm();
  boundary();
  host(Math.floor(draw() * 5));
  if (world.mode === "listener") {
    listener(pick([1, 2]));
  }
  if (draw() < 0.4) {
    schedule(Math.floor((draw() * horizon) / 2), () => {
      counts.resync += 1;
      target = {
        ...target,
        clock: { status: "syncing", offsetMs: null, uncertaintyMs: null },
      };
      call([]);
      schedule(now() + pick([500, 2000, 8000]), () => {
        oracle.disturbed = now();
        target = {
          ...target,
          clock: { ...first.clock, offsetMs: pick([-100, 0, 100]) },
        };
        if (awaitingClock) {
          recordTarget();
        }
        call([]);
      });
    });
  }
  if (draw() < 0.25) {
    schedule(Math.floor(horizon * (0.25 + draw() * 0.6)), () => {
      if (
        !target.binding ||
        target.playback.status !== "playing" ||
        positionAt(target.playback, now()) >= target.binding.providerDurationMs
      ) {
        return;
      }
      counts.rejoin += 1;
      oracle.manual = undefined;
      oracle.end = null;
      oracle.lastPosition = Number.POSITIVE_INFINITY;
      oracle.disturbed = now();
      recordTarget();
      call([], true);
      arm();
    });
  }
  if (world.crossfadeMs) {
    counts.crossfade += 1;
  }
  clock.advanceTo(horizon);
};

export const explore = (
  mode: Mode,
  start: number,
  worlds: number,
  engine: Engine = decide,
  tracing = false
) => {
  const counts = counters();
  for (let seed = start; seed < start + worlds; seed += 1) {
    simulate(configuration(seed, mode), counts, engine, tracing);
  }
  return counts;
};

if (import.meta.main) {
  const [, , mode, from, count] = process.argv;
  if (
    !(
      from &&
      count &&
      (mode === "quiet" || mode === "loss" || mode === "listener")
    )
  ) {
    throw new Error(
      "Usage: bun follower-world.ts quiet|loss|listener firstSeed worlds"
    );
  }
  const stats = explore(
    mode,
    Number(from),
    Number(count),
    decide,
    count === "1"
  );
  process.stdout.write(`${mode} ${count} worlds: ${JSON.stringify(stats)}\n`);
}
