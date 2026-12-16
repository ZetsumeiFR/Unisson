import type { Announcements, UniqueIdentifier } from "@dnd-kit/core";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@unisson/ui/components/button";
import { cn } from "@unisson/ui/lib/utils";
import { GripVerticalIcon } from "lucide-react";
import type { RefObject } from "react";
import { useCallback, useId, useMemo, useState } from "react";
import { toast } from "sonner";

import { failureCause, hasCode } from "@/components/jams/request";
import type { SortableCommitMeta } from "@/components/reui/sortable";
import {
  Sortable,
  SortableItem,
  SortableItemHandle,
} from "@/components/reui/sortable";
import { useViewerChecks } from "@/components/room/viewer-checks";
import { orpc } from "@/utils/orpc";

import type { Queue, QueueEntry } from "./queue-data";
import { entryTitle } from "./queue-data";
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

/** The queue's tracks in the order the host has just given them. */
const inOrder = (
  entries: readonly QueueEntry[],
  ids: readonly string[]
): QueueEntry[] => {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));

  return ids.flatMap((id) => byId.get(id) ?? []);
};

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
  readonly disabled: boolean;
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
  disabled,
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
    // `list-none` the browser would give that lone item a bullet. The kit
    // dims a disabled row whole; a track stays readable, only its two
    // buttons go inert.
    <SortableItem
      {...LIST_ITEM}
      className={cn("list-none data-[disabled=true]:opacity-100", className)}
      disabled={disabled}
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
                disabled={disabled}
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
            disabled={disabled}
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
  /** The rows stay and stop answering while the server confirms the host. */
  readonly disabled: boolean;
  /** Takes focus after a removal, when the row that had it is gone. */
  readonly focusAfterRef: RefObject<HTMLElement | null>;
  readonly jamId: string;
  readonly queue: Queue;
}

/**
 * The queue of a host who listens: every upcoming track can be moved and
 * removed.
 */
export const HostQueue = ({
  disabled,
  focusAfterRef,
  jamId,
  queue,
}: HostQueueProps) => {
  const hintId = useId();
  const { upcoming, version } = queue;
  const checks = useViewerChecks();
  // The order the host has just set. It stands for the version of the queue
  // it was set on: the stream's next one, the saved order or someone else's
  // change, takes over as soon as it arrives.
  const [draft, setDraft] = useState<{
    readonly ids: readonly string[];
    readonly version: number;
  } | null>(null);
  const shown = useMemo(
    () =>
      draft?.version === version ? inOrder(upcoming, draft.ids) : [...upcoming],
    [draft, upcoming, version]
  );
  const { mutate } = useMutation(
    orpc.queue.move.mutationOptions({
      // A refusal has the room read again who is looking.
      mutationFn: (input) => checks.guard(orpc.queue.move.call(input)),
      onError: (error) => {
        setDraft(null);
        toast.error("Ordre non enregistré", {
          description: moveFailure(error),
        });
      },
    })
  );

  const showOrder = useCallback(
    (next: QueueEntry[]) => {
      setDraft({ ids: next.map(entryId), version });
    },
    [version]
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
      const entry = shown.find((candidate) => candidate.id === id);
      return entry ? entryTitle(entry) : "Ce morceau";
    };
    const placeOf = (id: UniqueIdentifier): string =>
      `position ${shown.findIndex((entry) => entry.id === id) + 1} sur ${shown.length}`;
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
  }, [shown]);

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
        value={shown}
      >
        {queue.current ? (
          <CurrentRow entry={queue.current} indented listening />
        ) : null}
        {shown.map((entry) => (
          <SortableRow
            disabled={disabled}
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
