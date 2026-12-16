import type { ServerEvent } from "@unisson/sync/protocol";

import type { RoomView } from "./room-view";
import { applyEvent } from "./room-view";

const FIRST_RETRY_MS = 1000;
const LAST_RETRY_MS = 10_000;
/** A subscription that has sent nothing by then is taken for lost. */
const SNAPSHOT_DEADLINE_MS = 10_000;

/** The wait before asking again after `failures` attempts in a row: 1 s, doubling up to 10 s. */
export const retryDelayMs = (failures: number): number =>
  Math.min(FIRST_RETRY_MS * 2 ** failures, LAST_RETRY_MS);

export interface StreamState {
  /**
   * `connecting`: a snapshot was asked for and none has arrived yet.
   * `live`: the view is the server's latest word.
   * `reconnecting`: the stream was lost, and is asked for again 1 s to 10 s apart.
   * `closed`: the jam no longer lets this member in.
   */
  readonly status: "connecting" | "live" | "reconnecting" | "closed";
  /** Kept, out of date, while a new snapshot is awaited; dropped once closed. */
  readonly view: RoomView | undefined;
}

export interface JamStreamOptions {
  /** Whether a failed subscription means the jam is closed to this member. */
  readonly isClosed: (error: unknown) => Promise<boolean>;
  /** This device's clock, in milliseconds. */
  readonly now: () => number;
  readonly onChange: (state: StreamState) => void;
  readonly open: (signal: AbortSignal) => Promise<AsyncIterable<ServerEvent>>;
  /** Resolves after `ms`; rejects as soon as `signal` aborts. */
  readonly wait: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface JamStreamHandle {
  /** Drops a stream the network took away; it is asked for again after the usual wait. */
  readonly interrupt: () => void;
  /** Asks for a new snapshot at once. The view is out of date until it arrives. */
  readonly resubscribe: () => void;
  /**
   * Ends it for good: the subscription under way is dropped, the wait before
   * the next one is cut short, and no other is ever opened.
   */
  readonly stop: () => void;
}

/**
 * Follows a jam for as long as it lets this member in: one subscription at a
 * time, each opened by a snapshot, and a new one whenever the last is lost or
 * skips a commit.
 */
export const followJam = ({
  isClosed,
  now,
  onChange,
  open,
  wait,
}: JamStreamOptions): JamStreamHandle => {
  let state: StreamState = { status: "connecting", view: undefined };
  let stopped = false;
  let hurried = false;
  let failures = 0;
  let subscription = new AbortController();
  let pause = new AbortController();

  const publish = (next: StreamState) => {
    state = next;
    if (!stopped) {
      onChange(next);
    }
  };

  /**
   * Reads one subscription to its end. Resolves `true` when it stopped on an
   * event that does not follow, after having followed the jam for a while: a
   * missed commit, which a new snapshot repairs at once.
   */
  const read = async (signal: AbortSignal): Promise<boolean> => {
    const started = new AbortController();
    const expire = async () => {
      try {
        await wait(SNAPSHOT_DEADLINE_MS, started.signal);
        subscription.abort();
      } catch {
        // The first event arrived in time, or the subscription already ended.
      }
    };
    expire();
    let commits = 0;
    try {
      for await (const event of await open(signal)) {
        started.abort();
        const view = applyEvent(state.view, event, now());
        if (!view) {
          return commits > 0;
        }
        if (event.type === "commit") {
          commits += 1;
        }
        failures = 0;
        publish({ status: "live", view });
      }
      return false;
    } finally {
      started.abort();
    }
  };

  /** Opens one subscription, reads it to its end, and says when to ask again. */
  const subscribe = async (): Promise<"closed" | "later" | "now"> => {
    hurried = false;
    subscription = new AbortController();
    const { signal } = subscription;
    try {
      if (await read(signal)) {
        return "now";
      }
    } catch (error) {
      if (!(stopped || signal.aborted) && (await isClosed(error))) {
        return "closed";
      }
    } finally {
      subscription.abort();
    }
    return hurried ? "now" : "later";
  };

  const rest = async () => {
    publish({ status: "reconnecting", view: state.view });
    pause = new AbortController();
    try {
      await wait(retryDelayMs(failures), pause.signal);
      failures += 1;
    } catch {
      // Cut short on purpose: `resubscribe` asks again now, `stop` ends it all.
    }
  };

  const follow = async () => {
    // `stop` cuts short both a subscription and the wait before the next:
    // either way the loop comes back here, and goes no further.
    if (stopped) {
      return;
    }
    const next = await subscribe();
    if (stopped) {
      return;
    }
    if (next === "closed") {
      publish({ status: "closed", view: undefined });
      return;
    }
    if (next === "now") {
      publish({ status: "connecting", view: state.view });
    } else {
      await rest();
    }
    // Started, not awaited: a room left open for hours must not hold a chain
    // of promises as long as its history.
    follow();
  };

  follow();

  return {
    interrupt: () => {
      subscription.abort();
    },
    resubscribe: () => {
      if (stopped || state.status === "closed") {
        return;
      }
      hurried = true;
      publish({ status: "connecting", view: state.view });
      subscription.abort();
      pause.abort();
    },
    stop: () => {
      stopped = true;
      subscription.abort();
      pause.abort();
    },
  };
};
