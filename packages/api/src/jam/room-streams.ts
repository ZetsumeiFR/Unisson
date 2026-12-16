import { AsyncIteratorClass, EventPublisher, ORPCError } from "@orpc/server";
import type { Database } from "@unisson/db";
import type { Member, ServerEvent } from "@unisson/sync/protocol";
import { MemberQueue, PROTOCOL_VERSION } from "@unisson/sync/protocol";
import { listQueue } from "./queue-store";

type Commit = Extract<ServerEvent, { type: "commit" }>;
interface Subscriber {
  admittedAt?: number;
  close: () => Promise<void>;
  displaced: boolean;
  id: string;
  // The member's player as this stream holds it. A stream that comes back
  // with the lease its client held speaks for that lease, not a new one.
  lease: string;
  lostRooms?: Set<string>;
  memberId: string;
  retire: () => boolean;
  sessionId: string;
  userId: string;
}

const itemView = ({
  id,
  addedByMemberId,
  trackId,
  canonicalDurationMs,
  ...match
}: Awaited<ReturnType<typeof listQueue>>["upcoming"][number]) => ({
  id,
  addedByMemberId,
  trackId,
  canonicalDurationMs,
  match,
});

export const view = async (db: Database, jamId: string, userId: string) => {
  const { current, upcoming, version } = await listQueue(db, jamId, userId);
  const queue = MemberQueue.parse({
    current: current && itemView(current),
    upcoming: upcoming.map(itemView),
    version,
  });
  const match = queue.current?.match;
  const binding =
    match && !match.unavailable
      ? {
          provider: match.provider,
          providerTrackId: match.providerTrackId,
          providerDurationMs: match.providerDurationMs,
        }
      : null;
  return { queue, binding };
};

const clientAdapter = (member: Member) =>
  member.provider === "apple_music" || member.provider === "youtube_music";

const leaseLost = (jamId: string): ServerEvent => ({
  type: "error",
  jamId,
  code: "LEASE_LOST",
  message: "LEASE_LOST",
});

// Control state is independent of the bounded, sequenced commit FIFO.
// Check at delivery time so buffered bindings cannot restart a displaced tab.
const deliver = async function* (
  events: AsyncIterable<Commit>,
  subscriber: Subscriber,
  signal: AbortSignal,
  jamId: string
): AsyncGenerator<ServerEvent> {
  let notified = subscriber.displaced;
  if (notified && !signal.aborted) {
    yield leaseLost(jamId);
  }
  for await (const event of events) {
    if (subscriber.displaced && !notified) {
      notified = true;
      yield leaseLost(jamId);
    }
    if (signal.aborted) {
      return;
    }
    yield subscriber.displaced ? { ...event, binding: null } : event;
  }
};

export const createStreams = (db: Database, jamId: string) => {
  const publisher = new EventPublisher<Record<string, Commit>>();
  const subscribers = new Set<Subscriber>();
  const leases = new Map<string, Subscriber>();
  // The lease that last took each member's player. It outlives its stream: a
  // client that comes back by itself is told whether the member opened
  // another player in the meantime.
  const holders = new Map<string, string>();
  const displacedSessions = new Map<string, Set<string>>();

  const presence = () => {
    const counts = new Map<string, number>();
    for (const { memberId, admittedAt } of subscribers) {
      if (admittedAt !== undefined) {
        counts.set(memberId, (counts.get(memberId) ?? 0) + 1);
      }
    }
    return counts;
  };

  const displace = (subscriber: Subscriber) => {
    const { memberId, sessionId } = subscriber;
    subscriber.displaced = true;
    subscriber.lostRooms?.add(jamId);
    const sessions = displacedSessions.get(memberId) ?? new Set<string>();
    sessions.add(sessionId);
    displacedSessions.set(memberId, sessions);
  };

  // Set iteration is subscription order. Only a new stream can reclaim a
  // lost lease; closing the winner never silently restarts another player.
  const reconcile = (event: Commit) => {
    const clients = new Set(
      event.upsertMembers.filter(clientAdapter).map((m) => m.id)
    );
    leases.clear();
    for (const id of event.removeMemberIds) {
      displacedSessions.delete(id);
    }
    for (const id of holders.keys()) {
      if (!clients.has(id)) {
        holders.delete(id);
      }
    }
    for (const subscriber of subscribers) {
      const { memberId, displaced } = subscriber;
      if (
        subscriber.admittedAt === undefined ||
        displaced ||
        !clients.has(memberId)
      ) {
        continue;
      }
      const prior = leases.get(memberId);
      if (prior) {
        displace(prior);
      }
      leases.set(memberId, subscriber);
      holders.set(memberId, subscriber.lease);
    }
  };

  const authorize = (memberId: string, sessionId: string, leaseId?: string) => {
    const owner = leases.get(memberId);
    if (owner && owner.sessionId !== sessionId) {
      throw new ORPCError("FORBIDDEN");
    }
    // A session alone cannot distinguish the active tab from an old one.
    if (!(leaseId || displacedSessions.get(memberId)?.has(sessionId))) {
      return;
    }
    const stream =
      owner ??
      Array.from(subscribers).find(
        (s) =>
          s.memberId === memberId &&
          s.sessionId === sessionId &&
          s.lease === leaseId &&
          s.admittedAt !== undefined &&
          !s.displaced
      );
    if (!stream || stream.lease !== leaseId) {
      throw new ORPCError("FORBIDDEN");
    }
  };

  const publishPresence = (event: Commit) => {
    reconcile(event);
    for (const subscriber of subscribers) {
      if (
        subscriber.admittedAt !== undefined &&
        subscriber.admittedAt < event.seq
      ) {
        publisher.publish(subscriber.id, event);
      }
    }
  };

  const publish = async (event: Commit) => {
    reconcile(event);
    const views = new Map<string, ReturnType<typeof view>>();
    await Promise.all(
      Array.from(subscribers, async (subscriber) => {
        const { id, memberId, userId } = subscriber;
        if (event.removeMemberIds.includes(memberId)) {
          // Leave already removed the member in this serialized turn. Retire
          // its streams now, before a queued join can reuse the member ID.
          subscriber.retire();
          return;
        }
        if (subscriber.admittedAt === undefined) {
          return;
        }
        const result = views.get(memberId) ?? view(db, jamId, userId);
        views.set(memberId, result);
        try {
          const { queue, binding } = await result;
          publisher.publish(id, { ...event, queuePatch: queue, binding });
        } catch (error) {
          console.error("Jam view failed", jamId, memberId, error);
          subscriber
            .close()
            .catch((reason) => console.error("Stream removal failed", reason));
        }
      })
    );
  };

  const open = (
    memberId: string,
    userId: string,
    sessionId: string,
    signal: AbortSignal | undefined,
    connect: (
      signal: AbortSignal,
      admit: (seq: number) => void
    ) => Promise<{
      event: Commit;
      initial: Awaited<ReturnType<typeof view>>;
    }>,
    disconnect: (release: () => boolean) => Promise<void>,
    lostRooms?: Set<string>,
    resume?: string | null
  ) => {
    signal?.throwIfAborted();
    const id = crypto.randomUUID();
    const controller = new AbortController();
    const events = publisher.subscribe(id, { signal: controller.signal });
    let closing: Promise<void> | undefined;
    const abort = () => {
      subscriber
        .close()
        .catch((error) => console.error("Stream disconnect failed", error));
    };
    const subscriber: Subscriber = {
      id,
      lease: id,
      lostRooms,
      displaced: false,
      userId,
      memberId,
      sessionId,
      retire: () => {
        if (!subscribers.delete(subscriber)) {
          return false;
        }
        signal?.removeEventListener("abort", abort);
        controller.abort();
        closing ??= Promise.resolve();
        if (leases.get(memberId) === subscriber) {
          leases.delete(memberId);
        }
        return subscriber.admittedAt !== undefined;
      },
      close: () => {
        if (!closing) {
          signal?.removeEventListener("abort", abort);
          controller.abort();
          closing = disconnect(subscriber.retire);
        }
        return closing;
      },
    };
    // Pending requests must be revocable but confer neither presence nor a lease.
    subscribers.add(subscriber);
    signal?.addEventListener("abort", abort, { once: true });
    const stream = async function* (): AsyncGenerator<ServerEvent> {
      try {
        if (controller.signal.aborted) {
          return;
        }
        const { event, initial } = await connect(controller.signal, (seq) => {
          subscriber.admittedAt = seq;
          const holder = holders.get(memberId);
          // A stream its client opened by itself names the lease that client
          // held, null for none. It keeps that lease unless a stream the
          // member asked for took the player since: then it only follows, as
          // in a room where it lost.
          if (
            lostRooms?.has(jamId) ||
            (resume !== undefined && holder !== undefined && holder !== resume)
          ) {
            displace(subscriber);
          } else if (resume) {
            subscriber.lease = resume;
          }
          // Order by completed admission, not by reservation.
          subscribers.delete(subscriber);
          subscribers.add(subscriber);
        });
        yield {
          type: "snapshot",
          leaseId: subscriber.lease,
          protocolVersion: PROTOCOL_VERSION,
          jamId,
          epoch: event.epoch,
          seq: event.seq,
          serverNowMs: event.serverNowMs,
          playback: event.playback,
          hostMemberId: event.hostMemberId,
          members: event.upsertMembers,
          ...initial,
          binding: subscriber.displaced ? null : initial.binding,
        };
        yield* deliver(events, subscriber, controller.signal, jamId);
      } catch (error) {
        if (!controller.signal.aborted) {
          throw error;
        }
      }
    };
    // A generator's finally does not run on return() before its first next().
    const iterator = stream();
    return new AsyncIteratorClass(() => iterator.next(), subscriber.close);
  };

  return {
    open,
    presence,
    publish,
    publishPresence,
    view: (userId: string) => view(db, jamId, userId),
    authorize,
    closeAll: () => {
      for (const subscriber of subscribers) {
        subscriber
          .close()
          .catch((error) => console.error("Stream close failed", error));
      }
    },
    revoke: (sessionId: string) =>
      Promise.all(
        Array.from(subscribers)
          .filter((s) => s.sessionId === sessionId)
          .map((s) => s.close())
      ),
  };
};
