import { Button } from "@unisson/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@unisson/ui/components/empty";
import { EraserIcon } from "lucide-react";

/** Three result cards fanned out, the front one in focus: results, but none. */
const SearchEmptyIllustration = () => (
  <div aria-hidden="true" className="relative isolate h-11 w-20">
    <div className="bg-muted/50 border-border/40 dark:bg-muted/25 absolute right-2 bottom-1.5 left-2 flex h-4 items-center gap-1.5 border px-2">
      <div className="bg-muted-foreground/10 size-2 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="bg-muted-foreground/10 h-1 w-full" />
        <div className="bg-muted-foreground/8 h-1 w-2/3" />
      </div>
    </div>

    <div className="bg-muted/70 border-border/50 dark:bg-muted/40 absolute right-1 bottom-4 left-1 flex h-4 items-center gap-1.5 border px-2">
      <div className="bg-muted-foreground/12 size-2 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="bg-muted-foreground/12 h-1 w-full" />
        <div className="bg-muted-foreground/10 h-1 w-3/4" />
      </div>
    </div>

    <div className="bg-background border-border absolute inset-x-0 bottom-6 flex h-5 items-center gap-2 border px-2 shadow-sm">
      <div className="bg-muted size-3 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="bg-muted h-1.5 w-full" />
        <div className="bg-muted/70 h-1 w-3/5" />
      </div>
    </div>
  </div>
);

export interface SearchEmptyProps {
  readonly onClear: () => void;
  /** The service whose catalogue was searched. */
  readonly service: string;
  readonly term: string;
}

export const SearchEmpty = ({ onClear, service, term }: SearchEmptyProps) => (
  <Empty className="flex-none gap-4 border-0 p-6 wrap-anywhere md:p-6">
    <EmptyHeader className="gap-3">
      <EmptyMedia className="mb-0">
        <SearchEmptyIllustration />
      </EmptyMedia>

      <div className="flex flex-col items-center gap-1">
        <EmptyTitle>Aucun résultat</EmptyTitle>
        <EmptyDescription className="text-xs/relaxed">
          Rien ne correspond à « {term} » sur {service}.
        </EmptyDescription>
      </div>
    </EmptyHeader>

    <EmptyContent className="gap-0">
      <Button onClick={onClear} size="sm" type="button" variant="outline">
        <EraserIcon aria-hidden="true" data-icon="inline-start" />
        <span className="truncate">Effacer la recherche</span>
      </Button>
    </EmptyContent>
  </Empty>
);
