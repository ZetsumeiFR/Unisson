import { hasCode } from "@/components/jams/request";
import type { Catalogue, Viewer } from "@/components/room/viewer";
import { scopeOf } from "@/components/room/viewer";
import type { ViewerMoved } from "@/components/room/viewer-checks";
import { retryUnlessMoved } from "@/components/room/viewer-checks";

/** How long a catalogue's answer to a query is shown again without asking. */
const FRESH_MS = 60_000;

/**
 * Spotify and Apple Music are searched as the member types. YouTube Music is
 * searched when the member says so and at no other time, since each search
 * there spends a daily quota.
 */
export type SearchMode = "as-typed" | "on-demand";

export interface SearchPlan {
  /** The member's catalogue: the one searched. */
  readonly catalogue: Catalogue;
  readonly mode: SearchMode;
}

/**
 * What the search may do for a viewer. Nothing (`null`) unless the jam's
 * stream, as it stands now, holds the member on a catalogue: not while the
 * viewer is unknown, not while the stream is being asked again, not for a
 * spectator. Words are sent as they are typed only to Spotify and Apple
 * Music.
 */
export const searchPlan = (viewer: Viewer | undefined): SearchPlan | null => {
  if (!(viewer?.canAdd && viewer.catalogue)) {
    return null;
  }
  const { catalogue } = viewer;

  return {
    catalogue,
    mode: catalogue.provider === "youtube_music" ? "on-demand" : "as-typed",
  };
};

/** The words a search goes out with: those typed once typing pauses, or only those submitted. */
export const termOf = (
  mode: SearchMode,
  words: { readonly paused: string; readonly submitted: string }
): string => (mode === "on-demand" ? words.submitted : words.paused);

/**
 * What is asked of the server. It names the catalogue the words are meant
 * for: the server searches the catalogue the member is on when the request
 * arrives, which another device may have changed a moment ago, and refuses
 * the request rather than search another.
 */
export const searchRequest = (
  jamId: string,
  { provider, storefront }: Catalogue,
  term: string
) => ({ expect: { provider, storefront }, jamId, q: term });

export type SearchRequest = ReturnType<typeof searchRequest>;

/** An answer is filed under the catalogue it was asked of, and only there. */
export const searchKey = (jamId: string, catalogue: Catalogue, term: string) =>
  ["catalog", "search", jamId, scopeOf(catalogue), term] as const;

const AS_TYPED = { retry: retryUnlessMoved, staleTime: FRESH_MS } as const;
/**
 * Not on a return to the window, not after a failure, and not twice for the
 * same words.
 */
const ON_DEMAND = {
  refetchOnMount: false,
  refetchOnReconnect: false,
  refetchOnWindowFocus: false,
  retry: false,
  retryOnMount: false,
  staleTime: Number.POSITIVE_INFINITY,
} as const;

export interface SearchQueryParams<
  Track extends { readonly provider: string },
> {
  /** Sends the request. */
  readonly ask: (
    request: SearchRequest,
    signal: AbortSignal
  ) => Promise<readonly Track[]>;
  readonly jamId: string;
  readonly plan: SearchPlan;
  readonly term: string;
  /**
   * Notes the viewer the search goes out for. What it returns has the room
   * read the viewer again, and gives what to throw.
   */
  readonly watch: () => () => ViewerMoved;
}

/**
 * One search of the member's catalogue. Its answer is kept only when the
 * server searched the catalogue it was asked for: a refusal on that ground,
 * or an answer from another service, means the member moved.
 */
export const searchQuery = <Track extends { readonly provider: string }>({
  ask,
  jamId,
  plan: { catalogue, mode },
  term,
  watch,
}: SearchQueryParams<Track>) => ({
  enabled: term !== "",
  queryFn: async ({ signal }: { readonly signal: AbortSignal }) => {
    const moved = watch();
    let found: readonly Track[];
    try {
      found = await ask(searchRequest(jamId, catalogue, term), signal);
    } catch (error) {
      if (hasCode(error, "CONFLICT")) {
        throw moved();
      }
      throw error;
    }
    if (found.some((track) => track.provider !== catalogue.provider)) {
      throw moved();
    }
    return found;
  },
  queryKey: searchKey(jamId, catalogue, term),
  ...(mode === "on-demand" ? ON_DEMAND : AS_TYPED),
});
