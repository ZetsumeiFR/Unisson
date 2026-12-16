import { expect, test } from "bun:test";
import type { RoomMember } from "./authority";
import { electHost } from "./election";

const now = 200_000;
const never = Number.POSITIVE_INFINITY;
// Expected outcomes are explicit, not computed with the production grace rule.
const cases = [
  { kind: "absent", streams: 0, until: -never, expires: 0 },
  { kind: "offline", streams: 0, until: 79_999, expires: 199_999 },
  { kind: "boundary", streams: 0, until: 80_000, expires: 200_000 },
  { kind: "grace", streams: 0, until: 80_001, expires: 200_001 },
  { kind: "observed", streams: 0, until: 260_000, expires: 380_000 },
  { kind: "tab", streams: 1, until: 0, expires: never },
  { kind: "tabs", streams: 2, until: 0, expires: never },
];
const slot = (id: string, joinOrdinal: number) =>
  cases.map((entry) => ({
    ...entry,
    id,
    member: {
      id,
      joinOrdinal,
      openStreams: entry.streams,
      activeUntilMs: entry.until,
      provider: "spotify",
      displayName: id,
      sync: "synced",
      syncReason: null,
      follow: "on",
    } satisfies RoomMember,
  }));
const states = ["idle", "paused", "playing"] as const;
const hosts = [null, "a", "b", "departed"];
const arrivals = [undefined, "a", "b"];
const matrix = [1, 2, 3].flatMap((ordinal) =>
  slot("b", ordinal).flatMap((b) =>
    slot("a", 2).flatMap((a) =>
      hosts.flatMap((hostMemberId) =>
        arrivals.map((arrivalId) => ({
          ordinal,
          a,
          b,
          hostMemberId,
          arrivalId,
        }))
      )
    )
  )
);

test.each(states)(
  "bounded election: %s incumbency, vacancy, observations, ties and deadlines",
  (status) => {
    expect(matrix).toHaveLength(1764);
    for (const { a, b, ordinal, hostMemberId, arrivalId } of matrix) {
      const roster = (ordinal === 1 ? [b, a] : [a, b]).filter(
        (entry) => entry.kind !== "absent"
      );
      const incumbent = roster.find(
        (entry) => entry.id === hostMemberId && entry.expires > now
      );
      const candidate =
        roster.find((entry) => entry.streams > 0) ??
        roster.find((entry) => entry.kind === "observed");
      const vacant =
        status === "idle" &&
        hostMemberId === null &&
        roster.length === 1 &&
        roster[0]?.id === arrivalId;
      const winner = incumbent ?? candidate;
      const result = electHost(
        {
          members: roster.map((entry) => entry.member).reverse(),
          playback: { status },
          hostMemberId,
          arrivalId,
          lastDepartureMs: 90_000,
        },
        now
      );
      expect(result.hostMemberId).toBe(
        winner?.id ?? (vacant ? arrivalId : null) ?? null
      );
      expect(result.deadlineMs).toBe(
        winner?.expires ?? (vacant ? 320_000 : never)
      );
      const freeze = Math.max(210_000, ...roster.map((entry) => entry.expires));
      expect(result.freezeAtMs).toBe(status === "playing" ? freeze : never);
      const next = electHost({ ...result, playback: { status } }, now);
      expect(next.hostMemberId).toBe(result.hostMemberId);
      expect(next.deadlineMs).toBe(result.deadlineMs);
    }
  }
);
