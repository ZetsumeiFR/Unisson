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
    tasks.push({ at, run });
    tasks.sort((a, b) => a.at - b.at);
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
  readonly effectMs?: number;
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
    this.#track = track;
    this.#position = positionMs;
    this.#since = this.#clock.now();
    this.#phase = "playing";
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
    this.commands.push({ ...command, atMs });
    const { effectMs = 0, ackMs = 0 } = this.#timing;
    this.#clock.schedule(atMs + effectMs, () => this.#apply(command));
    return new Promise<void>((resolve) => {
      this.#clock.schedule(atMs + ackMs, resolve);
    });
  }

  #apply(command: ProviderCommand) {
    this.#generation += 1;
    const generation = this.#generation;
    if (command.type === "pause") {
      this.#position = this.#progress();
      this.#phase = "paused";
      return;
    }
    if (command.type === "play") {
      this.#track = command.ref;
    }
    if (!this.#track) {
      return;
    }
    this.#position = snapPosition(
      command.positionMs,
      this.capabilities.seekGranularityMs,
      this.#track.providerDurationMs
    );
    if (command.type === "seek" && this.#phase === "paused") {
      return;
    }
    this.#phase = "buffering";
    this.#clock.schedule(
      this.#clock.now() + (this.#timing.bufferMs ?? 0),
      () => {
        if (generation === this.#generation) {
          this.#since = this.#clock.now();
          this.#phase = "playing";
        }
      }
    );
  }

  #progress() {
    const elapsed =
      this.#phase === "playing" ? this.#clock.now() - this.#since : 0;
    return Math.min(
      this.#track?.providerDurationMs ?? 0,
      this.#position + elapsed
    );
  }

  observe(): Promise<Observation | null> {
    const start = this.#clock.now();
    const { rttMs = 0 } = this.#timing;
    const response = this.#responses.shift();
    this.#sampleN += 1;
    const sampleN = this.#sampleN;
    return new Promise((resolve, reject) => {
      this.#clock.schedule(start + rttMs / 2, () => {
        const positionMs = this.#progress();
        const phase =
          positionMs === this.#track?.providerDurationMs
            ? "ended"
            : this.#phase;
        const snapshot = {
          track: this.#track,
          positionMs,
          phase,
          isPlaying: phase === "playing",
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
