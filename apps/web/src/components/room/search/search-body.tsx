import {
  CommandGroup,
  CommandItem,
  CommandList,
} from "@unisson/ui/components/command";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { CircleAlertIcon, SearchIcon } from "lucide-react";

import { LoadFailure } from "@/components/jams/load-failure";
import { failureCause, hasCode } from "@/components/jams/request";
import { Alert, AlertDescription, AlertTitle } from "@/components/reui/alert";
import { REVEAL } from "@/lib/reveal";

import { SearchEmpty } from "./search-empty";
import type { FoundTrack } from "./search-result";
import { SearchResult } from "./search-result";

/** `catalog.search` refuses a shorter YouTube Music query. */
const ON_DEMAND_MIN_LENGTH = 3;

const SKELETON_ROWS = ["first", "second", "third", "fourth"] as const;
const HINT = "text-muted-foreground px-2 py-6 text-center text-xs text-pretty";

export type SearchView =
  | "idle"
  | "prompt"
  | "loading"
  | "error"
  | "empty"
  | "results";

interface SearchState {
  readonly isError: boolean;
  /** Whether the catalogue is asked only when the member says so. */
  readonly onDemand: boolean;
  readonly results: readonly FoundTrack[] | undefined;
  /** The query the catalogue was last asked. */
  readonly term: string;
  /** What the field holds now. */
  readonly typed: string;
}

export const viewOf = ({
  isError,
  onDemand,
  results,
  term,
  typed,
}: SearchState): SearchView => {
  if (typed === "") {
    return "idle";
  }
  if (term !== typed) {
    return onDemand ? "prompt" : "loading";
  }
  if (isError) {
    return "error";
  }
  if (!results) {
    return "loading";
  }
  return results.length === 0 ? "empty" : "results";
};

/** What a screen reader is told about the search, in step with the view. */
export const statusOf = (view: SearchView, count: number): string => {
  if (view === "loading") {
    return "Recherche en cours…";
  }
  if (view === "results") {
    return `${count} résultat${count > 1 ? "s" : ""}`;
  }
  if (view === "empty") {
    return "Aucun résultat";
  }
  return "";
};

const SearchSkeleton = () => (
  <div aria-hidden="true" className="flex flex-col">
    {SKELETON_ROWS.map((row) => (
      <div className="flex items-center gap-2 px-2 py-2" key={row}>
        <Skeleton className="size-9 shrink-0" />
        <div className="flex flex-1 flex-col gap-1.5">
          <Skeleton className="h-4 w-40 max-w-full" />
          <Skeleton className="h-3 w-28 max-w-full" />
        </div>
      </div>
    ))}
  </div>
);

interface SearchFailureProps {
  readonly error: unknown;
  readonly onRetry: () => void;
  readonly retrying: boolean;
}

const SearchFailure = ({ error, onRetry, retrying }: SearchFailureProps) => (
  <div className="p-2">
    {hasCode(error, "YOUTUBE_QUOTA_EXHAUSTED") ? (
      // Asking again cannot help before the quota resets, so no retry.
      <Alert className={REVEAL} variant="warning">
        <CircleAlertIcon aria-hidden="true" />
        <AlertTitle className="line-clamp-none">
          Quota YouTube atteint
        </AlertTitle>
        <AlertDescription className="text-foreground">
          <p className="text-pretty">
            Les recherches YouTube Music reprennent demain.
          </p>
        </AlertDescription>
      </Alert>
    ) : (
      <LoadFailure
        onRetry={onRetry}
        retrying={retrying}
        title="Recherche impossible"
      >
        {failureCause(error, "Le catalogue n'a pas répondu à la recherche.")}
      </LoadFailure>
    )}
  </div>
);

interface SearchOptionsProps {
  readonly jamId: string;
  readonly onNotice: (message: string) => void;
  readonly onSubmit: () => void;
  readonly results: readonly FoundTrack[];
  readonly typed: string;
  readonly view: SearchView;
}

/** What the list holds: the catalogue's answers, or the entry that asks for them. */
const SearchOptions = ({
  jamId,
  onNotice,
  onSubmit,
  results,
  typed,
  view,
}: SearchOptionsProps) => {
  if (view === "results") {
    return (
      <CommandGroup value="results">
        {results.map((track) => (
          <SearchResult
            jamId={jamId}
            key={track.id}
            onNotice={onNotice}
            track={track}
          />
        ))}
      </CommandGroup>
    );
  }
  if (view === "prompt" && Array.from(typed).length >= ON_DEMAND_MIN_LENGTH) {
    return (
      <CommandGroup value="search">
        <CommandItem onSelect={onSubmit} value="search">
          <SearchIcon aria-hidden="true" />
          <span className="min-w-0 wrap-anywhere">Rechercher « {typed} »</span>
        </CommandItem>
      </CommandGroup>
    );
  }
  return null;
};

interface SearchNoticeProps {
  readonly error: unknown;
  readonly onClear: () => void;
  readonly onDemand: boolean;
  readonly onRetry: () => void;
  readonly retrying: boolean;
  readonly service: string;
  readonly typed: string;
  readonly view: SearchView;
}

/** What stands in for the list while it has nothing to offer. */
const SearchNotice = ({
  error,
  onClear,
  onDemand,
  onRetry,
  retrying,
  service,
  typed,
  view,
}: SearchNoticeProps) => {
  if (view === "idle") {
    return (
      <p className={HINT}>
        {onDemand
          ? "Tape un titre, un artiste ou un album, puis appuie sur Entrée."
          : "Cherche un titre, un artiste ou un album."}
      </p>
    );
  }
  if (view === "prompt") {
    return Array.from(typed).length < ON_DEMAND_MIN_LENGTH ? (
      <p className={HINT}>Tape au moins {ON_DEMAND_MIN_LENGTH} caractères.</p>
    ) : null;
  }
  if (view === "loading") {
    return <SearchSkeleton />;
  }
  if (view === "error") {
    return (
      <SearchFailure error={error} onRetry={onRetry} retrying={retrying} />
    );
  }
  if (view === "empty") {
    return <SearchEmpty onClear={onClear} service={service} term={typed} />;
  }
  return null;
};

export interface SearchBodyProps {
  readonly error: unknown;
  readonly jamId: string;
  readonly onClear: () => void;
  readonly onDemand: boolean;
  readonly onNotice: (message: string) => void;
  readonly onRetry: () => void;
  readonly onSubmit: () => void;
  readonly results: readonly FoundTrack[];
  readonly retrying: boolean;
  /** The service whose catalogue is searched. */
  readonly service: string;
  readonly typed: string;
  readonly view: SearchView;
}

/**
 * The list stays mounted in every view, empty when it has nothing to pick:
 * the field always points at it, and the kit moves its highlight to the first
 * entry of a new list only when it saw the previous one leave. Text and
 * buttons sit beside it, since a listbox may hold options only.
 */
export const SearchBody = ({
  error,
  jamId,
  onClear,
  onDemand,
  onNotice,
  onRetry,
  onSubmit,
  results,
  retrying,
  service,
  typed,
  view,
}: SearchBodyProps) => (
  <>
    <CommandList
      aria-busy={view === "loading"}
      label={view === "prompt" ? "Recherche" : "Résultats"}
    >
      <SearchOptions
        jamId={jamId}
        onNotice={onNotice}
        onSubmit={onSubmit}
        results={results}
        typed={typed}
        view={view}
      />
    </CommandList>
    <SearchNotice
      error={error}
      onClear={onClear}
      onDemand={onDemand}
      onRetry={onRetry}
      retrying={retrying}
      service={service}
      typed={typed}
      view={view}
    />
  </>
);
