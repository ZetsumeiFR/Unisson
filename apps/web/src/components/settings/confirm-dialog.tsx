import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@unisson/ui/components/alert-dialog";
import { Spinner } from "@unisson/ui/components/spinner";
import { cn } from "@unisson/ui/lib/utils";
import type { ReactNode, RefObject } from "react";
import { useCallback, useRef, useState } from "react";

import { REVEAL } from "@/lib/reveal";

/**
 * One confirmation on the page. It closes by itself when what it was asked
 * about changes: the request went through and the page already shows it.
 */
export const useConfirmation = (subject: string) => {
  const [open, setOpen] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [seen, setSeen] = useState(subject);
  const openerRef = useRef<HTMLElement | null>(null);
  if (seen !== subject) {
    setSeen(subject);
    if (open) {
      setOpen(false);
      setCompleted(true);
    }
  }
  const ask = useCallback((opener: HTMLElement) => {
    openerRef.current = opener;
    setCompleted(false);
    setOpen(true);
  }, []);
  const dismiss = useCallback(() => setOpen(false), []);

  return { ask, completed, dismiss, open, openerRef };
};

export interface ConfirmDialogProps {
  /** What confirming does, in one sentence. */
  readonly children: ReactNode;
  readonly confirmLabel: string;
  /** Why the request was refused, once it has been. */
  readonly failure: string | null;
  /**
   * Takes the focus when the dialog closes: the button that opened it, or
   * what stands in for it once the request has taken that button away.
   */
  readonly finalFocus: RefObject<HTMLElement | null>;
  readonly onConfirm: () => void;
  readonly onDismiss: () => void;
  readonly open: boolean;
  readonly pending: boolean;
  readonly title: string;
}

/** The confirmation every destructive action of the settings goes through. */
export const ConfirmDialog = ({
  children,
  confirmLabel,
  failure,
  finalFocus,
  onConfirm,
  onDismiss,
  open,
  pending,
  title,
}: ConfirmDialogProps) => {
  const handleOpenChange = useCallback(
    (next: boolean) => {
      // A confirmation cannot be dismissed while its request runs.
      if (!(next || pending)) {
        onDismiss();
      }
    },
    [onDismiss, pending]
  );

  return (
    <AlertDialog onOpenChange={handleOpenChange} open={open}>
      <AlertDialogContent
        className="grid-cols-1 wrap-anywhere"
        finalFocus={finalFocus}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{children}</AlertDialogDescription>
        </AlertDialogHeader>
        {failure ? (
          <p className={cn("text-destructive text-xs", REVEAL)} role="alert">
            {failure}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>
            <span className="truncate">Annuler</span>
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={pending}
            onClick={onConfirm}
            type="button"
            variant="destructive"
          >
            {pending ? (
              <Spinner aria-hidden="true" data-icon="inline-start" />
            ) : null}
            <span className="truncate">{confirmLabel}</span>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
