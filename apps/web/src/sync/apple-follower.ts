import type { Observation, ProviderCommand } from "@unisson/sync/adapter";
import type { ClockEstimate } from "@unisson/sync/clock";
import type { FollowerMemory } from "@unisson/sync/follower";
import { decide } from "@unisson/sync/follower";
import { positionAt } from "@unisson/sync/playback";
import type { SyncReport } from "@unisson/sync/protocol";

import type { ApplePlayer } from "../providers/apple/adapter";
import { createAppleAdapter, waitForRelease } from "../providers/apple/adapter";
import type { JamSession } from "./jam-session";
import { stands } from "./jam-session";
import type { RoomView } from "./room-view";

interface Options {
  jamId: string;
  memberId: string;
  now: () => number;
  onState: (state: "gesture" | "starting" | "playing" | "failed") => void;
  report: (input: SyncReport) => Promise<void>;
  session: JamSession;
}

const telemetry = (
  view: RoomView,
  clock: ClockEstimate,
  sample?: Observation
) => {
  if (
    !sample?.isPlaying ||
    clock.status !== "ready" ||
    !view.binding ||
    sample.track?.providerTrackId !== view.binding.providerTrackId
  ) {
    return;
  }
  const at = sample.measuredAtMs + clock.offsetMs;
  return {
    driftMs: Math.round(sample.positionMs - positionAt(view.playback, at)),
    uncertaintyMs: Math.ceil(clock.uncertaintyMs),
  };
};

// Each accepted report produces a commit. Serialize transitions and sample
// stable drift sparingly; never answer a report's echo with another report.
const reporter = ({ jamId, report }: Options, active: () => boolean) => {
  let last: SyncReport | undefined;
  let queued: SyncReport | undefined;
  let sending = false;
  const flush = async () => {
    if (!(queued && active())) {
      return;
    }
    sending = true;
    const input = queued;
    queued = undefined;
    try {
      await report(input);
    } catch {
      // A later measurement may retry. A refusal never claims the lease.
      if (last === input) {
        last = undefined;
      }
    }
    sending = false;
    flush();
  };
  return (
    view: RoomView,
    clock: ClockEstimate,
    sync: SyncReport["sync"],
    at: number,
    sample?: Observation
  ) => {
    const measured = telemetry(view, clock, sample);
    // The server rejects future readings. Use the lower edge of the
    // estimate, or the stream's reception-based bound during clock startup.
    const offset =
      clock.status === "ready"
        ? clock.offsetMs - clock.uncertaintyMs
        : view.offsetMs;
    const observedAtMs = Math.floor((sample?.measuredAtMs ?? at) + offset);
    if (
      last?.sync === sync &&
      (!measured || observedAtMs - last.observedAtMs < 10_000)
    ) {
      return;
    }
    last = { jamId, leaseId: view.leaseId, sync, observedAtMs, ...measured };
    queued = last;
    if (!sending) {
      flush();
    }
  };
};

type Adapter = ReturnType<typeof createAppleAdapter>;
type OpenPlayer = () => Promise<ApplePlayer>;
const dispatch = (adapter: Adapter, action: ProviderCommand) => {
  switch (action.type) {
    case "play":
      return adapter.play(action.ref, action.positionMs);
    case "seek":
      return adapter.seek(action.positionMs);
    case "pause":
      return adapter.pause();
    default:
      throw new Error("Unknown Apple command");
  }
};

export const followApple = (options: Options) => {
  const { memberId, session, now, onState } = options;
  let clock: ClockEstimate = {
    status: "syncing",
    offsetMs: null,
    uncertaintyMs: null,
  };
  let memory: FollowerMemory | undefined;
  let cancel: (() => void) | undefined;
  let detach: (() => void) | undefined;
  let adapter: Adapter | undefined;
  let current: RoomView | undefined;
  let generation = 0;
  let stopped = false;
  let started = false;
  let takeover: OpenPlayer | undefined;
  const makeReporter = () => {
    const mine = generation;
    return reporter(options, () => generation === mine);
  };
  let send = makeReporter();

  const reset = () => {
    generation += 1;
    cancel?.();
    detach?.();
    detach = undefined;
    adapter?.teardown();
    adapter = undefined;
    memory = undefined;
    started = false;
    send = makeReporter();
  };

  const fail = () => {
    reset();
    onState("failed");
    if (current) {
      send(current, clock, "needsGesture", now());
    }
  };

  const update = (sample?: Observation) => {
    const view = current;
    const player = adapter;
    if (!view) {
      return;
    }
    if (!player) {
      const missing = view.playback.status !== "idle" && !view.binding;
      send(view, clock, missing ? "unavailable" : "needsGesture", now());
      return;
    }
    const at = now();
    const decision = decide(
      { playback: view.playback, binding: view.binding, clock },
      sample ? [sample] : [],
      player.capabilities,
      memory,
      at
    );
    ({ memory } = decision);
    if (
      sample?.isPlaying &&
      !started &&
      sample.track?.providerTrackId === view.binding?.providerTrackId
    ) {
      started = true;
      onState("playing");
    }
    send(view, clock, decision.sync, at, sample);
    cancel?.();
    const wake = decision.wakeAtMs;
    if (wake !== null) {
      cancel = session.later(Math.ceil(wake - at), () => {
        if (adapter === player) {
          update();
          update(player.sample());
        }
      });
    }
    const complete = () => {
      if (adapter === player) {
        update(player.sample());
      }
    };
    const rejected = () => {
      if (adapter === player) {
        fail();
      }
    };
    for (const action of decision.actions) {
      dispatch(player, action).then(complete, rejected);
    }
  };

  const start = async (open: OpenPlayer) => {
    if (stopped || !current || adapter) {
      return;
    }
    const mine = generation;
    const active = () => mine === generation;
    onState("starting");
    try {
      const player = await open();
      await waitForRelease(player);
      if (!active() || adapter) {
        return;
      }
      adapter = createAppleAdapter(
        player,
        now,
        active,
        current.binding?.providerTrackId
      );
      const remove = adapter.subscribe(update);
      player.addEventListener("mediaPlaybackError", fail);
      detach = () => {
        remove();
        player.removeEventListener("mediaPlaybackError", fail);
      };
      update(adapter.sample());
    } catch {
      if (active()) {
        fail();
      }
    }
  };

  const changed = () => {
    const state = session.getState();
    const { view } = state;
    const me = view?.members.find((member) => member.id === memberId);
    const live =
      stands(state) &&
      view?.leaseId &&
      !view.leaseLost &&
      me?.provider === "apple_music" &&
      me.follow === "on";
    const next = live ? view : undefined;
    if (current?.leaseId !== next?.leaseId) {
      reset();
      onState("gesture");
    }
    current = next;
    if (current && takeover) {
      const open = takeover;
      takeover = undefined;
      start(open);
      return;
    }
    update();
  };
  const unsubscribe = session.subscribe(changed);
  changed();

  return {
    measure: (estimate: ClockEstimate) => {
      clock = estimate;
      update();
    },
    start,
    takeOver: (open: OpenPlayer) => {
      if (!stopped && session.getState().view?.leaseLost) {
        takeover = open;
        session.takeOver();
      }
    },
    stop: () => {
      stopped = true;
      unsubscribe();
      current = undefined;
      reset();
    },
  };
};
