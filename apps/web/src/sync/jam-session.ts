import type { ServerEvent } from "@unisson/sync/protocol";

import type { JamStreamHandle, StreamState } from "./jam-stream";
import { followJam } from "./jam-stream";

/** What a room follows: a jam, as it is read under what `key` names. */
export interface Target {
  readonly jamId: string;
  /** Names the jam and everything else the server reads the view from. */
  readonly key: string;
}

/** What a session last heard, and the target it heard it for. */
export interface SessionState extends StreamState {
  /**
   * The server refused something this state offered, so it is not the
   * server's latest word after all. The stream's next word settles it.
   */
  readonly doubted: boolean;
  /** `null` while nothing is followed. */
  readonly key: string | null;
}

/**
 * What a subscription tells the server of the member's player.
 *
 * The jam alone: the member asked for it, by opening the jam or by taking the
 * player back. The server gives the player to the newest of these.
 *
 * With `leaseId`: the session opens it by itself, and names the lease its
 * last subscription had (`null` when it was given none yet). The server lets
 * it keep the player only if no subscription the member asked for took the
 * player in the meantime.
 *
 * With `leaseLost`: the session opens it by itself after being told that it
 * lost the player. It follows without competing for it.
 */
export type SubscribeRequest =
  | { readonly jamId: string }
  | { readonly jamId: string; readonly leaseId: string | null }
  | { readonly jamId: string; readonly leaseLost: true };

export interface JamSessionOptions {
  /** Whether a failed subscription means the jam is closed to this member. */
  readonly isClosed: (error: unknown) => Promise<boolean>;
  /** This device's clock, in milliseconds. */
  readonly now: () => number;
  /** Opens one subscription. */
  readonly open: (
    request: SubscribeRequest,
    signal: AbortSignal
  ) => Promise<AsyncIterable<ServerEvent>>;
  /** Resolves after `ms`; rejects as soon as `signal` aborts. */
  readonly wait: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface JamSession {
  /**
   * Notes what the stream says as a request is made on it. What it returns is
   * for the server refusing that request. If the stream has not spoken since
   * the request was made, the refusal casts doubt on its word, until it
   * speaks again, and `true` is returned. If it has, the refusal is about a
   * word the stream already replaced: nothing changes, and `false` is
   * returned.
   *
   * No other stream is asked for either way: the stream says by itself what
   * changed.
   */
  readonly asking: () => () => boolean;
  /**
   * Follows `target`, or nothing. Every call starts over: what was heard
   * before is dropped at once, whatever its target was, and nothing is shown
   * again until the new subscription's own snapshot arrives.
   */
  readonly follow: (target: Target | null) => void;
  readonly getState: () => SessionState;
  /** Drops a stream the network took away; it is asked for again after the usual wait. */
  readonly interrupt: () => void;
  /**
   * Runs `action` after `ms`, unless the stream stops being the server's
   * latest word to the client that holds the member's player before then:
   * losing the player, the connection or the target cancels it, and so does
   * a refusal. Returns what cancels it by hand.
   */
  readonly later: (ms: number, action: () => void) => () => void;
  /**
   * Asks for a new snapshot at once. The session asks by itself: it keeps the
   * member's player only if it still held it.
   */
  readonly resubscribe: () => void;
  readonly subscribe: (listener: () => void) => () => void;
  /**
   * Asks for the member's player back: the next subscription is the member's
   * own asking. This and opening a jam are the only ones that are.
   */
  readonly takeOver: () => void;
}

/** What says a refused request was made on the word the stream still stands by. */
export type Asking = JamSession["asking"];

const IDLE: SessionState = {
  doubted: false,
  key: null,
  status: "connecting",
  view: undefined,
};

/** Whether a state is the server's latest word, with no doubt cast on it. */
export const stands = ({
  doubted,
  status,
}: Pick<SessionState, "doubted" | "status">): boolean =>
  status === "live" && !doubted;

const holdsPlayer = (state: SessionState): boolean =>
  stands(state) && state.view !== undefined && !state.view.leaseLost;

/**
 * One room's hold on a jam's stream, across everything that makes it ask
 * again: a lost connection, a skipped commit, a change of what the view is
 * read from. It owns three things a single subscription cannot.
 *
 * Which subscription may speak: each target is followed by a subscription of
 * its own, and only the latest one is listened to. A target that comes back
 * (links changed, then changed back) is a new subscription like any other,
 * and waits for its own snapshot.
 *
 * Whether this client holds the member's player. The server hands the player
 * to the newest stream the member asked for, and tells the previous one it
 * lost it. The member asks by opening a jam and by taking the player back:
 * one subscription carries each asking. Every other subscription is the
 * session's own doing, and says what it held: the lease it was given, or
 * that it was told it lost the player. It never takes the player from a
 * stream the member opened since.
 *
 * Which word a refusal is about: the one that stood when its request left.
 */
export const createJamSession = ({
  isClosed,
  now,
  open,
  wait,
}: JamSessionOptions): JamSession => {
  let state = IDLE;
  let generation = 0;
  let follower: JamStreamHandle | undefined;
  /** Counts the stream's words, so a refusal can tell which one it is about. */
  let words = 0;
  /** The jam whose player the three below are about. */
  let jam: string | undefined;
  /** The lease the stream last gave this client. */
  let lease: string | undefined;
  /** This client was told it lost the player, and has not been given it back. */
  let lost = false;
  /** Counts what the member asked for: opening a jam, taking the player back. */
  let asked = 0;
  /** The last of those that a subscription carried to the server. */
  let carried = 0;
  const listeners = new Set<() => void>();
  const deferred = new Set<AbortController>();

  const publish = (next: SessionState) => {
    state = next;
    if (!holdsPlayer(next)) {
      for (const pending of deferred) {
        pending.abort();
      }
      deferred.clear();
    }
    for (const listener of listeners) {
      listener();
    }
  };

  /** The stream's own word, as opposed to doubt cast on it. */
  const tell = (next: SessionState) => {
    words += 1;
    publish(next);
  };

  const follow = (target: Target | null) => {
    follower?.stop();
    follower = undefined;
    generation += 1;
    // Another jam is another player, and opening it is the member's asking.
    // The same jam read anew is neither.
    if (target && target.jamId !== jam) {
      jam = target.jamId;
      lease = undefined;
      lost = false;
      asked += 1;
    }
    tell({ ...IDLE, key: target?.key ?? null });
    if (!target) {
      return;
    }
    const mine = generation;
    const { jamId, key } = target;
    /** The subscription under way has yet to send its snapshot. */
    let opening = false;
    /** The subscription under way carries the member's asking. */
    let taking = false;
    follower = followJam({
      isClosed,
      now,
      onChange: (told: StreamState) => {
        // A subscription that was replaced has nothing more to say.
        if (mine !== generation) {
          return;
        }
        const heard = told.status === "live" ? told.view : undefined;
        if (heard && opening) {
          opening = false;
          lease = heard.leaseId;
          // Asked for by the member and admitted by the server, it has the
          // player; any other leaves a lost player lost.
          lost = lost && !taking;
        }
        if (heard?.leaseLost) {
          lost = true;
        }
        // A subscription opened without the player opens with a snapshot,
        // which says nothing of it: the view starts without the player.
        const view =
          told.view && lost ? { ...told.view, leaseLost: true } : told.view;
        tell({ doubted: false, key, status: told.status, view });
      },
      open: async (signal) => {
        const asking = asked;
        const plain = asking !== carried;
        opening = true;
        taking = plain;
        let request: SubscribeRequest = { jamId, leaseId: lease ?? null };
        if (plain) {
          request = { jamId };
        } else if (lost) {
          request = { jamId, leaseLost: true };
        }
        try {
          return await open(request, signal);
        } finally {
          // The asking is spent once its subscription was answered or failed.
          // One dropped for another target first was not the member's answer.
          if (plain && mine === generation) {
            carried = asking;
          }
        }
      },
      wait,
    });
  };

  const later = (ms: number, action: () => void): (() => void) => {
    if (!holdsPlayer(state)) {
      return () => undefined;
    }
    const pending = new AbortController();
    deferred.add(pending);
    const run = async () => {
      try {
        await wait(ms, pending.signal);
      } catch {
        // Cancelled: by its owner, or because the player or the stream went.
        return;
      }
      deferred.delete(pending);
      action();
    };
    run();

    return () => {
      deferred.delete(pending);
      pending.abort();
    };
  };

  return {
    asking: () => {
      const heard = words;

      return () => {
        if (heard !== words) {
          return false;
        }
        if (!state.doubted) {
          publish({ ...state, doubted: true });
        }
        return true;
      };
    },
    follow,
    getState: () => state,
    interrupt: () => {
      follower?.interrupt();
    },
    later,
    resubscribe: () => {
      follower?.resubscribe();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    takeOver: () => {
      asked += 1;
      follower?.resubscribe();
    },
  };
};
