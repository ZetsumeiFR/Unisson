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

export interface JamSessionOptions {
  /** Whether a failed subscription means the jam is closed to this member. */
  readonly isClosed: (error: unknown) => Promise<boolean>;
  /** This device's clock, in milliseconds. */
  readonly now: () => number;
  /**
   * Opens one subscription. With `leaseLost`, the server is told that this
   * client lost the member's player and follows without competing for it.
   */
  readonly open: (
    request: { readonly jamId: string; readonly leaseLost: boolean },
    signal: AbortSignal
  ) => Promise<AsyncIterable<ServerEvent>>;
  /** Resolves after `ms`; rejects as soon as `signal` aborts. */
  readonly wait: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface JamSession {
  /**
   * Casts doubt on what the stream last said, after a refusal. It asks for no
   * other stream: one would take the member's player from the client that
   * holds it. The stream says by itself what changed, and doubt lasts until
   * it does.
   */
  readonly doubt: () => void;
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
   * Asks for a new snapshot at once. A client that lost the member's player
   * stays without it.
   */
  readonly resubscribe: () => void;
  readonly subscribe: (listener: () => void) => () => void;
  /**
   * Asks for the member's player back. The server gives it to the newest
   * stream that asks for it: this is the one call that does.
   */
  readonly takeOver: () => void;
}

const IDLE: SessionState = {
  doubted: false,
  key: null,
  status: "connecting",
  view: undefined,
};

const holdsPlayer = ({ doubted, status, view }: SessionState): boolean =>
  status === "live" && !doubted && view !== undefined && !view.leaseLost;

/**
 * One room's hold on a jam's stream, across everything that makes it ask
 * again: a lost connection, a skipped commit, a change of what the view is
 * read from. It owns two things a single subscription cannot.
 *
 * Which subscription may speak: each target is followed by a subscription of
 * its own, and only the latest one is listened to. A target that comes back
 * (links changed, then changed back) is a new subscription like any other,
 * and waits for its own snapshot.
 *
 * Whether this client holds the member's player. The server hands the player
 * to the newest stream of a member and tells the previous one it lost it. A
 * client that was told so keeps saying it on every subscription it opens by
 * itself, and only `takeOver` asks for the player again.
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
  /** The jam whose player this client was told it lost, until it takes it back. */
  let lostIn: string | undefined;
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

  const follow = (target: Target | null) => {
    follower?.stop();
    follower = undefined;
    generation += 1;
    // Another jam is another player; the same jam read anew is not.
    if (target && target.jamId !== lostIn) {
      lostIn = undefined;
    }
    publish({ ...IDLE, key: target?.key ?? null });
    if (!target) {
      return;
    }
    const mine = generation;
    const { jamId, key } = target;
    follower = followJam({
      isClosed,
      now,
      onChange: (told: StreamState) => {
        // A subscription that was replaced has nothing more to say.
        if (mine !== generation) {
          return;
        }
        if (told.status === "live" && told.view?.leaseLost) {
          lostIn = jamId;
        }
        // A subscription opened without the player opens with a snapshot,
        // which says nothing of it: the view starts without the player.
        const view =
          told.view && lostIn === jamId
            ? { ...told.view, leaseLost: true }
            : told.view;
        publish({ doubted: false, key, status: told.status, view });
      },
      open: (signal) => open({ jamId, leaseLost: lostIn === jamId }, signal),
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
    doubt: () => {
      if (!state.doubted) {
        publish({ ...state, doubted: true });
      }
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
      lostIn = undefined;
      follower?.resubscribe();
    },
  };
};
