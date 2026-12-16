import type { Database } from "@unisson/db";
import { jamMember } from "@unisson/db/schema/unisson";
import type {
  Observation,
  ProviderAdapter,
  ProviderCommand,
} from "@unisson/sync/adapter";
import { RateLimited } from "@unisson/sync/adapter";
import type { RoomMember, RoomState } from "@unisson/sync/authority";
import type { FollowerMemory } from "@unisson/sync/follower";
import { decide } from "@unisson/sync/follower";
import { positionAt } from "@unisson/sync/playback";
import type { Binding, Member } from "@unisson/sync/protocol";
import { eq } from "drizzle-orm";
import { createSpotifyPlayer, NeedsDevice } from "../providers/spotify-player";
import type { SpotifyAccess } from "../providers/spotify-request";
import { SpotifyBlocked, spotifyRequest } from "../providers/spotify-request";
import { view } from "./room-streams";

const NEVER = Number.POSITIVE_INFINITY;
const DEVICE_TIMEOUT = 600_000;
const clock = { status: "ready", offsetMs: 0, uncertaintyMs: 0 } as const;

export interface SpotifyReport {
  driftMs?: number;
  jamId: string;
  measured?: number;
  memberId: string;
  reason?: Member["syncReason"];
  sync: Member["sync"];
}

interface Options<Handle> {
  access: SpotifyAccess;
  db: Database;
  now: () => number;
  publish: (report: SpotifyReport, current: () => boolean) => Promise<void>;
  scheduler: {
    setTimeout: (run: () => void, delay: number) => Handle;
    clearTimeout: (handle: Handle) => void;
  };
}

const execute = (player: ProviderAdapter, command: ProviderCommand) => {
  switch (command.type) {
    case "play":
      return player.play(command.ref, command.positionMs);
    case "pause":
      return player.pause();
    case "seek":
      return player.seek(command.positionMs);
    default:
      return command satisfies never;
  }
};

const listener = <Handle>(
  { db, access, now, scheduler, publish }: Options<Handle>,
  jamId: string,
  member: RoomMember,
  nextPoll: Map<string, number>
) => {
  const memberId = member.id;
  const controller = new AbortController();
  const { signal } = controller;
  const stagger = ((member.joinOrdinal - 1) % 20) * 25;
  let playback: RoomState["playback"] | undefined;
  let binding: Binding | null = null;
  let player: ProviderAdapter | undefined;
  let userId: string | undefined;
  let memory: FollowerMemory | undefined;
  let generation = 0;
  let pending: Promise<void> | undefined;
  let cancel: (() => void) | undefined;
  let missingSince: number | undefined;
  let poll = NEVER;
  let verify = NEVER;
  let wake = NEVER;
  let retry = 0;
  let refresh = true;
  let stopped = false;
  let published = member.sync;

  const resolve = async (target: RoomState["playback"]) => {
    if (!userId) {
      const [row] = await db
        .select({ id: jamMember.userId })
        .from(jamMember)
        .where(eq(jamMember.id, memberId));
      if (!row) {
        throw new Error("Missing Spotify member");
      }
      userId = row.id;
      player = createSpotifyPlayer(
        spotifyRequest(db, userId, access, now, signal)
      );
    }
    if (target.status === "idle") {
      return null;
    }
    const result = await view(db, jamId, userId);
    return result.queue.current?.id === target.currentItemId &&
      result.binding?.provider === "spotify"
      ? result.binding
      : null;
  };

  const apply = async (
    target: RoomState["playback"],
    adapter: ProviderAdapter,
    sample?: Observation | null
  ) => {
    const decision = decide(
      { playback: target, binding, clock },
      sample === undefined ? [] : [sample],
      adapter.capabilities,
      memory,
      now()
    );
    const [action] = decision.actions;
    if (action) {
      await execute(adapter, action);
    }
    // Remember issued commands even when a transport edit overtook the ACK.
    ({ memory } = decision);
    wake = decision.wakeAtMs ?? NEVER;
    if (action) {
      verify =
        memory.lastCommand +
        (adapter.capabilities.maxEffectMs ?? 2000) +
        adapter.capabilities.observationStalenessMs;
    } else if (
      !binding &&
      (memory.pending || memory.missingReport || memory.side.strike !== null)
    ) {
      verify = Math.min(verify, wake);
    }
    return decision.sync;
  };

  const failure = async (
    error: unknown,
    interval: number,
    report: (
      sync: Member["sync"],
      reason?: Member["syncReason"]
    ) => Promise<void>
  ) => {
    if (error instanceof SpotifyBlocked) {
      await report("blocked", error.reason);
      stopped = true;
      return;
    }
    const delay =
      error instanceof RateLimited
        ? Math.max(250, error.retryAfterMs)
        : interval;
    retry = now() + delay;
    wake = retry;
    if (error instanceof NeedsDevice) {
      missingSince ??= now();
      await report("needsDevice");
    } else if (!(error instanceof RateLimited)) {
      console.error("Spotify follow failed", jamId, memberId, error);
    }
  };

  const read = async (
    target: RoomState["playback"],
    interval: number,
    current: () => boolean
  ) => {
    if (refresh) {
      binding = await resolve(target);
      if (!current()) {
        return;
      }
      refresh = false;
      poll = binding ? now() + interval : NEVER;
    }
    const at = now();
    if (player && userId && at >= Math.min(poll, verify)) {
      // Only a command verification may precede the account's next regular GET.
      const available = nextPoll.get(userId) ?? at;
      if (at < verify && at < available) {
        poll = available;
        return;
      }
      nextPoll.set(userId, at + 10_000);
      const sample = await player.observe();
      verify = NEVER;
      poll = binding ? now() + interval : NEVER;
      return sample;
    }
  };

  const tick = async () => {
    const target = playback;
    if (!target || signal.aborted) {
      return;
    }
    const version = generation;
    const current = () => !signal.aborted && version === generation;
    let sample: Observation | null | undefined;
    const report = async (
      sync: Member["sync"],
      reason?: Member["syncReason"]
    ) => {
      await publish(
        {
          jamId,
          memberId,
          sync,
          reason,
          measured: sample?.measuredAtMs,
          driftMs:
            sample?.track &&
            sample.track.providerTrackId === binding?.providerTrackId
              ? sample.positionMs - positionAt(target, sample.measuredAtMs)
              : undefined,
        },
        current
      );
      published = sync;
    };
    const interval = target.status === "paused" ? 30_000 : 10_000;
    try {
      sample = await read(target, interval, current);
      if (!(player && current())) {
        return;
      }
      const sync = await apply(target, player, sample);
      missingSince = undefined;
      retry = 0;
      if (current() && (sample || sync !== published)) {
        await report(sync);
      }
    } catch (error) {
      if (current()) {
        await failure(error, interval, report);
      }
    }
  };

  const arm = (deadline: number) => {
    cancel?.();
    if (signal.aborted || stopped || pending || deadline === NEVER) {
      return;
    }
    const timer = scheduler.setTimeout(
      () => {
        if (
          missingSince !== undefined &&
          now() >= missingSince + DEVICE_TIMEOUT
        ) {
          stopped = true;
          return;
        }
        const version = generation;
        pending = tick()
          .catch((error) => {
            console.error("Spotify report failed", jamId, memberId, error);
            wake = now() + 10_000;
          })
          .finally(() => {
            pending = undefined;
            const next =
              version === generation ? Math.min(wake, poll, verify) : now();
            arm(Math.max(next, retry));
          });
      },
      Math.max(0, deadline - now())
    );
    cancel = () => scheduler.clearTimeout(timer);
  };
  return {
    ordinal: member.joinOrdinal,
    update: (next: RoomState["playback"], resolved: boolean) => {
      if (next.playbackRev === playback?.playbackRev && !resolved) {
        return;
      }
      playback = next;
      refresh = true;
      generation += 1;
      if (next.status === "idle" && !memory && !pending) {
        cancel?.();
        return;
      }
      arm(Math.max(now() + stagger, retry));
    },
    drain: () => pending,
    stop: () => {
      controller.abort();
      cancel?.();
    },
  };
};

export const createSpotifyFollower = <Handle>(options: Options<Handle>) => {
  const nextPoll = new Map<string, number>();
  const rooms = new Map<
    string,
    Map<string, ReturnType<typeof listener<Handle>>>
  >();
  const end = (id: string) => {
    for (const loop of rooms.get(id)?.values() ?? []) {
      loop.stop();
    }
    rooms.delete(id);
  };
  const update = (state: RoomState, resolved = false, restart?: string) => {
    const { jamId, members, playback } = state;
    const loops =
      rooms.get(jamId) ??
      new Map<string, ReturnType<typeof listener<Handle>>>();
    rooms.set(jamId, loops);
    const eligible = members.filter(
      (m) => m.provider === "spotify" && m.follow === "on"
    );
    for (const [id, loop] of loops) {
      if (
        id === restart ||
        !eligible.some((m) => m.id === id && m.joinOrdinal === loop.ordinal)
      ) {
        loop.stop();
        loops.delete(id);
      }
    }
    for (const member of eligible) {
      const loop =
        loops.get(member.id) ?? listener(options, jamId, member, nextPoll);
      loops.set(member.id, loop);
      loop.update(playback, resolved);
    }
  };
  const drain = async () => {
    await Promise.all(
      Array.from(rooms.values()).flatMap((loops) =>
        Array.from(loops.values(), (loop) => loop.drain())
      )
    );
  };
  return { update, end, drain };
};
