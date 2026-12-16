import type { Member, ServerEvent } from "@unisson/sync/protocol";

type Snapshot = Extract<ServerEvent, { type: "snapshot" }>;
type Commit = Extract<ServerEvent, { type: "commit" }>;

export const member = (id: string, over: Partial<Member> = {}): Member => ({
  displayName: id,
  follow: "on",
  id,
  online: true,
  provider: "spotify",
  role: "member",
  sync: "inactive",
  syncReason: null,
  ...over,
});

const IDLE = {
  currentItemId: null,
  playbackRev: 0,
  queueVersion: 0,
  status: "idle",
} as const;

/** The lease a snapshot gives unless told otherwise. */
export const LEASE = "11111111-1111-4111-8111-111111111111";

export const snapshot = (over: Partial<Snapshot> = {}): Snapshot => ({
  binding: null,
  epoch: "e1",
  hostMemberId: "a",
  jamId: "jam",
  leaseId: LEASE,
  members: [member("a", { role: "host" }), member("b")],
  playback: IDLE,
  protocolVersion: 1,
  queue: { current: null, upcoming: [], version: 0 },
  seq: 5,
  serverNowMs: 10_000,
  type: "snapshot",
  ...over,
});

export const commit = (seq: number, over: Partial<Commit> = {}): Commit => ({
  epoch: "e1",
  hostMemberId: "a",
  jamId: "jam",
  playback: IDLE,
  removeMemberIds: [],
  seq,
  serverNowMs: 10_000 + seq,
  type: "commit",
  upsertMembers: [member("a", { role: "host" }), member("b")],
  ...over,
});

export const LEASE_LOST: ServerEvent = {
  code: "LEASE_LOST",
  jamId: "jam",
  message: "LEASE_LOST",
  type: "error",
};

/** One turn of the event loop later: every promise chain that could run has run. */
export const settled = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** A subscription the test feeds by hand. */
export const feed = (signal: AbortSignal) => {
  const queue: (IteratorResult<ServerEvent> | Error)[] = [];
  let wake: (() => void) | undefined;
  const take = async (): Promise<IteratorResult<ServerEvent>> => {
    const head = queue.shift();
    if (head instanceof Error) {
      throw head;
    }
    if (head) {
      return head;
    }
    if (signal.aborted) {
      throw signal.reason;
    }
    await new Promise<void>((resolve) => {
      wake = resolve;
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return take();
  };
  const put = (entry: IteratorResult<ServerEvent> | Error) => {
    queue.push(entry);
    wake?.();
  };
  const iterable: AsyncIterable<ServerEvent> = {
    [Symbol.asyncIterator]: () => ({
      next: take,
      return: () => Promise.resolve({ done: true, value: undefined }),
    }),
  };

  return {
    get aborted() {
      return signal.aborted;
    },
    end: () => put({ done: true, value: undefined }),
    fail: (error: Error) => put(error),
    iterable,
    push: (event: ServerEvent) => put({ done: false, value: event }),
  };
};

export type Feed = ReturnType<typeof feed>;

export interface Pause {
  /** Armed by a subscription for its first event, not a wait between two attempts. */
  deadline: boolean;
  readonly ms: number;
  readonly resolve: () => void;
  readonly signal: AbortSignal;
}

/**
 * What a follower asks of the world, held until the test answers: the
 * subscriptions it opens and the waits it takes. Nothing here runs on a
 * timer.
 */
export const lab = (refuse: readonly Error[] = []) => {
  const waits: Pause[] = [];
  const feeds: Feed[] = [];
  const refusals = [...refuse];
  const watchers: (() => void)[] = [];
  let opened = 0;
  let seenFeeds = 0;
  let seenRetries = 0;

  const changed = () => {
    for (const watcher of watchers.splice(0)) {
      watcher();
    }
  };
  /** Resolves once `read` has something to give; the test's own timeout bounds it. */
  const until = async <T>(read: () => T | undefined): Promise<T> => {
    const value = read();
    if (value !== undefined) {
      return value;
    }
    await new Promise<void>((resolve) => {
      watchers.push(resolve);
    });
    return until(read);
  };
  const retries = () => waits.filter((entry) => !entry.deadline);

  return {
    changed,
    /** The wait a subscription armed for its first event, while it still runs. */
    deadline: () =>
      until(() =>
        waits.find((entry) => entry.deadline && !entry.signal.aborted)
      ),
    feeds,
    nextFeed: () =>
      until(() => {
        const next = feeds[seenFeeds];
        if (next) {
          seenFeeds += 1;
        }
        return next;
      }),
    /** The next wait taken between two attempts, in order. */
    nextRetry: () =>
      until(() => {
        const next = retries()[seenRetries];
        if (next) {
          seenRetries += 1;
        }
        return next;
      }),
    open: (signal: AbortSignal): Promise<AsyncIterable<ServerEvent>> => {
      opened += 1;
      // Each subscription arms its snapshot deadline just before it opens.
      const armed = waits.at(-1);
      if (armed) {
        armed.deadline = true;
      }
      const refusal = refusals.shift();
      if (refusal) {
        changed();
        return Promise.reject(refusal);
      }
      const next = feed(signal);
      feeds.push(next);
      changed();
      return Promise.resolve(next.iterable);
    },
    /** How many subscriptions were asked for, refused ones included. */
    opened: () => opened,
    refuseNext: (error: Error) => {
      refusals.push(error);
    },
    retryCount: () => retries().length,
    until,
    wait: (ms: number, signal: AbortSignal): Promise<void> =>
      new Promise((resolve, reject) => {
        waits.push({ deadline: false, ms, resolve, signal });
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
        changed();
      }),
    waits,
  };
};

export type Lab = ReturnType<typeof lab>;
