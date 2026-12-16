import { Button } from "@unisson/ui/components/button";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { ListMusicIcon, PlusIcon } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { tracks } from "@/components/jams/format";
import { ListEmpty } from "@/components/jams/list-empty";
import {
  Frame,
  FrameDescription,
  FrameHeader,
  FramePanel,
  FrameTitle,
} from "@/components/reui/frame";
import { TrackSearchDialog } from "@/components/room/search/track-search-dialog";
import type { Viewer } from "@/components/room/viewer";
import type { PlusOutlineIconHandle } from "@/reui/icons/animated/outline/plus-outline";
import { PlusOutlineIcon } from "@/reui/icons/animated/outline/plus-outline";

import { HostQueue } from "./host-queue";
import type { Queue } from "./queue-data";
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

interface QueueFrameProps {
  /** Sits beside the title. */
  readonly action?: ReactNode;
  readonly children: ReactNode;
  /** How many tracks the queue holds, once it is known. */
  readonly count?: number;
  readonly titleRef?: RefObject<HTMLHeadingElement | null>;
}

const QueueFrame = ({
  action,
  children,
  count = 0,
  titleRef,
}: QueueFrameProps) => (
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
        {action}
      </div>
    </FrameHeader>
    {children}
  </Frame>
);

interface QueueBodyProps {
  readonly focusAfterRef: RefObject<HTMLElement | null>;
  readonly jamId: string;
  readonly onAdd: () => void;
  readonly queue: Queue;
  readonly viewer: Viewer;
}

const QueueBody = ({
  focusAfterRef,
  jamId,
  onAdd,
  queue,
  viewer,
}: QueueBodyProps) => {
  const listening = viewer.catalogue !== null;

  if (!queue.current && queue.upcoming.length === 0) {
    return (
      <FramePanel>
        {listening ? (
          <ListEmpty
            action={
              <Button
                className="max-w-full"
                disabled={!viewer.canAdd}
                onClick={onAdd}
                type="button"
              >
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

  // A host who listens keeps their grips while the stream is asked again:
  // they only stop answering until the server has confirmed the role.
  return viewer.isHost && listening ? (
    <HostQueue
      disabled={!viewer.canEdit}
      focusAfterRef={focusAfterRef}
      jamId={jamId}
      queue={queue}
    />
  ) : (
    <ReadOnlyQueue listening={listening} queue={queue} />
  );
};

interface ViewerQueueProps {
  /** The header's button, which takes the focus back when the search closes. */
  readonly addRef: RefObject<HTMLButtonElement | null>;
  /** Whether this view was last taken down under the control that had the focus. */
  readonly focusLostRef: RefObject<boolean>;
  readonly jamId: string;
  readonly onAdd: () => void;
  readonly queue: Queue;
  readonly titleRef: RefObject<HTMLHeadingElement | null>;
  readonly viewer: Viewer;
}

const ViewerQueue = ({
  addRef,
  focusLostRef,
  jamId,
  onAdd,
  queue,
  titleRef,
  viewer,
}: ViewerQueueProps) => {
  const iconRef = useRef<PlusOutlineIconHandle | null>(null);
  // The room takes this view down when the member's links change, until the
  // queue of their new catalogue arrives. When that happens under a control
  // that had the focus, the queue's title takes it once the queue is drawn
  // again, instead of leaving it nowhere.
  useLayoutEffect(() => {
    if (focusLostRef.current && document.activeElement === document.body) {
      titleRef.current?.focus();
    }
    focusLostRef.current = false;
    const frame = titleRef.current?.closest("[data-slot=frame]");
    return () => {
      // A confirmation opened from a row is drawn outside the frame, and goes
      // with it. While it waits for its answer its button is disabled, and
      // the browser may already have taken the focus from it.
      focusLostRef.current = Boolean(
        frame?.contains(document.activeElement) ||
          document.querySelector("[role=alertdialog]")
      );
    };
  }, [focusLostRef, titleRef]);
  const startIcon = useCallback(() => {
    iconRef.current?.startAnimation();
  }, []);
  // The empty state's button goes away with the first track. Focus moves to
  // the header's button first, so closing the dialog returns it there.
  const addFromEmpty = useCallback(() => {
    addRef.current?.focus();
    onAdd();
  }, [addRef, onAdd]);

  return (
    <QueueFrame
      action={
        viewer.catalogue ? (
          <Button
            className="max-w-full"
            disabled={!viewer.canAdd}
            onClick={onAdd}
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
        ) : null
      }
      count={queue.upcoming.length + (queue.current ? 1 : 0)}
      titleRef={titleRef}
    >
      <QueueBody
        focusAfterRef={titleRef}
        jamId={jamId}
        onAdd={addFromEmpty}
        queue={queue}
        viewer={viewer}
      />
    </QueueFrame>
  );
};

export interface QueuePanelProps {
  readonly jamId: string;
  /** In the viewer's own catalogue; unknown until the stream's first snapshot. */
  readonly queue: Queue | undefined;
  /**
   * Unknown until the stream's first snapshot and, for a member who listens,
   * their links; and again whenever those links change.
   */
  readonly viewer: Viewer | undefined;
}

/**
 * The queue is drawn once the viewer is known: its rows are those the server
 * read in the viewer's catalogue. Without a known viewer the panel offers
 * nothing to act on.
 */
export const QueuePanel = ({ jamId, queue, viewer }: QueuePanelProps) => {
  // The kit draws the search dialog's title outside its popup, where it would
  // stay in the page as a heading once closed. So the dialog is mounted only
  // from its opening to the end of its closing animation. Its state is kept
  // here, so that it stays open while the room reads again who is looking.
  const [search, setSearch] = useState<"closed" | "open" | "closing">("closed");
  const titleRef = useRef<HTMLHeadingElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const focusLostRef = useRef(false);
  const searchedRef = useRef(false);
  const openSearch = useCallback(() => {
    searchedRef.current = true;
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
  // A dialog gives the focus back to the button that opened it. That button
  // may be gone by then, redrawn or taken away with the member's service: the
  // header's button takes the focus if there is one, else the queue's title.
  // A frame later, once the dialog has had its turn.
  useEffect(() => {
    if (search !== "closed" || !searchedRef.current) {
      return;
    }
    searchedRef.current = false;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body) {
        (addRef.current ?? titleRef.current)?.focus();
      }
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [search]);
  // A spectator has no catalogue to search: a search left open closes.
  const isSpectating = viewer !== undefined && viewer.catalogue === null;

  return (
    <>
      {viewer && queue ? (
        <ViewerQueue
          addRef={addRef}
          focusLostRef={focusLostRef}
          jamId={jamId}
          onAdd={openSearch}
          queue={queue}
          titleRef={titleRef}
          viewer={viewer}
        />
      ) : (
        <QueueFrame titleRef={titleRef}>
          <QueueSkeleton />
        </QueueFrame>
      )}
      {search === "closed" ? null : (
        <TrackSearchDialog
          jamId={jamId}
          onOpenChange={handleSearchOpenChange}
          onOpenChangeComplete={handleSearchSettled}
          open={search === "open" && !isSpectating}
          viewer={viewer}
        />
      )}
    </>
  );
};
