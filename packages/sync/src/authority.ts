// allow: SIZE_OK — single room state machine, including boot and delayed timer transitions.
import { projectFollow } from "./follower";
import type { PlaybackState } from "./playback";
import { pauseAt, resumeAt, seekTo } from "./playback";
import type { Member, ServerEvent, TransportCommand } from "./protocol";
import type { Item, QueueState } from "./queue";
import { add, advance, move, remove } from "./queue";

const GRACE_MS = 120_000;
const OBSERVATION_MS = 60_000;

export interface RoomMember extends Omit<Member, "online" | "role"> {
  // When offline: disconnect time, extended through a valid Spotify observation.
  readonly activeUntilMs: number;
  readonly joinOrdinal: number;
  readonly openStreams: number;
}

export interface RoomState {
  readonly epoch: string;
  readonly hostMemberId: string | null;
  readonly jamId: string;
  readonly lastDepartureMs?: number;
  readonly members: readonly RoomMember[];
  readonly playback: PlaybackState;
  readonly queue: QueueState;
  readonly receipts: ReadonlyMap<
    string,
    Readonly<{ memberId: string; event: ServerEvent }>
  >;
  readonly seq: number;
}

// Rehydration starts a new retry window only for a new runtime incarnation.
export const startEpoch = (room: RoomState, epoch: string): RoomState =>
  room.epoch === epoch ? room : { ...room, epoch, receipts: new Map() };

type Transport = Readonly<{
  expect?: TransportCommand["expect"];
}> &
  (
    | Pick<Extract<TransportCommand, { op: "seek" }>, "op" | "positionMs">
    | Pick<Exclude<TransportCommand, { op: "seek" }>, "op">
  );
export type Command = Pick<TransportCommand, "jamId" | "commandId"> &
  Readonly<{ memberId: string }> &
  (
    | Transport
    | Readonly<{ op: "leave" }>
    | Readonly<{ op: "add"; qv: number; item: Item }>
    | Readonly<{ op: "remove"; qv: number; itemId: string }>
    | Readonly<{
        op: "move";
        qv: number;
        itemId: string;
        beforeId: string | null;
      }>
  );
export interface PresenceChange {
  readonly memberId: string;
  readonly op: "presence";
  readonly openStreams: number;
  readonly serverObservedAtMs?: number;
  readonly sync?: Member["sync"];
}
export type TimerFired = Readonly<{ op: "timer"; fence: string }>;
export type Effect =
  | Readonly<{ type: "armTimer"; deadlineMs: number; fence: string }>
  | Readonly<{ type: "cancelTimer" | "persist" }>;
interface Turn {
  readonly effects: readonly Effect[];
  readonly events: readonly ServerEvent[];
  readonly state: RoomState;
}

const activeUntil = (member: RoomMember) =>
  member.openStreams > 0 ? Number.POSITIVE_INFINITY : member.activeUntilMs;

const elect = (members: readonly RoomMember[]) =>
  members
    .filter((m) => m.openStreams > 0)
    .sort((a, b) => a.joinOrdinal - b.joinOrdinal || (a.id < b.id ? -1 : 1))[0]
    ?.id ?? null;

const presence = (
  room: RoomState,
  change: PresenceChange,
  now: number
): RoomState => {
  const member = room.members.find((m) => m.id === change.memberId);
  if (!member) {
    return room;
  }
  const { openStreams, serverObservedAtMs } = change;
  const { follow, sync } = change.sync
    ? (projectFollow(member.follow, { sync: change.sync }) ?? member)
    : member;
  let { activeUntilMs } = member;
  if (member.openStreams > 0 && openStreams === 0) {
    activeUntilMs = Math.max(now, activeUntilMs);
  }
  if (member.provider === "spotify") {
    if (follow !== "on" || ["blocked", "needsDevice"].includes(sync)) {
      activeUntilMs = Math.min(now, activeUntilMs);
    } else if (
      serverObservedAtMs !== undefined &&
      serverObservedAtMs <= now &&
      now - serverObservedAtMs < OBSERVATION_MS
    ) {
      activeUntilMs = Math.max(
        activeUntilMs,
        serverObservedAtMs + OBSERVATION_MS
      );
    }
  }
  const updated = { ...member, openStreams, activeUntilMs, sync, follow };
  const hostMemberId =
    room.hostMemberId ?? (activeUntil(updated) > now ? updated.id : null);
  return {
    ...room,
    hostMemberId,
    members: room.members.map((m) => (m === member ? updated : m)),
  };
};

const leave = (room: RoomState, member: RoomMember, now: number): RoomState => {
  const members = room.members.filter((m) => m !== member);
  return {
    ...room,
    members,
    lastDepartureMs: Math.max(
      room.lastDepartureMs ?? Number.NEGATIVE_INFINITY,
      Math.min(now, activeUntil(member))
    ),
    hostMemberId:
      member.id === room.hostMemberId ? elect(members) : room.hostMemberId,
  };
};

const deadlines = (room: RoomState) => {
  const host = room.members.find((m) => m.id === room.hostMemberId);
  const transfer = host
    ? activeUntil(host) + GRACE_MS
    : Number.POSITIVE_INFINITY;
  const lastActive = room.members.reduce(
    (latest, m) => Math.max(latest, activeUntil(m)),
    room.lastDepartureMs ?? Number.NEGATIVE_INFINITY
  );
  const { playback } = room;
  if (playback.status !== "playing") {
    return {
      at: transfer,
      freeze: Number.POSITIVE_INFINITY,
      end: Number.POSITIVE_INFINITY,
    };
  }
  const end =
    playback.anchorServerTimeMs +
    (playback.canonicalDurationMs - playback.anchorPositionMs) / playback.rate;
  const freeze = lastActive + GRACE_MS;
  return { at: Math.min(end, transfer, freeze), freeze, end };
};

const revise = (room: RoomState, playback: PlaybackState): RoomState => ({
  ...room,
  playback: { ...playback, playbackRev: room.playback.playbackRev + 1 },
});

const promote = (room: RoomState, now: number): RoomState => {
  const result = advance(room.queue, room.queue.version);
  if (!result.ok) {
    throw new RangeError("Cannot advance an inconsistent room queue");
  }
  const { current, version: queueVersion } = result.state;
  const playbackRev = room.playback.playbackRev + 1;
  const playback: PlaybackState = current
    ? {
        status: room.playback.status === "paused" ? "paused" : "playing",
        currentItemId: current.id,
        canonicalDurationMs: current.canonicalDurationMs,
        anchorServerTimeMs: now,
        anchorPositionMs: 0,
        rate: 1,
        queueVersion,
        playbackRev,
      }
    : { status: "idle", currentItemId: null, queueVersion, playbackRev };
  return { ...room, playback, queue: result.state };
};

const drain = (room: RoomState, now: number) => {
  let state = room;
  if (
    !room.members.length &&
    room.lastDepartureMs === undefined &&
    room.playback.status === "playing"
  ) {
    state = { ...room, lastDepartureMs: room.playback.anchorServerTimeMs };
  }
  let due = deadlines(state);
  while (due.at <= now) {
    const { at, end, freeze } = due;
    if (at === end) {
      state = promote(state, at);
    } else if (at === freeze) {
      state = revise(
        { ...state, hostMemberId: null },
        pauseAt(state.playback, at)
      );
    } else {
      state = { ...state, hostMemberId: elect(state.members) };
    }
    due = deadlines(state);
  }
  return state;
};

const fence = (room: RoomState) => `${room.epoch}:${room.seq}`;
const schedule = (room: RoomState): Effect => {
  const { at: deadlineMs } = deadlines(room);
  return Number.isFinite(deadlineMs)
    ? { type: "armTimer", deadlineMs, fence: fence(room) }
    : { type: "cancelTimer" };
};

// Queue matches and bindings are recipient-specific and added by the publisher.
export const commit = (
  before: RoomState,
  after: RoomState,
  serverNowMs: number
): Turn => {
  const state = { ...after, seq: before.seq + 1 };
  const { jamId, epoch, seq, playback, hostMemberId, members } = state;
  const upsertMembers: Member[] = members.map(
    ({ joinOrdinal, openStreams, activeUntilMs, ...m }) => ({
      ...m,
      online: openStreams > 0,
      role: m.id === hostMemberId ? "host" : "member",
    })
  );
  const ids = new Set(members.map((m) => m.id));
  const removeMemberIds = before.members
    .map((m) => m.id)
    .filter((id) => !ids.has(id));
  const event: ServerEvent = {
    type: "commit",
    jamId,
    epoch,
    seq,
    serverNowMs,
    playback,
    hostMemberId,
    upsertMembers,
    removeMemberIds,
  };
  return {
    state,
    events: [event],
    effects: [{ type: "persist" }, schedule(state)],
  };
};

export const fastForward = (room: RoomState, now: number): Turn => {
  if (!Number.isFinite(now)) {
    throw new RangeError("Server time must be finite");
  }
  const state = drain(room, now);
  return state === room
    ? { state, events: [], effects: [schedule(state)] }
    : commit(room, state, now);
};

type Failure = "CONFLICT" | "FORBIDDEN" | "INVALID_STATE" | "EMPTY";
const transport = (
  room: RoomState,
  cmd: Transport,
  now: number
): RoomState | Failure => {
  const p = room.playback;
  if (
    cmd.expect?.playbackRev !== p.playbackRev ||
    cmd.expect.currentItemId !== p.currentItemId
  ) {
    return "CONFLICT";
  }
  switch (cmd.op) {
    case "play":
      if (p.status === "idle") {
        return room.queue.upcoming.length ? promote(room, now) : "EMPTY";
      }
      return revise(room, resumeAt(p, now));
    case "next":
      return p.status === "idle" ? "INVALID_STATE" : promote(room, now);
    case "pause":
      return p.status === "idle"
        ? "INVALID_STATE"
        : revise(room, pauseAt(p, now));
    case "seek":
      if (
        p.status === "idle" ||
        !(cmd.positionMs >= 0 && cmd.positionMs < p.canonicalDurationMs)
      ) {
        return "INVALID_STATE";
      }
      return revise(room, seekTo(p, cmd.positionMs, now));
    default:
      return cmd satisfies never;
  }
};

const patch = (
  room: RoomState,
  result: ReturnType<typeof add>
): RoomState | Failure => {
  if (!result.ok) {
    return result.code;
  }
  return {
    ...room,
    queue: result.state,
    playback: { ...room.playback, queueVersion: result.state.version },
  };
};

const apply = (
  room: RoomState,
  cmd: Command,
  now: number
): RoomState | Failure => {
  const member = room.members.find((m) => m.id === cmd.memberId);
  if (!member || room.jamId !== cmd.jamId) {
    return "FORBIDDEN";
  }
  if (cmd.op === "leave") {
    return leave(room, member, now);
  }
  if (cmd.op === "add") {
    return patch(
      room,
      add(room.queue, cmd.qv, { ...cmd.item, addedByMemberId: member.id })
    );
  }
  if (room.hostMemberId !== member.id) {
    return "FORBIDDEN";
  }
  switch (cmd.op) {
    case "move":
      return patch(room, move(room.queue, cmd.qv, cmd.itemId, cmd.beforeId));
    case "remove":
      return patch(room, remove(room.queue, cmd.qv, cmd.itemId));
    default:
      return transport(room, cmd, now);
  }
};

const failure = (jamId: string, code: Failure): ServerEvent => ({
  type: "error",
  jamId,
  code,
  message: code,
});

const commandTurn = (prior: Turn, cmd: Command, now: number): Turn => {
  const { state, events } = prior;
  const saved = state.receipts.get(cmd.commandId);
  if (saved) {
    const reply =
      saved.memberId === cmd.memberId && cmd.jamId === state.jamId
        ? saved.event
        : failure(state.jamId, "FORBIDDEN");
    return { ...prior, events: [...events, reply] };
  }
  const result = apply(state, cmd, now);
  const turn: Turn =
    typeof result === "string"
      ? { ...prior, events: [failure(state.jamId, result)] }
      : commit(state, result, now);
  const receipts = new Map(state.receipts);
  const [event] = turn.events;
  if (event) {
    receipts.set(cmd.commandId, { memberId: cmd.memberId, event });
  }
  return {
    ...turn,
    state: { ...turn.state, receipts },
    events: [...events, ...turn.events],
  };
};

export const reduce = (
  room: RoomState,
  input: Command | TimerFired | PresenceChange,
  now: number
): Turn => {
  const forward = fastForward(room, now);
  const { state, events } = forward;
  const prior = state === room ? { state, events, effects: [] } : forward;
  switch (input.op) {
    case "timer":
      return input.fence === fence(room) ? forward : prior;
    case "presence": {
      const updated = presence(state, input, now);
      if (updated === state) {
        return prior;
      }
      const turn = commit(state, updated, now);
      return { ...turn, events: [...events, ...turn.events] };
    }
    default:
      return commandTurn(prior, input, now);
  }
};
