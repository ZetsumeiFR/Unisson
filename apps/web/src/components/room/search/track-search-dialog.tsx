import { useQuery } from "@tanstack/react-query";
import { Button } from "@unisson/ui/components/button";
import {
  Command,
  CommandDialog,
  CommandInput,
} from "@unisson/ui/components/command";
import { DialogClose } from "@unisson/ui/components/dialog";
import { Skeleton } from "@unisson/ui/components/skeleton";
import type { ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  ATTRIBUTION_SIZE,
  ProviderLogo,
} from "@/components/app-shell/provider-logo";
import { INLINE_ERROR } from "@/components/jams/request";
import { SERVICES } from "@/components/providers/services";
import type { Viewer } from "@/components/room/viewer";
import { scopeOf } from "@/components/room/viewer";
import { useViewerChecks, ViewerMoved } from "@/components/room/viewer-checks";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { orpc } from "@/utils/orpc";

import {
  SearchList,
  SearchNotice,
  SearchSkeleton,
  statusOf,
  viewOf,
} from "./search-body";
import type { SearchPlan, SearchRequest } from "./search-plan";
import { searchPlan, searchQuery, termOf } from "./search-plan";
import type { FoundTrack } from "./search-result";

/** A catalogue is asked once typing has paused this long. */
const TYPING_PAUSE_MS = 300;

const NO_RESULTS: readonly FoundTrack[] = [];

interface SearchFooterProps {
  /** The service searched. */
  readonly children?: ReactNode;
}

/**
 * « Fermer » sits outside `Command`, which takes the Enter key from anything
 * inside it.
 */
const SearchFooter = ({ children }: SearchFooterProps) => (
  <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t px-2 py-1.5 text-xs">
    <span className="flex min-w-0 items-center gap-2">{children}</span>
    <DialogClose render={<Button size="xs" variant="ghost" />}>
      <span className="truncate">Fermer</span>
    </DialogClose>
  </div>
);

/**
 * Stands in for the search while the jam's stream is asked again: no catalogue
 * is searched before the server has said which one is the member's.
 */
const SearchOnHold = () => (
  <div aria-busy="true" className="flex min-w-0 flex-col">
    <div className="border-b">
      <Skeleton className="h-8 w-full" />
    </div>
    <SearchSkeleton />
    <p className="sr-only" role="status">
      Vérification de ton service…
    </p>
    <SearchFooter />
  </div>
);

interface TrackSearchProps {
  readonly jamId: string;
  /** The member's catalogue, and when it is asked. */
  readonly plan: SearchPlan;
}

/**
 * Mounted with the dialog's popup, so each opening starts from an empty
 * search. Spotify and Apple Music are searched as the member types; YouTube
 * Music only when asked, since each search there spends a daily quota.
 */
const TrackSearch = ({ jamId, plan }: TrackSearchProps) => {
  const { provider } = plan.catalogue;
  const { guard, watch } = useViewerChecks();
  const [draft, setDraft] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [notice, setNotice] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const onDemand = plan.mode === "on-demand";
  const typed = draft.trim();
  const paused = useDebouncedValue(typed, TYPING_PAUSE_MS);
  const term = termOf(plan.mode, { paused, submitted });
  const ask = useCallback(
    (request: SearchRequest, signal: AbortSignal) =>
      guard(orpc.catalog.search.call(request, { signal })),
    [guard]
  );
  const search = useQuery({
    ...searchQuery({ ask, jamId, plan, term, watch }),
    meta: INLINE_ERROR,
  });
  const { refetch } = search;
  // A search that found the member moved has not failed: the room is reading
  // them again, and the search starts over.
  const isFailed = search.isError && !(search.error instanceof ViewerMoved);
  const results = search.data;
  // The field takes the focus when a search starts over, as when the dialog
  // opens. Two frames later: when the field that had the focus goes, the
  // dialog moves the focus to its popup, at once and again on the next frame.
  // On opening, the dialog has by then noted where the focus was, to give it
  // back on closing.
  useEffect(() => {
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, []);
  const handleSubmit = useCallback(() => {
    setSubmitted(typed);
  }, [typed]);
  const handleClear = useCallback(() => {
    setDraft("");
    inputRef.current?.focus();
  }, []);
  const handleRetry = useCallback(() => {
    refetch();
  }, [refetch]);

  const service =
    SERVICES.find((entry) => entry.logo === provider)?.name ?? "ton service";
  const caption = onDemand ? "Recherche limitée (quota YouTube)" : service;
  const view = viewOf({
    isError: isFailed,
    onDemand,
    results,
    term,
    typed,
  });

  return (
    <div className="flex min-w-0 flex-col">
      {/* The kit takes Enter and the arrow keys from anything inside
          `Command`. It holds the field and the list only, so that a button
          below keeps its own keys. */}
      <Command label="Recherche de morceaux" shouldFilter={false}>
        {/* Stretched to its row: as shipped, the field is one line of text tall. */}
        <CommandInput
          className="self-stretch"
          enterKeyHint={onDemand ? "search" : undefined}
          onValueChange={setDraft}
          ref={inputRef}
          value={draft}
        />
        <SearchList
          jamId={jamId}
          onNotice={setNotice}
          onSubmit={handleSubmit}
          results={results ?? NO_RESULTS}
          typed={typed}
          view={view}
        />
      </Command>
      <SearchNotice
        error={search.error}
        onClear={handleClear}
        onDemand={onDemand}
        onRetry={handleRetry}
        retrying={search.isFetching}
        service={service}
        typed={typed}
        view={view}
      />
      <p className="sr-only" role="status">
        {statusOf(view, results?.length ?? 0)}
      </p>
      <p className="sr-only" role="status">
        {notice}
      </p>
      <SearchFooter>
        <ProviderLogo provider={provider} size={ATTRIBUTION_SIZE} />
        <span className="min-w-0">{caption}</span>
      </SearchFooter>
    </div>
  );
};

export interface TrackSearchDialogProps {
  readonly jamId: string;
  readonly onOpenChange: (open: boolean) => void;
  /** Called once the opening or closing animation has ended. */
  readonly onOpenChangeComplete: (open: boolean) => void;
  readonly open: boolean;
  /** Unknown while the member's view of the jam is being read. */
  readonly viewer: Viewer | undefined;
}

export const TrackSearchDialog = ({
  jamId,
  onOpenChange,
  onOpenChangeComplete,
  open,
  viewer,
}: TrackSearchDialogProps) => {
  const plan = searchPlan(viewer);

  return (
    <CommandDialog
      className="sm:max-w-lg"
      description="Cherche un morceau dans ton catalogue, puis ajoute-le à la file d'attente."
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
      open={open}
      title="Ajouter un morceau"
    >
      {/* Keyed by catalogue: nothing typed or found for one outlives a change
          of service. */}
      {plan ? (
        <TrackSearch jamId={jamId} key={scopeOf(plan.catalogue)} plan={plan} />
      ) : (
        <SearchOnHold />
      )}
    </CommandDialog>
  );
};
