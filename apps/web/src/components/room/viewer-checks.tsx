import type { ReactNode } from "react";
import { createContext, use, useMemo } from "react";

import { hasCode, retryUnlessRefused } from "@/components/jams/request";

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

/**
 * The jam's stream tells the room who is looking, as it changes. It does not
 * carry the member's links, which another device may change too. These checks
 * tie a request to the viewer it was made for where the stream cannot.
 */
export interface ViewerChecks {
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
  /** Called when something shows the room's idea of the viewer is out of date. */
  readonly onMoved: () => void;
}

export const ViewerChecksProvider = ({
  children,
  onMoved,
}: ViewerChecksProviderProps) => {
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

    return { guard, moved };
  }, [onMoved]);

  return <Checks value={checks}>{children}</Checks>;
};
