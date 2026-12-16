import { useQuery } from "@tanstack/react-query";
import { Button } from "@unisson/ui/components/button";
import {
  Command,
  CommandDialog,
  CommandInput,
} from "@unisson/ui/components/command";
import { DialogClose } from "@unisson/ui/components/dialog";
import { useCallback, useRef, useState } from "react";

import type { ProviderId } from "@/components/app-shell/provider-logo";
import { ProviderLogo } from "@/components/app-shell/provider-logo";
import { INLINE_ERROR, retryUnlessRefused } from "@/components/jams/request";
import { SERVICES } from "@/components/providers/services";
import { useViewerRecheck } from "@/components/room/use-viewer-recheck";
import type { Catalogue } from "@/components/room/viewer";
import { scopeOf } from "@/components/room/viewer";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { orpc } from "@/utils/orpc";

import { SearchList, SearchNotice, statusOf, viewOf } from "./search-body";
import type { FoundTrack } from "./search-result";

/** A catalogue is asked once typing has paused this long. */
const TYPING_PAUSE_MS = 300;
/** How long a catalogue's answer to a query is shown again without asking. */
const FRESH_MS = 60_000;
/** Spotify's guidelines forbid its icon below 21 px. */
const ATTRIBUTION_SIZE = 21;

const NO_RESULTS: readonly FoundTrack[] = [];

/**
 * Whether an answer came from another service than the one searched, as when
 * the member changes service on another device while this search is open.
 */
const isForeign = (
  tracks: readonly FoundTrack[] | undefined,
  provider: ProviderId
): boolean => tracks?.some((track) => track.provider !== provider) ?? false;

interface TrackSearchProps {
  /** The member's catalogue: the one searched. */
  readonly catalogue: Catalogue;
  readonly jamId: string;
}

/**
 * Mounted with the dialog's popup, so each opening starts from an empty
 * search. Spotify and Apple Music are searched as the member types; YouTube
 * Music only when asked, since each search there spends a daily quota.
 */
const TrackSearch = ({ catalogue, jamId }: TrackSearchProps) => {
  const { provider } = catalogue;
  const [draft, setDraft] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [notice, setNotice] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const onDemand = provider === "youtube_music";
  const typed = draft.trim();
  const paused = useDebouncedValue(typed, TYPING_PAUSE_MS);
  const term = onDemand ? submitted : paused;
  const input = { jamId, q: term };
  const fresh = onDemand ? Number.POSITIVE_INFINITY : FRESH_MS;
  const search = useQuery(
    orpc.catalog.search.queryOptions({
      enabled: term !== "",
      input,
      meta: INLINE_ERROR,
      // An answer is kept under the catalogue it was asked of.
      queryKey: [
        ...orpc.catalog.search.queryKey({ input }),
        scopeOf(catalogue),
      ],
      // A YouTube Music search is never repeated on its own.
      retry: onDemand ? false : retryUnlessRefused,
      // An answer from another service is never the one to show again.
      staleTime: ({ state }) => (isForeign(state.data, provider) ? 0 : fresh),
    })
  );
  const { refetch } = search;
  const foreign = isForeign(search.data, provider);
  useViewerRecheck(jamId, foreign);
  const results = foreign ? undefined : search.data;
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
    isError: search.isError,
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
      <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t px-2 py-1.5 text-xs">
        <span className="flex min-w-0 items-center gap-2">
          <ProviderLogo provider={provider} size={ATTRIBUTION_SIZE} />
          <span className="min-w-0">{caption}</span>
        </span>
        <DialogClose render={<Button size="xs" variant="ghost" />}>
          <span className="truncate">Fermer</span>
        </DialogClose>
      </div>
    </div>
  );
};

export interface TrackSearchDialogProps {
  /** The member's catalogue: the one searched. */
  readonly catalogue: Catalogue;
  readonly jamId: string;
  readonly onOpenChange: (open: boolean) => void;
  /** Called once the opening or closing animation has ended. */
  readonly onOpenChangeComplete: (open: boolean) => void;
  readonly open: boolean;
}

export const TrackSearchDialog = ({
  catalogue,
  jamId,
  onOpenChange,
  onOpenChangeComplete,
  open,
}: TrackSearchDialogProps) => (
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
    <TrackSearch catalogue={catalogue} jamId={jamId} key={scopeOf(catalogue)} />
  </CommandDialog>
);
