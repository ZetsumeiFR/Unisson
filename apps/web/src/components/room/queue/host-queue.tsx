import type { Announcements, UniqueIdentifier } from "@dnd-kit/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@unisson/ui/components/button";
import { cn } from "@unisson/ui/lib/utils";
import { GripVerticalIcon } from "lucide-react";
import type { RefObject } from "react";
import { useCallback, useId, useMemo } from "react";
import { toast } from "sonner";

import { failureCause, hasCode } from "@/components/jams/request";
import type { SortableCommitMeta } from "@/components/reui/sortable";
import {
  Sortable,
  SortableItem,
  SortableItemHandle,
} from "@/components/reui/sortable";
import { useViewerChecks, ViewerMoved } from "@/components/room/viewer-checks";
import { orpc } from "@/utils/orpc";

import type { Queue, QueueEntry } from "./queue-data";
import { entryTitle, rereadQueue, scopedQueueKey } from "./queue-data";
import { CurrentRow, ROWS } from "./queue-list";
import { QueueRow } from "./queue-row";
import { RemoveTrack } from "./remove-track";

const REORDER_HINT =
  "Espace ou Entrée pour saisir le morceau, les flèches pour le déplacer, Espace ou Entrée pour le déposer, Échap pour annuler.";

/**
 * The kit gives every sortable row a button's role and a tab stop. A queue row
 * holds two real buttons instead, the grip that takes the drag from the
 * keyboard and the one that removes the track, so the row stays a list item.
 */
const LIST_ITEM = {
  "aria-describedby": undefined,
  "aria-disabled": undefined,
  "aria-pressed": undefined,
  "aria-roledescription": undefined,
  role: undefined,
  tabIndex: undefined,
} as const;

const entryId = (entry: QueueEntry): string => entry.id;

const moveFailure = (error: unknown): string => {
  if (hasCode(error, "FORBIDDEN")) {
    return "Seul l'hôte peut réordonner la file.";
  }
  if (hasCode(error, "CONFLICT", "BAD_REQUEST")) {
    return "La file a changé entre-temps : la voici à jour.";
  }
  return failureCause(error, "Le nouvel ordre n'a pas pu être enregistré.");
};

interface SortableRowProps {
  /** Set by the kit on the copy it draws under the pointer. */
  readonly className?: string;
  readonly entry: QueueEntry;
  readonly focusAfterRef: RefObject<HTMLElement | null>;
  readonly hintId: string;
  readonly jamId: string;
  /** Read by the kit to find the row being dragged. */
  readonly value: string;
  readonly version: number;
}

const SortableRow = ({
  className,
  entry,
  focusAfterRef,
  hintId,
  jamId,
  value,
  version,
}: SortableRowProps) => {
  const title = entryTitle(entry);

  return (
    // The copy under the pointer is drawn outside the list: without
    // `list-none` the browser would give that lone item a bullet.
    <SortableItem
      {...LIST_ITEM}
      className={cn("list-none", className)}
      render={<li />}
      value={value}
    >
      <QueueRow
        entry={entry}
        leading={
          <SortableItemHandle
            className="text-muted-foreground hover:text-foreground touch-none"
            render={
              <Button
                aria-describedby={hintId}
                aria-label={`Déplacer « ${title} »`}
                size="icon-sm"
                type="button"
                variant="ghost"
              />
            }
          >
            <GripVerticalIcon aria-hidden="true" />
          </SortableItemHandle>
        }
        listening
        trailing={
          <RemoveTrack
            focusAfterRef={focusAfterRef}
            itemId={entry.id}
            jamId={jamId}
            title={title}
            version={version}
          />
        }
      />
    </SortableItem>
  );
};

export interface HostQueueProps {
  /** Takes focus after a removal, when the row that had it is gone. */
  readonly focusAfterRef: RefObject<HTMLElement | null>;
  readonly jamId: string;
  readonly queue: Queue;
  /** Names the catalogue this copy of the queue was read for. */
  readonly scope: string;
}

/**
 * The queue of a host who listens: every upcoming track can be moved and
 * removed.
 */
export const HostQueue = ({
  focusAfterRef,
  jamId,
  queue,
  scope,
}: HostQueueProps) => {
  const queryClient = useQueryClient();
  const hintId = useId();
  const { upcoming, version } = queue;
  const checks = useViewerChecks();
  const { mutate } = useMutation(
    orpc.queue.move.mutationOptions({
      // An order is saved only for a host the server still takes for one.
      mutationFn: async (input) => {
        await checks.confirm();
        return checks.guard(orpc.queue.move.call(input));
      },
      onError: (error) => {
        // The room is reading again who is looking: it shows what changed.
        if (error instanceof ViewerMoved) {
          return;
        }
        toast.error("Ordre non enregistré", {
          description: moveFailure(error),
        });
      },
      // The order on screen was set before the answer: read the saved one.
      onSettled: () => {
        rereadQueue(queryClient, jamId);
      },
      // The next move must quote this version, even before that read lands.
      onSuccess: (saved) => {
        queryClient.setQueryData(scopedQueueKey(jamId, scope), (current) =>
          current ? { ...current, version: saved.version } : current
        );
      },
    })
  );

  const showOrder = useCallback(
    (next: QueueEntry[]) => {
      const shown = scopedQueueKey(jamId, scope);
      // A read in flight would put the previous order back on screen.
      queryClient.cancelQueries({ queryKey: shown });
      queryClient.setQueryData(shown, (current) =>
        current ? { ...current, upcoming: next } : current
      );
    },
    [jamId, queryClient, scope]
  );
  const saveOrder = useCallback(
    (next: QueueEntry[], { overIndex }: SortableCommitMeta<QueueEntry>) => {
      const moved = next[overIndex];
      if (!moved) {
        return;
      }
      mutate({
        beforeId: next[overIndex + 1]?.id ?? null,
        itemId: moved.id,
        jamId,
        qv: version,
      });
    },
    [jamId, mutate, version]
  );

  const accessibility = useMemo(() => {
    const titleOf = (id: UniqueIdentifier): string => {
      const entry = upcoming.find((candidate) => candidate.id === id);
      return entry ? entryTitle(entry) : "Ce morceau";
    };
    const placeOf = (id: UniqueIdentifier): string =>
      `position ${upcoming.findIndex((entry) => entry.id === id) + 1} sur ${upcoming.length}`;
    const announcements: Announcements = {
      onDragCancel: ({ active }) =>
        `Déplacement annulé : « ${titleOf(active.id)} » reste en ${placeOf(active.id)}.`,
      onDragEnd: ({ active, over }) =>
        `« ${titleOf(active.id)} » déposé en ${placeOf(over?.id ?? active.id)}.`,
      onDragOver: ({ active, over }) =>
        over ? `« ${titleOf(active.id)} » en ${placeOf(over.id)}.` : undefined,
      onDragStart: ({ active }) =>
        `« ${titleOf(active.id)} » saisi, ${placeOf(active.id)}.`,
    };

    return {
      announcements,
      screenReaderInstructions: { draggable: REORDER_HINT },
    };
  }, [upcoming]);

  return (
    <>
      <p className="sr-only" id={hintId}>
        {REORDER_HINT}
      </p>
      <Sortable
        accessibility={accessibility}
        className={ROWS}
        getItemValue={entryId}
        onValueChange={showOrder}
        onValueCommit={saveOrder}
        render={<ul />}
        value={upcoming}
      >
        {queue.current ? (
          <CurrentRow entry={queue.current} indented listening />
        ) : null}
        {upcoming.map((entry) => (
          <SortableRow
            entry={entry}
            focusAfterRef={focusAfterRef}
            hintId={hintId}
            jamId={jamId}
            key={entry.id}
            value={entry.id}
            version={version}
          />
        ))}
      </Sortable>
    </>
  );
};
