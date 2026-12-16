import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { client } from "@/utils/orpc";

import { localNow } from "./clock";
import type { JamStreamHandle, StreamState } from "./jam-stream";
import { followJam } from "./jam-stream";

const AWAITING: StreamState = { status: "connecting", view: undefined };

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
   * (their links to the music services). A view is shown only under the scope
   * it was asked with, and a new scope asks for a new one. `undefined` until
   * that is known: nothing is asked before.
   */
  readonly scope: string | undefined;
}

export interface JamStream extends StreamState {
  /** Asks the server for a new snapshot at once. */
  readonly resubscribe: () => void;
}

/**
 * The jam as its stream tells it: replaced by each snapshot, extended by each
 * commit, asked for again when a commit is skipped or the connection is lost.
 */
export const useJamStream = ({
  isClosed,
  jamId,
  scope,
}: JamStreamParams): JamStream => {
  const key = `${jamId} ${scope}`;
  const [told, setTold] = useState({ key, state: AWAITING });
  const handle = useRef<JamStreamHandle | null>(null);
  const confirmClosed = useEffectEvent(isClosed);

  useEffect(() => {
    if (scope === undefined) {
      return;
    }
    const subscribedKey = `${jamId} ${scope}`;
    const stream = followJam({
      isClosed: confirmClosed,
      now: localNow,
      onChange: (next) => {
        setTold({ key: subscribedKey, state: next });
      },
      open: (signal) => client.jam.subscribe({ jamId }, { signal }),
      wait,
    });
    handle.current = stream;
    // The browser knows the network changed before a stream left open does.
    window.addEventListener("offline", stream.interrupt);
    window.addEventListener("online", stream.resubscribe);

    return () => {
      window.removeEventListener("offline", stream.interrupt);
      window.removeEventListener("online", stream.resubscribe);
      stream.stop();
      handle.current = null;
    };
  }, [jamId, scope]);

  const resubscribe = useCallback(() => {
    handle.current?.resubscribe();
  }, []);
  // What was told under another scope belongs to another reading of the member.
  const state = told.key === key ? told.state : AWAITING;

  return { ...state, resubscribe };
};
