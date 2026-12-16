import type { RoomMember, RoomState } from "./authority";

const GRACE_MS = 120_000;
const NEVER = Number.POSITIVE_INFINITY;

type ElectionSnapshot = Pick<
  RoomState,
  "hostMemberId" | "members" | "lastDepartureMs"
> & {
  readonly playback: Pick<RoomState["playback"], "status">;
  readonly arrivalId?: string;
};

// activeUntilMs is the last disconnect or the end of a validated Spotify
// observation. An admitted viewer counts even when another tab owns playback.
export const activeUntil = (member: RoomMember) =>
  member.openStreams > 0 ? NEVER : member.activeUntilMs;

const priority = (a: RoomMember, b: RoomMember) =>
  a.joinOrdinal - b.joinOrdinal || (a.id < b.id ? -1 : 1);

export const electHost = (snapshot: ElectionSnapshot, nowMs: number) => {
  const { members, hostMemberId, arrivalId, playback, lastDepartureMs } =
    snapshot;
  const incumbent = members.find((member) => member.id === hostMemberId);
  const retained = incumbent && activeUntil(incumbent) + GRACE_MS > nowMs;
  const vacant =
    hostMemberId === null &&
    playback.status === "idle" &&
    members.length === 1 &&
    members[0]?.id === arrivalId;
  let host = retained ? incumbent : undefined;
  if (!host) {
    const active = members.filter((m) => activeUntil(m) > nowMs).sort(priority);
    host = active.find((m) => m.openStreams > 0) ?? active[0];
  }
  // The initial creator and the first arrival in an empty idle room get
  // one grace window. A reload or provider edit is not a new arrival.
  const grant = !host && vacant;
  if (grant) {
    [host] = members;
  }
  const until = host ? activeUntil(host) : NEVER;
  const deadlineMs = (grant ? nowMs : until) + GRACE_MS;
  const lastActive = members.reduce(
    (latest, m) => Math.max(latest, activeUntil(m)),
    lastDepartureMs ?? Number.NEGATIVE_INFINITY
  );
  return {
    hostMemberId: host?.id ?? null,
    deadlineMs,
    freezeAtMs: playback.status === "playing" ? lastActive + GRACE_MS : NEVER,
    members: grant
      ? members.map((m) => ({ ...m, activeUntilMs: nowMs }))
      : members,
  };
};
