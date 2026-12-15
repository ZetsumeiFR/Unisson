import { useQuery } from "@tanstack/react-query";
import { Button } from "@unisson/ui/components/button";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { ListMusicIcon, PlusIcon } from "lucide-react";
import type { RefObject } from "react";
import { useCallback, useRef, useState } from "react";

import { tracks } from "@/components/jams/format";
import { ListEmpty } from "@/components/jams/list-empty";
import { LoadFailure } from "@/components/jams/load-failure";
import {
  Frame,
  FrameDescription,
  FrameHeader,
  FramePanel,
  FrameTitle,
} from "@/components/reui/frame";
import { TrackSearchDialog } from "@/components/room/search/track-search-dialog";
import type { PlusOutlineIconHandle } from "@/reui/icons/animated/outline/plus-outline";
import { PlusOutlineIcon } from "@/reui/icons/animated/outline/plus-outline";

import { HostQueue } from "./host-queue";
import type { Queue, Viewer } from "./queue-data";
import { queueOptions } from "./queue-data";
import { ReadOnlyQueue } from "./queue-list";

const SKELETON_ROWS = ["first", "second", "third"] as const;

const QueueSkeleton = () => (
  <div aria-busy="true" className="flex flex-col gap-0.5">
    <p className="sr-only" role="status">
      Chargement de la file d'attente…
    </p>
    {SKELETON_ROWS.map((row) => (
      <FramePanel className="p-0!" key={row}>
        <div className="flex items-center gap-3 px-3 py-2.5">
          <Skeleton className="size-9 shrink-0" />
          <div className="flex flex-1 flex-col gap-1.5">
            <Skeleton className="h-4 w-40 max-w-full" />
            <Skeleton className="h-3 w-24 max-w-full" />
          </div>
        </div>
      </FramePanel>
    ))}
  </div>
);

interface QueueBodyProps {
  readonly failed: boolean;
  readonly focusAfterRef: RefObject<HTMLElement | null>;
  readonly jamId: string;
  readonly onAdd: () => void;
  readonly onRetry: () => void;
  readonly queue: Queue | undefined;
  readonly retrying: boolean;
  readonly viewer: Viewer | undefined;
}

const QueueBody = ({
  failed,
  focusAfterRef,
  jamId,
  onAdd,
  onRetry,
  queue,
  retrying,
  viewer,
}: QueueBodyProps) => {
  if (failed) {
    return (
      <FramePanel>
        <LoadFailure onRetry={onRetry} retrying={retrying}>
          La file d'attente n'a pas pu être chargée.
        </LoadFailure>
      </FramePanel>
    );
  }
  // The rows depend on who is looking: wait for both answers.
  if (!(queue && viewer)) {
    return <QueueSkeleton />;
  }

  const listening = viewer.provider !== null;

  if (!queue.current && queue.upcoming.length === 0) {
    return (
      <FramePanel>
        {listening ? (
          <ListEmpty
            action={
              <Button className="max-w-full" onClick={onAdd} type="button">
                <PlusIcon aria-hidden="true" data-icon="inline-start" />
                <span className="truncate">Ajouter un morceau</span>
              </Button>
            }
            icon={ListMusicIcon}
            title="La file est vide"
          >
            Cherche un morceau dans ton catalogue pour lancer la file.
          </ListEmpty>
        ) : (
          <ListEmpty icon={ListMusicIcon} title="La file est vide">
            Les morceaux ajoutés par les membres du jam s'afficheront ici.
          </ListEmpty>
        )}
      </FramePanel>
    );
  }

  return viewer.isHost ? (
    <HostQueue
      focusAfterRef={focusAfterRef}
      jamId={jamId}
      listening={listening}
      queue={queue}
    />
  ) : (
    <ReadOnlyQueue listening={listening} queue={queue} />
  );
};

export interface QueuePanelProps {
  readonly jamId: string;
  /** Unknown until the jam itself has loaded. */
  readonly viewer: Viewer | undefined;
}

export const QueuePanel = ({ jamId, viewer }: QueuePanelProps) => {
  const queue = useQuery(queueOptions(jamId));
  // The kit draws the search dialog's title outside its popup, where it would
  // stay in the page as a heading once closed. So the dialog is mounted only
  // from its opening to the end of its closing animation.
  const [search, setSearch] = useState<"closed" | "open" | "closing">("closed");
  const titleRef = useRef<HTMLHeadingElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const iconRef = useRef<PlusOutlineIconHandle | null>(null);
  const { refetch } = queue;
  const handleRetry = useCallback(() => {
    refetch();
  }, [refetch]);
  const startIcon = useCallback(() => {
    iconRef.current?.startAnimation();
  }, []);
  const openSearch = useCallback(() => {
    setSearch("open");
  }, []);
  // The empty state's button goes away with the first track. Focus moves to
  // the header's button first, so closing the dialog returns it there.
  const openSearchFromEmpty = useCallback(() => {
    addRef.current?.focus();
    setSearch("open");
  }, []);
  const handleSearchOpenChange = useCallback((open: boolean) => {
    setSearch(open ? "open" : "closing");
  }, []);
  const handleSearchSettled = useCallback((open: boolean) => {
    if (!open) {
      setSearch("closed");
    }
  }, []);

  const count = queue.data
    ? queue.data.upcoming.length + (queue.data.current ? 1 : 0)
    : 0;
  const provider = viewer?.provider;

  return (
    <Frame spacing="sm">
      <FrameHeader>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="min-w-0 grow basis-24">
            <FrameTitle>
              <h3 ref={titleRef} tabIndex={-1}>
                File d'attente
              </h3>
            </FrameTitle>
            {count > 0 ? (
              <FrameDescription className="tabular-nums">
                {tracks(count)}
              </FrameDescription>
            ) : null}
          </div>
          {provider ? (
            <Button
              className="max-w-full"
              onClick={openSearch}
              onFocus={startIcon}
              onMouseEnter={startIcon}
              ref={addRef}
              size="sm"
              type="button"
            >
              <PlusOutlineIcon
                aria-hidden="true"
                data-icon="inline-start"
                ref={iconRef}
              />
              <span className="truncate">Ajouter un morceau</span>
            </Button>
          ) : null}
        </div>
      </FrameHeader>
      <QueueBody
        failed={queue.isError}
        focusAfterRef={titleRef}
        jamId={jamId}
        onAdd={openSearchFromEmpty}
        onRetry={handleRetry}
        queue={queue.data}
        retrying={queue.isFetching}
        viewer={viewer}
      />
      {provider && search !== "closed" ? (
        <TrackSearchDialog
          jamId={jamId}
          onOpenChange={handleSearchOpenChange}
          onOpenChangeComplete={handleSearchSettled}
          open={search === "open"}
          provider={provider}
        />
      ) : null}
    </Frame>
  );
};
