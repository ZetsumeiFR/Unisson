import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@unisson/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@unisson/ui/components/empty";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemTitle,
} from "@unisson/ui/components/item";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { AudioLinesIcon, ChevronRightIcon, PlusIcon } from "lucide-react";
import { useCallback } from "react";

import { Badge } from "@/components/reui/badge";
import { IconStack } from "@/components/reui/icon-stack";
import { orpc } from "@/utils/orpc";

import { formatDay, participants, ROLE_LABELS } from "./format";
import { LoadFailure } from "./load-failure";
import { INLINE_ERROR } from "./request";

const SKELETON_ROWS = ["first", "second", "third"] as const;

/**
 * A row's hover fill reaches past its text by the row's own padding; pulling
 * the list out by that much keeps the names level with the panel's title.
 */
const ROWS = "-mx-3 flex flex-col gap-1";

/** The rows while `jam.listMine` has not answered, in the rows' own layout. */
const JamListSkeleton = () => (
  <div aria-busy="true" className={ROWS}>
    <p className="sr-only" role="status">
      Chargement de tes jams…
    </p>
    {SKELETON_ROWS.map((row) => (
      <div className="flex items-center gap-2.5 px-3 py-2.5" key={row}>
        <div className="flex flex-1 flex-col gap-2">
          <Skeleton className="h-4 w-40 max-w-full" />
          <Skeleton className="h-3 w-56 max-w-full" />
        </div>
        <Skeleton className="h-4 w-14" />
      </div>
    ))}
  </div>
);

interface JamListEmptyProps {
  readonly onCreate: () => void;
}

/** No jam yet: what one is for, and the way to start the first. */
const JamListEmpty = ({ onCreate }: JamListEmptyProps) => (
  <Empty className="gap-7 border-0 px-0 py-8 md:px-0 md:py-12">
    <EmptyHeader className="max-w-md gap-4">
      <EmptyMedia className="mb-0">
        <IconStack aria-hidden="true" className="h-24 w-22">
          <AudioLinesIcon className="size-5" />
        </IconStack>
      </EmptyMedia>

      <div className="flex flex-col items-center gap-2">
        <EmptyTitle className="text-2xl font-semibold tracking-tight">
          Aucun jam pour l'instant
        </EmptyTitle>
        <EmptyDescription className="max-w-100 text-sm/relaxed">
          Crée ton premier jam, puis invite tes amis avec un lien ou un QR code.
        </EmptyDescription>
      </div>
    </EmptyHeader>

    <EmptyContent className="max-w-none gap-0">
      <div className="flex w-full flex-wrap items-center justify-center gap-2">
        <Button className="max-w-full" onClick={onCreate} type="button">
          <PlusIcon aria-hidden="true" data-icon="inline-start" />
          <span className="truncate">Créer un jam</span>
        </Button>
      </div>
    </EmptyContent>
  </Empty>
);

export interface JamListProps {
  /** Opens the creation dialog: the empty state's one action. */
  readonly onCreate: () => void;
}

/** The jams the signed-in user hosts or has joined, most recent first. */
export const JamList = ({ onCreate }: JamListProps) => {
  const jams = useQuery(orpc.jam.listMine.queryOptions({ meta: INLINE_ERROR }));
  const { refetch } = jams;
  const handleRetry = useCallback(() => {
    refetch();
  }, [refetch]);

  if (jams.isError) {
    return (
      <LoadFailure onRetry={handleRetry} retrying={jams.isFetching}>
        Tes jams n'ont pas pu être chargés.
      </LoadFailure>
    );
  }
  // Until the read has answered, nothing is known: not even that there is none.
  if (!jams.isSuccess) {
    return <JamListSkeleton />;
  }
  if (jams.data.length === 0) {
    return <JamListEmpty onCreate={onCreate} />;
  }

  return (
    <ul className={ROWS}>
      {jams.data.map((jam) => (
        <li key={jam.id}>
          <Item
            render={<Link params={{ jamId: jam.id }} to="/jams/$jamId" />}
            size="sm"
          >
            <ItemContent className="min-w-0">
              {/* A name is never cut: a long one wraps and its badge follows
                  the last word. The space keeps the two apart for a screen
                  reader, which would otherwise read them as one word. */}
              <ItemTitle className="line-clamp-none max-w-full">
                <span>{jam.name}</span>{" "}
                <Badge className="ms-1 align-middle" variant="outline">
                  {ROLE_LABELS[jam.role]}
                </Badge>
              </ItemTitle>
              <p className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs tabular-nums">
                <span>{participants(jam.memberCount)}</span>
                <span
                  aria-hidden="true"
                  className="bg-muted-foreground/40 size-1 shrink-0 rounded-full"
                />
                <span>
                  Créé le{" "}
                  <time dateTime={jam.createdAt.toISOString()}>
                    {formatDay(jam.createdAt)}
                  </time>
                </span>
              </p>
            </ItemContent>
            <ItemActions className="text-muted-foreground max-w-full min-w-0">
              <span className="truncate">Ouvrir</span>
              <ChevronRightIcon aria-hidden="true" className="size-4" />
            </ItemActions>
          </Item>
        </li>
      ))}
    </ul>
  );
};
