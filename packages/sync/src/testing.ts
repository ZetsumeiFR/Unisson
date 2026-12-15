import type {
  Capabilities,
  Observation,
  ProviderAdapter,
  ProviderCommand,
} from "./adapter";
import { snapPosition } from "./adapter";
import type { Binding } from "./protocol";

export const FakeClock = () => {
  let time = 0;
  const tasks: { at: number; run: () => void }[] = [];
  const checkTime = (at: number) => {
    if (!Number.isFinite(at) || at < time) {
      throw new RangeError("Fake clock requires finite, monotonic deadlines");
    }
  };
  const schedule = (at: number, run: () => void) => {
    checkTime(at);
    const index = tasks.findIndex((task) => task.at > at);
    tasks.splice(index < 0 ? tasks.length : index, 0, { at, run });
  };
  const advanceTo = (at: number) => {
    checkTime(at);
    while (tasks[0] && tasks[0].at <= at) {
      const [task] = tasks;
      tasks.shift();
      time = task.at;
      task.run();
    }
    time = at;
  };
  return { now: () => time, schedule, advanceTo };
};
export type FakeClock = ReturnType<typeof FakeClock>;

interface Timing {
  readonly ackMs?: number;
  /** Duration from physical effect to resumed playback, independent of ACK. */
  readonly bufferMs?: number;
  readonly crossfadeMs?: number;
  readonly durationMs?: (track: Binding) => number;
  readonly effectMs?: number;
  /** No successor stops playback. Returning the same track models repeat. */
  readonly next?: (track: Binding) => Binding;
  readonly rttMs?: number;
}

export class FakeProvider implements ProviderAdapter {
  readonly commands: (ProviderCommand & { readonly atMs: number })[] = [];
  readonly capabilities: Capabilities;
  readonly #clock: FakeClock;
  readonly #timing: Timing;
  readonly #responses: (null | Error)[] = [];
  #track: Binding | null = null;
  #position = 0;
  #since = 0;
  #phase: Observation["phase"] = "paused";
  #generation = 0;
  #sampleN = 0;
  #lastEffect = 0;
  #positionCommandAt: number | null = null;
  #origin: "listener" | "follower" | "auto" | null = null;

  constructor(
    clock: FakeClock,
    capabilities: Capabilities,
    timing: Timing = {}
  ) {
    this.#clock = clock;
    this.capabilities = capabilities;
    this.#timing = timing;
  }

  script(...responses: (null | Error)[]) {
    this.#responses.push(...responses);
  }

  manualChange(track: Binding, positionMs: number) {
    this.#generation += 1;
    this.#origin = "listener";
    this.#positionCommandAt = null;
    this.#track = track;
    this.#position = positionMs;
    this.#resume();
  }

  manualPause() {
    this.#generation += 1;
    this.#position = this.#progress();
    this.#phase = "paused";
  }

  #duration(track: Binding) {
    return this.#timing.durationMs?.(track) ?? track.providerDurationMs;
  }

  #resume() {
    const track = this.#track;
    if (!track) {
      return;
    }
    this.#since = this.#clock.now();
    this.#phase = "playing";
    const generation = this.#generation;
    const { next, crossfadeMs = 0 } = this.#timing;
    const remaining = this.#duration(track) - this.#position;
    const at = this.#since + Math.max(0, remaining - (next ? crossfadeMs : 0));
    this.#clock.schedule(at, () => {
      if (generation !== this.#generation) {
        return;
      }
      if (!next) {
        this.#position = this.#duration(track);
        this.#phase = "ended";
        return;
      }
      this.#track = next(track);
      if (this.#duration(this.#track) <= crossfadeMs) {
        throw new RangeError("Crossfade must be shorter than its successor");
      }
      this.#position = 0;
      this.#origin = "auto";
      this.#positionCommandAt = null;
      this.#resume();
    });
  }

  play(ref: Binding, positionMs: number) {
    return this.#send({ type: "play", ref, positionMs });
  }

  pause() {
    return this.#send({ type: "pause" });
  }

  seek(positionMs: number) {
    return this.#send({ type: "seek", positionMs });
  }

  #send(command: ProviderCommand) {
    const atMs = this.#clock.now();
    this.dispatch(command);
    const { ackMs = 0 } = this.#timing;
    return new Promise<void>((resolve) => {
      this.#clock.schedule(atMs + ackMs, resolve);
    });
  }

  /** Same physical path as the async adapter, without waiting for an ACK. */
  dispatch(
    command: ProviderCommand,
    expected?: Binding,
    delay = this.#timing.effectMs ?? 0
  ) {
    const atMs = this.#clock.now();
    this.commands.push({ ...command, atMs });
    this.#lastEffect = Math.max(this.#lastEffect, atMs + delay);
    this.#clock.schedule(this.#lastEffect, () => {
      if (
        expected &&
        command.type !== "play" &&
        expected.providerTrackId !== this.#track?.providerTrackId
      ) {
        if (expected.provider !== "spotify") {
          return;
        }
        if (command.type === "seek") {
          this.#apply({ ...command, type: "play", ref: expected }, atMs);
          return;
        }
      }
      this.#apply(command, atMs);
    });
  }

  #apply(command: ProviderCommand, atMs: number) {
    if (command.type === "pause") {
      this.manualPause();
      return;
    }
    this.#generation += 1;
    const generation = this.#generation;
    if (command.type === "play") {
      this.#origin = "follower";
      this.#track = command.ref;
    }
    if (!this.#track) {
      return;
    }
    this.#positionCommandAt = atMs;
    this.#position = snapPosition(
      command.positionMs,
      this.capabilities.seekGranularityMs,
      this.#duration(this.#track)
    );
    if (command.type === "seek" && this.#phase === "paused") {
      return;
    }
    this.#phase = "buffering";
    this.#clock.schedule(
      this.#clock.now() + (this.#timing.bufferMs ?? 0),
      () => {
        if (generation === this.#generation) {
          this.#resume();
        }
      }
    );
  }

  #progress() {
    const elapsed =
      this.#phase === "playing" ? this.#clock.now() - this.#since : 0;
    return Math.min(
      this.#track ? this.#duration(this.#track) : 0,
      this.#position + elapsed
    );
  }

  /** Physical state for the simulator's independent oracle, not an adapter report. */
  snapshot() {
    const positionMs = this.#progress();
    const durationMs = this.#track ? this.#duration(this.#track) : 0;
    const phase =
      this.#track && positionMs === durationMs ? "ended" : this.#phase;
    return {
      durationMs,
      origin: this.#origin,
      positionCommandAt: this.#positionCommandAt,
      track: this.#track,
      positionMs,
      phase,
      isPlaying: phase === "playing",
    };
  }

  observe(): Promise<Observation | null> {
    const start = this.#clock.now();
    const { rttMs = 0 } = this.#timing;
    const response = this.#responses.shift();
    this.#sampleN += 1;
    const sampleN = this.#sampleN;
    return new Promise((resolve, reject) => {
      this.#clock.schedule(start + rttMs / 2, () => {
        const { track, positionMs, phase, isPlaying } = this.snapshot();
        const snapshot = {
          track,
          positionMs,
          phase,
          isPlaying,
          sampleN,
          measuredAtMs: this.#clock.now(),
          uncertaintyMs: rttMs / 2,
        };
        this.#clock.schedule(start + rttMs, () => {
          if (response instanceof Error) {
            reject(response);
          } else {
            resolve(response === null ? null : snapshot);
          }
        });
      });
    });
  }
}
