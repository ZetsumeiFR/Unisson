import { AsyncIteratorClass } from "@orpc/server";
import type { Database } from "@unisson/db";
import type { ServerEvent } from "@unisson/sync/protocol";
import { PROTOCOL_VERSION } from "@unisson/sync/protocol";
import { latestYouTubeJam } from "./jam-store";

const idle = (serverNowMs: number): ServerEvent => ({
  type: "snapshot",
  protocolVersion: PROTOCOL_VERSION,
  jamId: null,
  epoch: crypto.randomUUID(),
  seq: 0,
  serverNowMs,
  hostMemberId: null,
  members: [],
  queue: { current: null, upcoming: [], version: 0 },
  playback: {
    status: "idle",
    currentItemId: null,
    playbackRev: 0,
    queueVersion: 0,
  },
  binding: null,
});

interface Watch {
  close: () => void;
  jamId?: string | null;
  lostRooms: Set<string>;
  selection: AbortController;
  sessionId: string;
  userId: string;
}

// Only selection lives here. The selected room owns all presence, leases,
// buffering and delivery, exactly as for jam.subscribe.
export const createPlaybackStreams = (
  db: Database,
  now: () => number,
  subscribe: (
    jamId: string,
    userId: string,
    sessionId: string,
    signal: AbortSignal,
    lostRooms: Set<string>
  ) => Promise<AsyncIterable<ServerEvent>>
) => {
  const watches = new Set<Watch>();
  const selected = async function* (watch: Watch): AsyncGenerator<ServerEvent> {
    const { userId, sessionId } = watch;
    const { signal } = watch.selection;
    const jamId = await latestYouTubeJam(db, userId);
    if (signal.aborted) {
      return;
    }
    watch.jamId = jamId;
    if (!jamId) {
      const wake = Promise.withResolvers<void>();
      signal.addEventListener("abort", () => wake.resolve(), {
        once: true,
      });
      yield idle(now());
      await wake.promise;
      return;
    }
    const stream = await subscribe(
      jamId,
      userId,
      sessionId,
      signal,
      watch.lostRooms
    );
    for await (const event of stream) {
      if (signal.aborted) {
        break;
      }
      yield event;
    }
  };
  const follow = async function* (watch: Watch): AsyncGenerator<ServerEvent> {
    while (watches.has(watch)) {
      watch.jamId = undefined;
      watch.selection = new AbortController();
      const { signal } = watch.selection;
      try {
        yield* selected(watch);
        if (!signal.aborted) {
          return;
        }
      } catch (error) {
        if (!signal.aborted) {
          throw error;
        }
      }
    }
  };
  const open = (userId: string, sessionId: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const watch: Watch = {
      userId,
      sessionId,
      // Switching can compete in a new room, but only an explicit
      // subscription resets the history of rooms where this bridge lost.
      lostRooms: new Set(),
      selection: new AbortController(),
      close: () => {
        signal?.removeEventListener("abort", watch.close);
        watches.delete(watch);
        watch.selection.abort();
      },
    };
    watches.add(watch);
    signal?.addEventListener("abort", watch.close, { once: true });
    const iterator = follow(watch);
    return new AsyncIteratorClass(
      () => iterator.next(),
      async () => {
        watch.close();
        await iterator.return(undefined);
      }
    );
  };
  return {
    open,
    changed: (userId: string, selectedId: string | null = null) => {
      for (const watch of watches) {
        if (watch.userId === userId && watch.jamId !== selectedId) {
          watch.selection.abort();
        }
      }
    },
    removed: (jamId: string, userId?: string) => {
      for (const watch of watches) {
        if (
          (userId === undefined || watch.userId === userId) &&
          (watch.jamId === jamId || watch.jamId === undefined)
        ) {
          watch.selection.abort();
        }
      }
    },
    revoke: (sessionId: string) => {
      for (const watch of watches) {
        if (watch.sessionId === sessionId) {
          watch.close();
        }
      }
    },
  };
};
