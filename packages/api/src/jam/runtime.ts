import { ORPCError } from "@orpc/server";
import type { Database } from "@unisson/db";
import type { RoomState } from "@unisson/sync/authority";
import { commit, fastForward, reduce } from "@unisson/sync/authority";
import { projectFollow } from "@unisson/sync/follower";
import type {
  Member,
  SyncReport,
  TransportCommand,
} from "@unisson/sync/protocol";
import { endJam, getJam, leaveJam, regenerateInvite } from "./jam-store";
import { loadRoom, persistRoom, playingRooms } from "./room-store";
import { createStreams } from "./room-streams";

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

export const createJamRuntime = <Handle>({
  db,
  clock,
  scheduler,
  onPlayback = () => undefined,
  onAdvance = () => undefined,
}: Options<Handle>) => {
  const rooms = new Map<string, Room>();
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
  const now = () => Math.floor(clock.now());

  const install = (room: Room, { state, effects }: Turn): void => {
    const { jamId } = state;
    room.state = state;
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
    mode: "normal" | "boot" | "stored" = "normal"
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
    install(room, turn);
    if (mode !== "stored" && before.queue.version !== state.queue.version) {
      onAdvance(jamId);
    }
    if (state.seq !== before.seq || mode === "boot") {
      onPlayback(state);
    }
    // Replayed receipts are replies, never new broadcasts. A due deadline
    // followed by a command must still reach each stream in sequence.
    await events.reduce(async (previous, event) => {
      await previous;
      if (event.type === "commit" && event.seq > before.seq) {
        await room.streams.publish(event);
      }
    }, Promise.resolve());
  };

  const ready = async (jamId: string) => {
    const existing = rooms.get(jamId);
    if (existing) {
      await apply(existing, fastForward(existing.state, now()));
      return existing;
    }
    const state = await loadRoom(db, jamId, now());
    const room: Room = { state, streams: createStreams(db, jamId) };
    await apply(room, fastForward(state, now()), "boot");
    rooms.set(jamId, room);
    return room;
  };

  const rehydrate = async () => {
    const active = await playingRooms(db);
    await Promise.all(active.map(({ id }) => run(id, () => ready(id))));
  };

  // DB-backed permission checks must see the same election as transport.
  const afterDeadlines = <T>(
    jamId: string,
    work: (room: Room | undefined) => Promise<T>
  ) =>
    run(jamId, async () => {
      const room = rooms.get(jamId);
      if (room) {
        await apply(room, fastForward(room.state, now()));
      }
      return work(room);
    });

  // HTTP catalogue work stays outside the executor. Only admission and
  // publication share the critical section with natural playback boundaries.
  const mutate = <T>(jamId: string, write: () => Promise<T>) =>
    afterDeadlines(jamId, async (room) => {
      const result = await write();
      if (room) {
        const fresh = await loadRoom(db, jamId, now(), room.state);
        await apply(room, commit(room.state, fresh, now()), "stored");
      }
      return result;
    });

  const onMatchesResolved = (jamId: string, trackId: string) =>
    run(jamId, async () => {
      const room = rooms.get(jamId);
      if (!room) {
        return;
      }
      await apply(room, fastForward(room.state, now()));
      const fresh = await loadRoom(db, jamId, now(), room.state);
      if (
        [fresh.queue.current, ...fresh.queue.upcoming].some(
          (item) => item?.trackId === trackId
        )
      ) {
        await apply(room, commit(room.state, fresh, now()), "stored");
      }
    });

  const memberRoom = async (
    jamId: string,
    userId: string,
    signal?: AbortSignal
  ) => {
    const { member, status } = await getJam(db, userId, jamId);
    signal?.throwIfAborted();
    if (status !== "active") {
      throw new ORPCError("FORBIDDEN");
    }
    const room = await ready(jamId);
    const current = room.state.members.find((m) => m.id === member.id);
    if (!current) {
      throw new ORPCError("FORBIDDEN");
    }
    return { room, member: current };
  };

  const command = (
    userId: string,
    sessionId: string,
    input: TransportCommand
  ) =>
    run(input.jamId, async () => {
      const { room, member } = await memberRoom(input.jamId, userId);
      room.streams.authorize(member.id, sessionId, input.leaseId);
      const request =
        input.op === "seek"
          ? { ...input, positionMs: Math.floor(input.positionMs) }
          : input;
      const turn = reduce(
        room.state,
        { ...request, memberId: member.id },
        now()
      );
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
      if (!rooms.has(jamId)) {
        return leaveJam(db, userId, jamId);
      }
      const { room, member } = await memberRoom(jamId, userId);
      await apply(
        room,
        reduce(
          room.state,
          {
            op: "leave",
            jamId,
            memberId: member.id,
            commandId: crypto.randomUUID(),
          },
          now()
        )
      );
      return { hostMemberId: room.state.hostMemberId };
    });

  const end = (jamId: string, userId: string) =>
    afterDeadlines(jamId, async (room) => {
      const result = await endJam(db, userId, jamId);
      room?.cancel?.();
      rooms.delete(jamId);
      room?.streams.closeAll();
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
    signal?: AbortSignal
  ) =>
    run(jamId, async () => {
      signal?.throwIfAborted();
      const { room, member } = await memberRoom(jamId, userId, signal);
      return room.streams.open(
        member.id,
        userId,
        sessionId,
        signal,
        (pending, admit) => connect(room, member.id, userId, pending, admit),
        (release) => disconnect(room, member.id, release)
      );
    });

  const revokeSession = async (sessionId: string) => {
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
      const { room, member } = await memberRoom(jamId, userId);
      if (report) {
        room.streams.authorize(
          member.id,
          report.sessionId,
          report.input.leaseId
        );
      }
      const decision = projectFollow(
        member.follow,
        report?.input ?? { rejoin: true }
      );
      if (!decision) {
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
      await apply(room, commit(room.state, { ...room.state, members }, now()));
    });

  const observeSpotify = (
    jamId: string,
    memberId: string,
    serverObservedAtMs: number,
    sync: Member["sync"]
  ) =>
    run(jamId, async () => {
      const room = await ready(jamId);
      const member = room.state.members.find((m) => m.id === memberId);
      if (member?.provider === "spotify" && member.follow === "on") {
        await apply(
          room,
          reduce(
            room.state,
            {
              op: "presence",
              memberId,
              openStreams: member.openStreams,
              serverObservedAtMs,
              sync,
            },
            now()
          )
        );
      }
    });

  return {
    command,
    end,
    get: (jamId: string, userId: string) =>
      afterDeadlines(jamId, () => getJam(db, userId, jamId)),
    regenerateInvite: (jamId: string, userId: string) =>
      afterDeadlines(jamId, () => regenerateInvite(db, userId, jamId)),
    leave,
    mutate,
    onMatchesResolved,
    rehydrate,
    now: () => clock.now(),
    subscribe: (
      jamId: string,
      userId: string,
      sessionId: string,
      signal?: AbortSignal
    ) =>
      sessionTurn(sessionId, () => subscribe(jamId, userId, sessionId, signal)),
    revokeSession: (sessionId: string) =>
      sessionTurn(sessionId, () => revokeSession(sessionId)),
    observeSpotify,
    report: (userId: string, sessionId: string, input: SyncReport) =>
      telemetry(userId, input.jamId, { sessionId, input }),
    rejoin: (userId: string, jamId: string) => telemetry(userId, jamId),
  };
};

export type JamRuntime = ReturnType<typeof createJamRuntime>;
