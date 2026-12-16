import type { PlaybackState } from "@unisson/sync/playback";
import type {
  Binding,
  Member,
  MemberQueue,
  ServerEvent,
} from "@unisson/sync/protocol";

/** How fast two clocks are allowed to drift apart: 0.1 ms per second. */
const CLOCK_DRIFT = 0.0001;

/** A jam as the server last described it to one of its members. */
export interface RoomView {
  /** When the last event arrived, on this device's clock. */
  readonly alignedAtMs: number;
  /** The current track on the member's own service; `null` when it has none. */
  readonly binding: Binding | null;
  readonly epoch: string;
  readonly hostMemberId: string | null;
  /** Names this stream on the commands and reports sent beside it. */
  readonly leaseId: string | undefined;
  /**
   * A later stream of the same member took over their player. This one keeps
   * following the jam, and the server refuses its transport commands.
   */
  readonly leaseLost: boolean;
  /** In joining order, which is the order the host role is handed down in. */
  readonly members: readonly Member[];
  /** The server's clock minus this device's, as the stream's events show it. */
  readonly offsetMs: number;
  readonly playback: PlaybackState;
  readonly queue: MemberQueue;
  readonly seq: number;
}

type Commit = Extract<ServerEvent, { type: "commit" }>;

/**
 * The server's lead on this device's clock after one more event. An event
 * carries the server's time as it was written, and is read later by however
 * long it took to send and to travel: it shows the lead less that delay, never
 * more. So the largest reading is the nearest to the truth, and a late event
 * must not pull the clock back. An older reading wears off at the rate two
 * clocks may drift apart, which lets newer ones take over in the end.
 */
const offsetAfter = (
  view: RoomView,
  serverNowMs: number,
  receivedAtMs: number
): number =>
  Math.max(
    serverNowMs - receivedAtMs,
    view.offsetMs - (receivedAtMs - view.alignedAtMs) * CLOCK_DRIFT
  );

const membersAfter = (
  members: readonly Member[],
  { removeMemberIds, upsertMembers }: Commit
): readonly Member[] => {
  const updates = new Map(upsertMembers.map((member) => [member.id, member]));
  const known = new Set(members.map((member) => member.id));
  const departed = new Set(removeMemberIds);

  return [
    ...members
      .filter((member) => !departed.has(member.id))
      .map((member) => updates.get(member.id) ?? member),
    ...upsertMembers.filter((member) => !known.has(member.id)),
  ];
};

/**
 * The view once `event` is taken in. A snapshot replaces it whole; a commit
 * extends it only when it is the very next one of the same epoch.
 *
 * `null` when the event does not follow the view (a commit was missed, or the
 * server reports an error this client does not know): only a new snapshot
 * says where the jam stands.
 */
export const applyEvent = (
  view: RoomView | undefined,
  event: ServerEvent,
  receivedAtMs: number
): RoomView | null => {
  if (event.type === "snapshot") {
    return {
      alignedAtMs: receivedAtMs,
      binding: event.binding,
      epoch: event.epoch,
      hostMemberId: event.hostMemberId,
      leaseId: event.leaseId,
      leaseLost: false,
      members: event.members,
      offsetMs: event.serverNowMs - receivedAtMs,
      playback: event.playback,
      queue: event.queue,
      seq: event.seq,
    };
  }
  if (!view) {
    return null;
  }
  if (event.type === "error") {
    return event.code === "LEASE_LOST" ? { ...view, leaseLost: true } : null;
  }
  if (event.epoch !== view.epoch || event.seq !== view.seq + 1) {
    return null;
  }

  return {
    ...view,
    alignedAtMs: receivedAtMs,
    binding: event.binding === undefined ? view.binding : event.binding,
    hostMemberId: event.hostMemberId,
    members: membersAfter(view.members, event),
    offsetMs: offsetAfter(view, event.serverNowMs, receivedAtMs),
    playback: event.playback,
    queue: event.queuePatch ?? view.queue,
    seq: event.seq,
  };
};
