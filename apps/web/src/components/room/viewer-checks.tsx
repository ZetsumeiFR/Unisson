import type { ReactNode } from "react";
import { createContext, use, useMemo } from "react";

import { hasCode, retryUnlessRefused } from "@/components/jams/request";
import { orpc } from "@/utils/orpc";

import type { Viewer } from "./viewer";
import { scopeOf, viewerOf } from "./viewer";

/** The server no longer reports the viewer a request was made for. */
export class ViewerMoved extends Error {
  override readonly name = "ViewerMoved";

  constructor() {
    super("The member is no longer who the room took them for.");
  }
}

/** A viewer who moved is not worth asking again: the room starts over. */
export const retryUnlessMoved = (
  failureCount: number,
  error: unknown
): boolean =>
  !(error instanceof ViewerMoved) && retryUnlessRefused(failureCount, error);

interface Read {
  readonly state: { readonly error: unknown };
}

/** Whether a read was refused by the server, or found the viewer moved. */
export const wasTurnedAway = ({ state }: Read): boolean =>
  state.error instanceof ViewerMoved || hasCode(state.error, "FORBIDDEN");

/**
 * For a read's `refetchOnMount` and `retryOnMount`. A read that was turned
 * away has had the room read the viewer again. If that leaves the viewer as
 * they were, the read is not sent again on its own, which would have the room
 * ask in a loop: its failure is shown, with a retry.
 */
export const unlessTurnedAway = (read: Read): boolean => !wasTurnedAway(read);

/**
 * The server answers for whoever the member is when a request reaches it,
 * which another device may have changed since the room last read it. These
 * checks tie a request to the viewer it was made for.
 */
export interface ViewerChecks {
  /**
   * Asks the server who is looking, now. Rejects with `ViewerMoved`, and has
   * the room read the viewer again, unless the answer is the viewer these
   * checks stand for.
   */
  readonly confirm: (signal?: AbortSignal) => Promise<void>;
  /**
   * Passes a request through. A refusal says the member's rights are not what
   * the room shows: the room reads the viewer again.
   */
  readonly guard: <T>(request: Promise<T>) => Promise<T>;
  /** Has the room read the viewer again, and gives what to throw. */
  readonly moved: () => ViewerMoved;
}

const Checks = createContext<ViewerChecks | null>(null);

export const useViewerChecks = (): ViewerChecks => {
  const checks = use(Checks);
  if (!checks) {
    throw new Error("useViewerChecks is used outside a ViewerChecksProvider");
  }
  return checks;
};

export interface ViewerChecksProviderProps {
  readonly children: ReactNode;
  readonly jamId: string;
  /** Called when something shows the room's idea of the viewer is out of date. */
  readonly onMoved: () => void;
  /** The viewer the room shows; unknown while it is being read. */
  readonly viewer: Viewer | undefined;
}

export const ViewerChecksProvider = ({
  children,
  jamId,
  onMoved,
  viewer,
}: ViewerChecksProviderProps) => {
  const isHost = viewer?.isHost;
  const scope = viewer && scopeOf(viewer.catalogue);
  const checks = useMemo<ViewerChecks>(() => {
    const moved = () => {
      onMoved();
      return new ViewerMoved();
    };
    const guard = async <T,>(request: Promise<T>): Promise<T> => {
      try {
        return await request;
      } catch (error) {
        if (hasCode(error, "FORBIDDEN")) {
          onMoved();
        }
        throw error;
      }
    };
    const read = async (signal?: AbortSignal) => {
      try {
        return await Promise.all([
          orpc.jam.get.call({ jamId }, { signal }),
          orpc.providers.status.call(undefined, { signal }),
        ]);
      } catch (error) {
        // The jam is gone, or the member is no longer in it.
        if (hasCode(error, "FORBIDDEN", "NOT_FOUND")) {
          onMoved();
        }
        throw error;
      }
    };
    const confirm = async (signal?: AbortSignal) => {
      // An unknown viewer is already being read: there is nothing to confirm.
      if (scope === undefined) {
        throw new ViewerMoved();
      }
      const [room, links] = await read(signal);
      const now = viewerOf(room, links);
      const isSame =
        now !== undefined &&
        now.isHost === isHost &&
        scopeOf(now.catalogue) === scope;
      if (!isSame) {
        throw moved();
      }
    };

    return { confirm, guard, moved };
  }, [isHost, jamId, onMoved, scope]);

  return <Checks value={checks}>{children}</Checks>;
};
