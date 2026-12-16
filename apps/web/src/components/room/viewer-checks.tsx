import type { ReactNode } from "react";
import { createContext, use, useMemo } from "react";

import { hasCode, retryUnlessRefused } from "@/components/jams/request";
import type { Asking } from "@/sync/jam-session";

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
   * the room showed when the request left: the room reads the viewer again.
   */
  readonly guard: <T>(request: Promise<T>) => Promise<T>;
  /**
   * Notes the viewer a request is made for. What it returns is for an answer
   * that shows the viewer was someone else: it has the room read the viewer
   * again, and gives what to throw.
   */
  readonly watch: () => () => ViewerMoved;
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
  /**
   * Notes what the room shows as a request leaves. What it returns is for the
   * answer showing that the room's idea of the viewer was out of date.
   */
  readonly asking: Asking;
  readonly children: ReactNode;
}

export const ViewerChecksProvider = ({
  asking,
  children,
}: ViewerChecksProviderProps) => {
  const checks = useMemo<ViewerChecks>(() => {
    const watch = () => {
      const refused = asking();

      return () => {
        refused();
        return new ViewerMoved();
      };
    };
    const guard = async <T,>(request: Promise<T>): Promise<T> => {
      const refused = asking();
      try {
        return await request;
      } catch (error) {
        if (hasCode(error, "FORBIDDEN")) {
          refused();
        }
        throw error;
      }
    };

    return { guard, watch };
  }, [asking]);

  return <Checks value={checks}>{children}</Checks>;
};
