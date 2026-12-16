import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { client } from "@/utils/orpc";

import { localNow } from "./clock";
import type { JamSession, SessionState } from "./jam-session";
import { createJamSession } from "./jam-session";

const AWAITING = {
  doubted: false,
  status: "connecting",
  view: undefined,
} as const;

const wait = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true }
    );
  });

export interface JamStreamParams {
  /** Whether a refused subscription means the jam is closed to this member. */
  readonly isClosed: (error: unknown) => Promise<boolean>;
  readonly jamId: string;
  /**
   * Names what the server reads the member's view from, beyond the jam itself
   * (their links to the music services). A new scope is a new subscription,
   * even one that was used before: nothing is shown under it before its own
   * snapshot. `undefined` until that is known: nothing is asked before.
   */
  readonly scope: string | undefined;
}

export interface JamStream
  extends Omit<SessionState, "key">,
    Pick<JamSession, "doubt" | "later" | "resubscribe" | "takeOver"> {}

/**
 * The jam as its stream tells it: replaced by each snapshot, extended by each
 * commit, asked for again when a commit is skipped or the connection is lost.
 * Leaving the room ends it: no subscription outlives the room that asked.
 */
export const useJamStream = ({
  isClosed,
  jamId,
  scope,
}: JamStreamParams): JamStream => {
  const latestIsClosed = useRef(isClosed);
  useEffect(() => {
    latestIsClosed.current = isClosed;
  });
  const [session] = useState(() =>
    createJamSession({
      isClosed: (error) => latestIsClosed.current(error),
      now: localNow,
      open: ({ jamId: id, leaseLost }, signal) =>
        client.jam.subscribe(
          leaseLost ? { jamId: id, leaseLost } : { jamId: id },
          { signal }
        ),
      wait,
    })
  );
  const key = scope === undefined ? null : `${jamId} ${scope}`;

  useEffect(() => {
    if (key === null) {
      return;
    }
    session.follow({ jamId, key });
    // The browser knows the network changed before a stream left open does.
    window.addEventListener("offline", session.interrupt);
    window.addEventListener("online", session.resubscribe);

    return () => {
      window.removeEventListener("offline", session.interrupt);
      window.removeEventListener("online", session.resubscribe);
      session.follow(null);
    };
  }, [jamId, key, session]);

  const told = useSyncExternalStore(session.subscribe, session.getState);
  // The session starts over one effect after the render that saw the target
  // change. Until then, what it holds was told for the previous target.
  const { doubted, status, view } =
    key !== null && told.key === key ? told : AWAITING;

  return {
    doubt: session.doubt,
    doubted,
    later: session.later,
    resubscribe: session.resubscribe,
    status,
    takeOver: session.takeOver,
    view,
  };
};
