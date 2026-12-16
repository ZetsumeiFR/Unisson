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
import type { Reading } from "./spotify-scope";
import { spotifyScopes } from "./spotify-scope";

const NEVER = Number.POSITIVE_INFINITY;
const DEVICE_TIMEOUT = 600_000;
const clock = { status: "ready", offsetMs: 0, uncertaintyMs: 0 } as const;
class Deferred extends Error {
  readonly until: number;
  constructor(until: number) {
    super("Spotify command interval");
    this.until = until;
  }
}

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
  connect: ReturnType<typeof spotifyScopes>
) => {
  const memberId = member.id;
  const controller = new AbortController();
  const { signal } = controller;
  const stagger = ((member.joinOrdinal - 1) % 20) * 25;
  let playback: RoomState["playback"] | undefined;
  let binding: Binding | null = null;
  let player: ProviderAdapter | undefined;
  let userId: string | undefined;
  let scope: ReturnType<typeof connect> | undefined;
  const inbox: Reading[] = [];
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
  let reading = false;
  let stopped = false;
  let published = member.sync;
  let dispatched = 0;

  const beforePut = (device: string, at: number) => {
    if (!(player && scope)) {
      throw new Error("Missing Spotify adapter");
    }
    const available = scope.commands.get(device) ?? at;
    if (available > at) {
      throw new Deferred(available);
    }
    dispatched = at;
    scope.commands.set(device, at + player.capabilities.minCommandIntervalMs);
  };

  const commandPlayer = (id: string) =>
    createSpotifyPlayer(spotifyRequest(db, id, access, now, signal, beforePut));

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
      signal.throwIfAborted();
      scope = connect(userId, receive);
      player = commandPlayer(userId);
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
        dispatched +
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
    if (error instanceof Deferred) {
      wake = error.until;
      return;
    }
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
      if (userId) {
        player = commandPlayer(userId);
      }
      missingSince ??= now();
      await report("needsDevice");
    } else if (!(error instanceof RateLimited)) {
      console.error("Spotify follow failed", jamId, memberId, error);
    }
  };

  const observation = async (interval: number) => {
    const at = now();
    const checking = at >= verify;
    const spacing = checking
      ? player?.capabilities.minCommandIntervalMs
      : interval;
    const request =
      inbox.shift() ??
      (at >= Math.min(poll, verify) && spacing
        ? scope?.read(spacing)
        : undefined);
    if (typeof request === "number") {
      if (checking) {
        verify = request;
      }
      poll = Math.max(poll, request);
      return;
    }
    if (!request) {
      return;
    }
    reading = true;
    try {
      return await request;
    } finally {
      reading = false;
      verify = NEVER;
      poll = binding
        ? now() + (playback?.status === "paused" ? 30_000 : 10_000)
        : NEVER;
    }
  };

  const latest = async (): Promise<RoomState["playback"] | undefined> => {
    const target = playback;
    if (!target || signal.aborted || !refresh) {
      return target;
    }
    const resolved = await resolve(target);
    if (playback !== target) {
      return latest();
    }
    binding = resolved;
    refresh = false;
    poll = binding
      ? now() + (target.status === "paused" ? 30_000 : 10_000)
      : NEVER;
    return target;
  };

  const tick = async () => {
    let target = playback;
    if (!target || signal.aborted) {
      return;
    }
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
            target &&
            sample?.track &&
            sample.track.providerTrackId === binding?.providerTrackId
              ? sample.positionMs - positionAt(target, sample.measuredAtMs)
              : undefined,
        },
        () => !signal.aborted
      );
      published = sync;
    };
    const interval = target.status === "paused" ? 30_000 : 10_000;
    try {
      if (refresh) {
        await latest();
      }
      sample = await observation(interval);
      target = await latest();
      if (!(target && player) || signal.aborted) {
        return;
      }
      const sync = await apply(target, player, sample);
      missingSince = undefined;
      retry = 0;
      if (!signal.aborted && (sample || sync !== published)) {
        await report(sync);
      }
    } catch (error) {
      if (!signal.aborted) {
        await failure(error, interval, report);
      }
    }
  };

  const run = () => {
    cancel?.();
    if (signal.aborted || stopped || pending) {
      return;
    }
    if (missingSince !== undefined && now() >= missingSince + DEVICE_TIMEOUT) {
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
        if (inbox.length) {
          run();
          return;
        }
        const next =
          version === generation ? Math.min(wake, poll, verify) : now();
        arm(Math.max(next, retry));
      });
  };
  const arm = (deadline: number) => {
    cancel?.();
    if (signal.aborted || stopped || pending || deadline === NEVER) {
      return;
    }
    const timer = scheduler.setTimeout(run, Math.max(0, deadline - now()));
    cancel = () => scheduler.clearTimeout(timer);
  };
  const receive = (request: Reading) => {
    if (!stopped && (binding || verify !== NEVER)) {
      inbox.push(request);
      run();
    }
  };
  const drain = async (): Promise<void> => {
    if (pending) {
      await pending;
      return drain();
    }
  };
  return {
    ordinal: member.joinOrdinal,
    update: (next: RoomState["playback"], resolved: boolean) => {
      if (next.playbackRev === playback?.playbackRev && !resolved) {
        return;
      }
      refresh ||= resolved || playback?.currentItemId !== next.currentItemId;
      playback = next;
      generation += 1;
      if (reading && player) {
        const decision = decide(
          {
            playback: next,
            binding: refresh ? null : binding,
            clock,
            awaitingObservation: true,
          },
          [],
          player.capabilities,
          memory,
          now()
        );
        ({ memory } = decision);
      }
      if (next.status === "idle" && !memory && !pending) {
        cancel?.();
        return;
      }
      arm(Math.max(now() + stagger, retry));
    },
    drain,
    stop: () => {
      controller.abort();
      scope?.close();
      cancel?.();
    },
  };
};

export const createSpotifyFollower = <Handle>(options: Options<Handle>) => {
  const connect = spotifyScopes(options.db, options.access, options.now);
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
        loops.get(member.id) ?? listener(options, jamId, member, connect);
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
