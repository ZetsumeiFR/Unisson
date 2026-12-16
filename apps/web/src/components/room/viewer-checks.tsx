import { useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { createContext, use, useMemo } from "react";

import { hasCode, retryUnlessRefused } from "@/components/jams/request";
import { LINKS_QUERY } from "@/components/providers/links-query";

import type { Viewer } from "./viewer";
import { catalogueOf, scopeOf } from "./viewer";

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
   * For an answer read from a catalogue that has storefronts: neither the
   * answer nor the stream names the storefront it was read for. Asks the
   * server for the member's links, now, and rejects with `ViewerMoved`
   * unless they still name the catalogue these checks stand for.
   */
  readonly confirmStorefront: () => Promise<void>;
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
  /** The viewer the room shows; unknown while it is being read. */
  readonly viewer: Viewer | undefined;
}

export const ViewerChecksProvider = ({
  children,
  onMoved,
  viewer,
}: ViewerChecksProviderProps) => {
  const queryClient = useQueryClient();
  const provider = viewer?.catalogue?.provider ?? null;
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
    const confirmStorefront = async () => {
      // Read into the copy the room watches: links that moved reach it too.
      const links = await queryClient.fetchQuery({
        ...LINKS_QUERY,
        staleTime: 0,
      });
      if (scopeOf(catalogueOf(provider, links)) !== scope) {
        throw moved();
      }
    };

    return { confirmStorefront, guard, moved };
  }, [onMoved, provider, queryClient, scope]);

  return <Checks value={checks}>{children}</Checks>;
};
