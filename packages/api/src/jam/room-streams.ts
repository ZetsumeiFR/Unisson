import { AsyncIteratorClass, EventPublisher } from "@orpc/server";
import type { Database } from "@unisson/db";
import type { Member, ServerEvent } from "@unisson/sync/protocol";
import { MemberQueue, PROTOCOL_VERSION } from "@unisson/sync/protocol";
import { listQueue } from "./queue-store";

type Commit = Extract<ServerEvent, { type: "commit" }>;
interface Subscriber {
  close: () => Promise<void>;
  id: string;
  memberId: string;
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

const view = async (db: Database, jamId: string, userId: string) => {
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

export const createStreams = (db: Database, jamId: string) => {
  const publisher = new EventPublisher<Record<string, ServerEvent>>();
  const subscribers = new Set<Subscriber>();
  const leases = new Map<string, Subscriber>();

  const publish = async (event: Commit, opening?: string) => {
    const old = opening && leases.get(opening);
    if (old) {
      publisher.publish(old.id, {
        type: "error",
        jamId,
        code: "LEASE_LOST",
        message: "LEASE_LOST",
      });
      leases.delete(old.memberId);
    }
    const views = new Map<string, ReturnType<typeof view>>();
    await Promise.all(
      Array.from(subscribers, async (subscriber) => {
        const { id, memberId, userId } = subscriber;
        if (event.removeMemberIds.includes(memberId)) {
          subscriber
            .close()
            .catch((error) => console.error("Stream removal failed", error));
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

  const open = async (
    event: Commit,
    memberId: string,
    userId: string,
    sessionId: string,
    signal: AbortSignal | undefined,
    disconnect: () => Promise<void>
  ) => {
    const initial = await view(db, jamId, userId);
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
      userId,
      memberId,
      sessionId,
      close: () => {
        if (!closing) {
          signal?.removeEventListener("abort", abort);
          subscribers.delete(subscriber);
          if (leases.get(memberId) === subscriber) {
            leases.delete(memberId);
          }
          controller.abort();
          closing = disconnect();
        }
        return closing;
      },
    };
    const member = event.upsertMembers.find((m) => m.id === memberId);
    if (member && clientAdapter(member)) {
      leases.set(memberId, subscriber);
    }
    subscribers.add(subscriber);
    signal?.addEventListener("abort", abort, { once: true });
    const stream = async function* (): AsyncGenerator<ServerEvent> {
      try {
        if (controller.signal.aborted) {
          return;
        }
        yield {
          type: "snapshot",
          protocolVersion: PROTOCOL_VERSION,
          jamId,
          epoch: event.epoch,
          seq: event.seq,
          serverNowMs: event.serverNowMs,
          playback: event.playback,
          hostMemberId: event.hostMemberId,
          members: event.upsertMembers,
          ...initial,
        };
        yield* events;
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
    publish,
    lease: (memberId: string) => leases.get(memberId)?.sessionId,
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
