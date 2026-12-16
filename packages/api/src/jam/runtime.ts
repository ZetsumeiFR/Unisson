import { ORPCError } from "@orpc/server";
import type { Database } from "@unisson/db";
import type { RoomState } from "@unisson/sync/authority";
import {
  commit,
  fastForward,
  reduce,
  startEpoch,
  timelineMs,
} from "@unisson/sync/authority";
import { electHost } from "@unisson/sync/election";
import { projectFollow } from "@unisson/sync/follower";
import type {
  Member,
  SyncReport,
  TransportCommand,
} from "@unisson/sync/protocol";
import { MeasuredMs } from "@unisson/sync/protocol";
import type { SpotifyAccess } from "../providers/spotify-request";
import {
  createJam,
  endJam,
  getJam,
  joinJam,
  latestYouTubeJam,
  liveMemberships,
  lockMemberships,
  regenerateInvite,
} from "./jam-store";
import { createPlaybackStreams } from "./playback-streams";
import { activeRooms, loadRoom, persistRoom } from "./room-store";
import { createStreams } from "./room-streams";
import type { SpotifyReport } from "./spotify-follower";
import { createSpotifyFollower } from "./spotify-follower";
import type { Tx } from "./track-identity";

type Turn = ReturnType<typeof reduce>;
interface Options<Handle> {
  clock: { now: () => number };
  db: Database;
  onAdvance?: (jamId: string) => void;
  onPlayback?: (state: RoomState) => void;
  scheduler: {
    setTimeout: (run: () => void, delay: number) => Handle;
    clearTimeout: (handle: Handle) => void;
  };
}

const createExecutor = () => {
  const tails = new Map<string, Promise<void>>();
  return async <T>(id: string, work: () => Promise<T>) => {
    const previous = tails.get(id);
    const next = Promise.withResolvers<void>();
    tails.set(id, next.promise);
    try {
      await previous;
      return await work();
    } finally {
      next.resolve();
      if (tails.get(id) === next.promise) {
        tails.delete(id);
      }
    }
  };
};

interface Room {
  cancel?: () => void;
  state: RoomState;
  streams: ReturnType<typeof createStreams>;
}

interface Departure {
  room: Room;
  turn: Turn;
  youtube: boolean;
}

export interface MutationAccess {
  hostOnly: boolean;
  userId: string;
}

const requireAccess = (
  memberId: string,
  hostOnly: boolean,
  state: RoomState
) => {
  const member = state.members.find((m) => m.id === memberId);
  if (!member || (hostOnly && memberId !== state.hostMemberId)) {
    throw new ORPCError("FORBIDDEN");
  }
  return member;
};

const authorizeEdit = async (
  tx: Tx,
  access: MutationAccess | null,
  before: RoomState,
  projected: RoomState
) => {
  if (!access) {
    return;
  }
  const detail = await getJam(tx, access.userId, before.jamId);
  if (detail.hostMemberId !== before.hostMemberId) {
    throw new ORPCError("CONFLICT");
  }
  return requireAccess(detail.member.id, access.hostOnly, projected);
};

const youtubeMembershipChanged = (
  members: RoomState["members"],
  joining?: string,
  editor?: RoomState["members"][number]
) => {
  const memberId = joining ?? editor?.id;
  const member = members.find((m) => m.id === memberId);
  return (
    (editor?.provider === "youtube_music") !==
    (member?.provider === "youtube_music")
  );
};

const departure = (state: RoomState, memberId: string, at: number) =>
  reduce(
    state,
    {
      op: "leave",
      jamId: state.jamId,
      memberId,
      commandId: crypto.randomUUID(),
    },
    at
  );

export const createJamRuntime = <Handle>({
  db,
  clock,
  scheduler,
  onPlayback = () => undefined,
  onAdvance = () => undefined,
}: Options<Handle>) => {
  const rooms = new Map<string, Room>();
  const connections = new Map<string, AbortController>();
  let spotify: ReturnType<typeof createSpotifyFollower<Handle>> | undefined;
  const serialize = createExecutor();
  const run = <T>(jamId: string, work: () => Promise<T>) =>
    serialize(jamId, () => {
      const room = rooms.get(jamId);
      if (room) {
        const counts = room.streams.presence();
        room.state = {
          ...room.state,
          members: room.state.members.map((member) => ({
            ...member,
            openStreams: counts.get(member.id) ?? 0,
          })),
        };
      }
      return work();
    });
  // Session deletion must also close streams still awaiting their first DB read.
  const sessionTurn = createExecutor();
  const now = () => timelineMs(Math.floor(clock.now()));

  const install = (room: Room, { state, effects }: Turn): void => {
    const { jamId } = state;
    room.state = state;
    spotify?.update(state);
    for (const effect of effects) {
      if (effect.type === "persist") {
        continue;
      }
      room.cancel?.();
      room.cancel = undefined;
      if (effect.type === "armTimer") {
        const { fence, deadlineMs } = effect;
        const timer = scheduler.setTimeout(
          () => {
            run(jamId, async () => {
              if (rooms.get(jamId) === room && room.state.seq === state.seq) {
                await apply(
                  room,
                  reduce(room.state, { op: "timer", fence }, now())
                );
              }
            }).catch((error) =>
              console.error("Jam timer failed", jamId, error)
            );
          },
          Math.max(0, deadlineMs - now())
        );
        room.cancel = () => scheduler.clearTimeout(timer);
      }
    }
  };

  const applyPresence = (room: Room, turn: Turn) => {
    install(room, turn);
    for (const event of turn.events) {
      if (event.type === "commit") {
        room.streams.publishPresence(event);
      }
    }
    onPlayback(turn.state);
  };

  const apply = async (
    room: Room,
    turn: Turn,
    mode: "normal" | "boot" | "stored" = "normal",
    leavingUserId?: string
  ) => {
    const before = room.state;
    const { state, effects, events } = turn;
    const { jamId } = state;
    if (
      mode === "boot" ||
      (mode === "normal" && effects.some((effect) => effect.type === "persist"))
    ) {
      await persistRoom(db, before, state);
    }
    if (leavingUserId) {
      playback.removed(jamId, leavingUserId);
    }
    install(room, turn);
    if (
      (mode === "boot" &&
        state.members.some((m) => m.provider === "youtube_music")) ||
      (mode !== "stored" && before.queue.version !== state.queue.version)
    ) {
      onAdvance(jamId);
    }
    if (state.seq !== before.seq || mode === "boot") {
      onPlayback(state);
    }
    // Only the persisted state can be broadcast, never a replayed receipt
    // or an intermediate state of a multi-boundary transition.
    const event = events.find(
      (e) => e.type === "commit" && e.seq === state.seq
    );
    if (event?.type === "commit" && state.seq > before.seq) {
      await room.streams.publish(event);
    }
  };

  const roomFor = async (
    jamId: string,
    at: number,
    source: Database | Tx = db
  ): Promise<Room> =>
    rooms.get(jamId) ?? {
      state: await loadRoom(source, jamId, at),
      streams: createStreams(db, jamId),
    };

  const create = (userId: string, name: string) => {
    const id = crypto.randomUUID();
    return run(id, async () => {
      const at = now();
      const { state, inviteCode, hostMemberId } = await db.transaction(
        async (tx) => {
          const created = await createJam(tx, id, userId, name);
          const initial = await loadRoom(tx, id, at);
          const elected = electHost(
            { ...initial, arrivalId: created.creatorId },
            at
          );
          if (!elected.hostMemberId) {
            throw new Error("Missing creator election");
          }
          const electedState = {
            ...initial,
            members: elected.members,
            hostMemberId: elected.hostMemberId,
          };
          await persistRoom(tx, initial, electedState);
          return {
            state: electedState,
            inviteCode: created.inviteCode,
            hostMemberId: elected.hostMemberId,
          };
        }
      );
      const room = { state, streams: createStreams(db, id) };
      rooms.set(id, room);
      install(room, fastForward(state, at));
      if (state.members.some((m) => m.provider === "youtube_music")) {
        playback.changed(userId, id);
      }
      onPlayback(state);
      return { id, name, inviteCode, hostMemberId };
    });
  };

  const rehydrate = async () => {
    const active = await activeRooms(db);
    await Promise.all(
      active.map(({ id }) =>
        run(id, async () => {
          const at = now();
          const room = await roomFor(id, at);
          if (rooms.has(id)) {
            await apply(room, fastForward(room.state, at));
            return;
          }
          const state = startEpoch(room.state, crypto.randomUUID());
          await apply(room, fastForward(state, at), "boot");
          rooms.set(id, room);
        })
      )
    );
  };

  // Hold the DB projection and the proposed election until the edit itself
  // succeeds. A rejected edit rolls back even an overdue deadline.
  const mutate = <T>(
    jamId: string,
    write: (tx: Tx) => Promise<T>,
    access: MutationAccess | null,
    arrival?: { userId: string; memberId: (result: T) => string }
  ) =>
    run(jamId, async () => {
      const at = now();
      const room = await roomFor(jamId, at);
      const before = room.state;
      const forward = fastForward(before, at);
      const userId = arrival?.userId ?? access?.userId;
      const change = await db.transaction(async (tx) => {
        const editor = await authorizeEdit(tx, access, before, forward.state);
        if (forward.state !== before) {
          await persistRoom(tx, before, forward.state);
        }
        const result = await write(tx);
        const fresh = await loadRoom(tx, jamId, at, forward.state);
        const id = arrival?.memberId(result);
        const joining =
          id && !before.members.some((m) => m.id === id) ? id : undefined;
        const turn = commit(before, fresh, at, joining);
        if (turn.state.hostMemberId !== fresh.hostMemberId) {
          await persistRoom(tx, fresh, turn.state);
        }
        const changed = youtubeMembershipChanged(
          fresh.members,
          joining,
          editor
        );
        const selected =
          changed && userId ? await latestYouTubeJam(tx, userId) : undefined;
        return { turn, result, selected };
      });
      rooms.set(jamId, room);
      const { turn, result } = change;
      if (userId && change.selected !== undefined) {
        playback.changed(userId, change.selected);
      }
      // Before the first stream or transport turn, roster and queue changes
      // are part of the initial snapshot, not buffered history.
      if (
        before.seq === 0 &&
        forward.state === before &&
        before.hostMemberId === turn.state.hostMemberId
      ) {
        install(room, fastForward({ ...turn.state, seq: 0 }, at));
      } else {
        await apply(room, turn, "stored");
      }
      if (forward.state.queue.version !== before.queue.version) {
        onAdvance(jamId);
      }
      return { result, hostMemberId: turn.state.hostMemberId };
    });

  const join = async (
    jamId: string,
    userId: string,
    code: string,
    provider?: Parameters<typeof joinJam>[3]
  ) => {
    const { result, hostMemberId } = await mutate(
      jamId,
      (tx) => joinJam(tx, userId, code, provider),
      null,
      { userId, memberId: (m) => m.id }
    );
    return {
      ...result,
      role:
        result.id === hostMemberId ? ("host" as const) : ("member" as const),
    };
  };

  const onMatchesResolved = (jamId: string, trackId: string) =>
    run(jamId, async () => {
      const room = rooms.get(jamId);
      if (!room) {
        return;
      }
      const at = now();
      await apply(room, fastForward(room.state, at));
      const fresh = await loadRoom(db, jamId, at, room.state);
      if (
        [fresh.queue.current, ...fresh.queue.upcoming].some(
          (item) => item?.trackId === trackId
        )
      ) {
        await apply(room, commit(room.state, fresh, at), "stored");
        if (fresh.queue.current?.trackId === trackId) {
          spotify?.update(room.state, true);
        }
      }
    });

  const memberRoom = async (
    jamId: string,
    userId: string,
    options: {
      signal?: AbortSignal;
      hostOnly?: boolean;
      sessionId?: string;
      leaseId?: string;
      commandId?: string;
    } = {}
  ) => {
    const at = now();
    const { member, status, hostMemberId } = await getJam(db, userId, jamId);
    options.signal?.throwIfAborted();
    if (status !== "active") {
      throw new ORPCError("NOT_FOUND");
    }
    const room = await roomFor(jamId, at);
    options.signal?.throwIfAborted();
    if (options.sessionId) {
      room.streams.authorize(member.id, options.sessionId, options.leaseId);
    }
    // Preview the turn with the durable incumbent, without installing an
    // epoch, arming timers, writing receipts or publishing on denial.
    const forward = fastForward({ ...room.state, hostMemberId }, at);
    const current = requireAccess(
      member.id,
      options.hostOnly === true,
      forward.state
    );
    const receipt =
      options.commandId && room.state.receipts.get(options.commandId);
    if (receipt && receipt.memberId !== current.id) {
      throw new ORPCError("FORBIDDEN");
    }
    await apply(room, forward);
    rooms.set(jamId, room);
    return { room, member: current, at };
  };

  const command = (
    userId: string,
    sessionId: string,
    input: TransportCommand
  ) =>
    run(input.jamId, async () => {
      const { room, member, at } = await memberRoom(input.jamId, userId, {
        hostOnly: true,
        sessionId,
        leaseId: input.leaseId,
        commandId: input.commandId,
      });
      const request =
        input.op === "seek"
          ? { ...input, positionMs: Math.floor(input.positionMs) }
          : input;
      const turn = reduce(room.state, { ...request, memberId: member.id }, at);
      await apply(room, turn);
      const reply = turn.events.at(-1);
      if (!reply) {
        throw new Error("Missing command receipt");
      }
      if (reply.type === "error") {
        throw new ORPCError(reply.code, {
          status: reply.code === "FORBIDDEN" ? 403 : 409,
        });
      }
      return reply;
    });

  const leave = (jamId: string, userId: string) =>
    run(jamId, async () => {
      const { room, member, at } = await memberRoom(jamId, userId);
      await apply(
        room,
        departure(room.state, member.id, at),
        "normal",
        member.provider === "youtube_music" ? userId : undefined
      );
      return { hostMemberId: room.state.hostMemberId };
    });

  const end = (jamId: string, userId: string) =>
    run(jamId, async () => {
      const { room } = await memberRoom(jamId, userId, { hostOnly: true });
      const result = await endJam(db, userId, jamId);
      playback.removed(jamId);
      room.cancel?.();
      rooms.delete(jamId);
      spotify?.end(jamId);
      room.streams.closeAll();
      return result;
    });

  const connect = (
    room: Room,
    memberId: string,
    userId: string,
    signal: AbortSignal,
    admit: (seq: number) => void
  ) =>
    run(room.state.jamId, async () => {
      signal.throwIfAborted();
      const at = now();
      await apply(room, fastForward(room.state, at));
      const before = room.state;
      const member = before.members.find((m) => m.id === memberId);
      if (!member || rooms.get(before.jamId) !== room) {
        throw new ORPCError("FORBIDDEN");
      }
      const initial = await room.streams.view(userId);
      signal.throwIfAborted();
      const turn = reduce(
        before,
        {
          op: "presence",
          memberId,
          openStreams: member.openStreams + 1,
        },
        at
      );
      const event = turn.events.at(-1);
      if (event?.type !== "commit") {
        throw new Error("Missing membership event");
      }
      // Stream counts are memory-only. Only a host election needs a write.
      if (turn.state.hostMemberId !== before.hostMemberId) {
        await persistRoom(db, before, turn.state, signal);
        // Cancellation may also arrive while PostgreSQL acknowledges COMMIT.
        if (signal.aborted) {
          await persistRoom(db, turn.state, before);
          signal.throwIfAborted();
        }
      }
      // No await between the last cancellation check, registration and fan-out.
      admit(event.seq);
      applyPresence(room, turn);
      return { event, initial };
    });

  const disconnect = (
    room: Room,
    memberId: string,
    release: () => boolean,
    at = now()
  ) =>
    run(room.state.jamId, async () => {
      const { jamId } = room.state;
      if (rooms.get(jamId) !== room) {
        release();
        return;
      }
      await apply(room, fastForward(room.state, at));
      const current = room.state.members.find((m) => m.id === memberId);
      if (release() && current) {
        applyPresence(
          room,
          reduce(
            room.state,
            {
              op: "presence",
              memberId,
              openStreams: room.streams.presence().get(memberId) ?? 0,
            },
            at
          )
        );
      }
    });

  const subscribe = (
    jamId: string,
    userId: string,
    sessionId: string,
    signal?: AbortSignal,
    lostRooms?: Set<string>,
    resume?: string | null
  ) =>
    run(jamId, async () => {
      signal?.throwIfAborted();
      const { room, member } = await memberRoom(jamId, userId, { signal });
      return room.streams.open(
        member.id,
        userId,
        sessionId,
        signal,
        (pending, admit) => connect(room, member.id, userId, pending, admit),
        (release) => disconnect(room, member.id, release),
        lostRooms,
        resume
      );
    });

  const playback = createPlaybackStreams(db, now, subscribe);

  const revokeSession = async (sessionId: string) => {
    playback.revoke(sessionId);
    await Promise.all(
      Array.from(rooms.values(), (room) => room.streams.revoke(sessionId))
    );
  };

  const telemetry = (
    userId: string,
    jamId: string,
    report?: { sessionId: string; input: SyncReport }
  ) =>
    run(jamId, async () => {
      if (report && report.input.observedAtMs > now()) {
        throw new ORPCError("BAD_REQUEST");
      }
      const { room, member, at } = await memberRoom(jamId, userId, {
        sessionId: report?.sessionId,
        leaseId: report?.input.leaseId,
      });
      const decision = projectFollow(
        member.follow,
        report?.input ?? { rejoin: true }
      );
      if (!decision) {
        if (
          !report &&
          member.provider === "spotify" &&
          (member.sync === "needsDevice" ||
            member.syncReason === "SPOTIFY_TOKEN_INVALID")
        ) {
          spotify?.update(room.state, false, member.id);
        }
        return;
      }
      const updated: typeof member = {
        ...member,
        ...decision,
        syncReason: null,
      };
      const members = room.state.members.map((m) =>
        m === member ? updated : m
      );
      await apply(room, commit(room.state, { ...room.state, members }, at));
    });

  const observeSpotify = (
    jamId: string,
    memberId: string,
    serverObservedAtMs: number | undefined,
    sync: Member["sync"],
    syncReason: Member["syncReason"] = null,
    current: () => boolean = () => true
  ) =>
    run(jamId, async () => {
      if (!current()) {
        return;
      }
      const at = now();
      const measured = MeasuredMs.optional().parse(serverObservedAtMs);
      if (measured !== undefined && measured > at) {
        throw new ORPCError("BAD_REQUEST");
      }
      const room = await roomFor(jamId, at);
      const member = room.state.members.find((m) => m.id === memberId);
      if (member?.provider === "spotify" && member.follow === "on") {
        await apply(room, fastForward(room.state, at));
        if (!current()) {
          return;
        }
        rooms.set(jamId, room);
        await apply(
          room,
          reduce(
            room.state,
            {
              op: "presence",
              memberId,
              openStreams: member.openStreams,
              serverObservedAtMs: measured,
              sync,
              syncReason,
            },
            at
          )
        );
      }
    });

  const spotifyConnection = (userId: string, linked: boolean) => {
    connections.get(userId)?.abort(new ORPCError("CONFLICT"));
    connections.delete(userId);
    spotify?.connection(userId, linked);
  };

  // One turn across several rooms, always taken in the same order so that two
  // of them never wait on each other.
  const hold = <T>(
    jamIds: readonly string[],
    work: () => Promise<T>
  ): Promise<T> => {
    const [jamId, ...rest] = jamIds;
    return jamId === undefined ? work() : run(jamId, () => hold(rest, work));
  };

  // Each room is written under its own savepoint and one connection carries
  // them all, so they go one after the other.
  const depart = async (
    tx: Tx,
    seats: Awaited<ReturnType<typeof lockMemberships>>,
    at: number
  ): Promise<Departure[]> => {
    const [seat, ...rest] = seats;
    if (!seat) {
      return [];
    }
    const room = await roomFor(seat.jamId, at, tx);
    const turn = departure(room.state, seat.memberId, at);
    await persistRoom(tx, room.state, turn.state);
    const youtube = seat.provider === "youtube_music";
    return [{ room, turn, youtube }, ...(await depart(tx, rest, at))];
  };

  // The member leaves every live jam inside the transaction that runs `write`:
  // a failure anywhere keeps each seat and each host. Rooms hear of the
  // departures only once that transaction has committed.
  const leaveAll = async <T>(
    userId: string,
    write: (tx: Tx) => Promise<T>,
    attempts = 3
  ): Promise<T> => {
    const listed = await liveMemberships(db, userId);
    const held = listed.map(({ jamId }) => jamId).sort();
    const settled = await hold(held, async () => {
      const at = now();
      const stored = await db.transaction(async (tx) => {
        const seats = await lockMemberships(tx, userId);
        if (seats.some(({ jamId }) => !held.includes(jamId))) {
          return;
        }
        const departures = await depart(tx, seats, at);
        return { departures, result: await write(tx) };
      });
      if (!stored) {
        return;
      }
      await Promise.all(
        stored.departures.map(async ({ room, turn, youtube }) => {
          const { jamId } = turn.state;
          const advanced =
            turn.state.queue.version !== room.state.queue.version;
          rooms.set(jamId, room);
          try {
            await apply(room, turn, "stored", youtube ? userId : undefined);
            if (advanced) {
              onAdvance(jamId);
            }
          } catch (error) {
            console.error("Jam departure failed", jamId, error);
          }
        })
      );
      return { result: stored.result };
    });
    if (settled) {
      return settled.result;
    }
    // The user entered another jam after these rooms were taken.
    if (attempts <= 1) {
      throw new ORPCError("CONFLICT");
    }
    return leaveAll(userId, write, attempts - 1);
  };

  return {
    spotifyOperation: (userId: string) => {
      const current = connections.get(userId) ?? new AbortController();
      connections.set(userId, current);
      return { signal: current.signal, renewal: spotify?.renewal(userId) };
    },
    spotifyConnection,
    leaveAll,
    startSpotify: (
      access: SpotifyAccess,
      onReport?: (report: SpotifyReport) => void
    ) => {
      if (spotify) {
        throw new Error("Spotify follower already started");
      }
      spotify = createSpotifyFollower({
        db,
        scheduler,
        access,
        now,
        publish: async (report, current) => {
          const { jamId, memberId, measured, sync, reason } = report;
          await observeSpotify(
            jamId,
            memberId,
            measured,
            sync,
            reason,
            current
          );
          onReport?.(report);
        },
      });
      for (const room of rooms.values()) {
        spotify.update(room.state);
      }
      return spotify.drain;
    },
    command,
    create,
    join,
    end,
    get: (jamId: string, userId: string) =>
      run(jamId, async () => {
        const detail = await getJam(db, userId, jamId);
        if (detail.status !== "active") {
          return detail;
        }
        const at = now();
        const room = await roomFor(jamId, at);
        const forward = fastForward(room.state, at);
        await apply(room, forward);
        rooms.set(jamId, room);
        return forward.events.length ? getJam(db, userId, jamId) : detail;
      }),
    regenerateInvite: (jamId: string, userId: string) =>
      run(jamId, async () => {
        await memberRoom(jamId, userId, { hostOnly: true });
        return regenerateInvite(db, userId, jamId);
      }),
    leave,
    mutate: async <T>(
      jamId: string,
      access: MutationAccess,
      write: (tx: Tx) => Promise<T>
    ) => (await mutate(jamId, write, access)).result,
    onMatchesResolved,
    rehydrate,
    now,
    youtubeChanged: playback.changed,
    subscribePlayback: (
      userId: string,
      sessionId: string,
      signal?: AbortSignal
    ) =>
      sessionTurn(sessionId, async () =>
        playback.open(userId, sessionId, signal)
      ),
    subscribe: (
      jamId: string,
      userId: string,
      sessionId: string,
      signal?: AbortSignal,
      lostRooms?: Set<string>,
      resume?: string | null
    ) =>
      sessionTurn(sessionId, () =>
        subscribe(jamId, userId, sessionId, signal, lostRooms, resume)
      ),
    revokeSession: (sessionId: string) =>
      sessionTurn(sessionId, () => revokeSession(sessionId)),
    observeSpotify,
    report: (userId: string, sessionId: string, input: SyncReport) =>
      telemetry(userId, input.jamId, { sessionId, input }),
    rejoin: (userId: string, jamId: string) => telemetry(userId, jamId),
  };
};

export type JamRuntime = ReturnType<typeof createJamRuntime>;
