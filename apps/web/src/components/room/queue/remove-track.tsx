import { useMutation } from "@tanstack/react-query";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@unisson/ui/components/alert-dialog";
import { Button } from "@unisson/ui/components/button";
import { Spinner } from "@unisson/ui/components/spinner";
import { cn } from "@unisson/ui/lib/utils";
import { Trash2Icon, XIcon } from "lucide-react";
import type { RefObject } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { failureCause, hasCode } from "@/components/jams/request";
import { useViewerChecks } from "@/components/room/viewer-checks";
import { REVEAL } from "@/lib/reveal";
import { orpc } from "@/utils/orpc";

const removeFailure = (error: unknown): string => {
  if (hasCode(error, "FORBIDDEN")) {
    return "Seul l'hôte peut retirer un morceau.";
  }
  if (hasCode(error, "CONFLICT")) {
    return "La file a changé entre-temps. Réessaie.";
  }
  if (hasCode(error, "BAD_REQUEST")) {
    return "Ce morceau ne peut plus être retiré.";
  }
  return failureCause(error, "Le morceau n'a pas pu être retiré. Réessaie.");
};

export interface RemoveTrackProps {
  /**
   * The row stops answering while the server confirms the host, and so does
   * a confirmation already open: it stays, and removes nothing until then.
   */
  readonly disabled: boolean;
  /** Takes focus after a removal, when the row and its button are gone. */
  readonly focusAfterRef: RefObject<HTMLElement | null>;
  readonly itemId: string;
  readonly jamId: string;
  readonly title: string;
  /** The queue version this row was read at. */
  readonly version: number;
}

export const RemoveTrack = ({
  disabled,
  focusAfterRef,
  itemId,
  jamId,
  title,
  version,
}: RemoveTrackProps) => {
  const [open, setOpen] = useState(false);
  const [isRemoved, setIsRemoved] = useState(false);
  const openRef = useRef<boolean>(false);
  const checks = useViewerChecks();
  const { error, isError, isPending, mutate, reset } = useMutation(
    orpc.queue.remove.mutationOptions({
      // A refusal has the room read again who is looking.
      mutationFn: (input) => checks.guard(orpc.queue.remove.call(input)),
      onSuccess: () => {
        setIsRemoved(true);
        openRef.current = false;
        setOpen(false);
      },
    })
  );
  // The stream may take the row away before the request's own answer lands.
  // The confirmation goes with the row: the focus it held goes to the queue.
  useEffect(
    () => () => {
      if (openRef.current) {
        focusAfterRef.current?.focus();
      }
    },
    [focusAfterRef]
  );

  const handleOpenChange = useCallback(
    (next: boolean) => {
      // A confirmation cannot be dismissed while its request runs.
      if (isPending) {
        return;
      }
      if (next) {
        reset();
        setIsRemoved(false);
      }
      openRef.current = next;
      setOpen(next);
    },
    [isPending, reset]
  );
  const handleConfirm = useCallback(() => {
    mutate({ jamId, itemId, qv: version });
  }, [itemId, jamId, mutate, version]);

  return (
    <AlertDialog onOpenChange={handleOpenChange} open={open}>
      <AlertDialogTrigger
        disabled={disabled}
        render={
          <Button
            aria-label={`Retirer « ${title} » de la file`}
            size="icon-sm"
            variant="ghost"
          />
        }
      >
        <XIcon aria-hidden="true" />
      </AlertDialogTrigger>
      {/* `true` keeps the default: back to the button that opened it. */}
      <AlertDialogContent
        className="grid-cols-1 wrap-anywhere"
        finalFocus={isRemoved ? focusAfterRef : true}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Retirer ce morceau ?</AlertDialogTitle>
          <AlertDialogDescription>
            « {title} » quittera la file d'attente de tous les participants.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {isError ? (
          <p className={cn("text-destructive text-xs", REVEAL)} role="alert">
            {removeFailure(error)}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isPending}>
            <span className="truncate">Annuler</span>
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={disabled || isPending}
            onClick={handleConfirm}
            type="button"
            variant="destructive"
          >
            {isPending ? (
              <Spinner aria-hidden="true" data-icon="inline-start" />
            ) : (
              <Trash2Icon aria-hidden="true" data-icon="inline-start" />
            )}
            <span className="truncate">Retirer</span>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
