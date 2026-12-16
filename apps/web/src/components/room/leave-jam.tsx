import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { Member } from "@unisson/sync/protocol";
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
import { LogOutIcon } from "lucide-react";
import { useCallback, useState } from "react";
import { toast } from "sonner";

import { failureCause, hasCode } from "@/components/jams/request";
import { REVEAL } from "@/lib/reveal";
import { orpc } from "@/utils/orpc";

const WORDS = /\s+/u;

const leaveFailure = (error: unknown): string => {
  // The member is already out, or the jam has ended: there is nothing to leave.
  if (hasCode(error, "FORBIDDEN", "NOT_FOUND")) {
    return "Tu ne fais plus partie de ce jam.";
  }
  return failureCause(error, "Le départ n'a pas abouti. Réessaie.");
};

const NEXT_ACTIVE = "Le rôle d'hôte passera au prochain membre actif.";

/**
 * What becomes of the host role when the host leaves. The server hands it to
 * the first member, in joining order, who has the room open; with none, to
 * whoever it next finds active.
 */
const handover = (
  members: readonly Member[] | undefined,
  leavingId: string
): string => {
  if (!members) {
    return NEXT_ACTIVE;
  }
  const others = members.filter((member) => member.id !== leavingId);
  if (others.length === 0) {
    return "Tu es le seul membre : le jam restera ouvert, sans hôte.";
  }
  const heir = others.find((member) => member.online);
  const firstName = heir?.displayName.trim().split(WORDS)[0];

  return firstName ? `Le rôle d'hôte passera à ${firstName}.` : NEXT_ACTIVE;
};

export interface LeaveJamProps {
  readonly isHost: boolean;
  readonly jamId: string;
  /** Everyone in the jam, in joining order; unknown until the stream says. */
  readonly members: readonly Member[] | undefined;
  /** The member who is looking. */
  readonly selfId: string;
}

/**
 * Leaving is open to every member. The host is told first who takes the role:
 * leaving hands it over, and coming back does not take it back.
 */
export const LeaveJam = ({ isHost, jamId, members, selfId }: LeaveJamProps) => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const { error, isError, isPending, mutate, reset } = useMutation(
    orpc.jam.leave.mutationOptions({
      onError: (failure) => {
        // The host reads the failure in the confirmation that is still open.
        if (!isHost) {
          toast.error("Départ impossible", {
            description: leaveFailure(failure),
          });
        }
      },
      onSuccess: () => {
        queryClient.setQueryData(orpc.jam.listMine.queryKey(), (jams) =>
          jams?.filter((jam) => jam.id !== jamId)
        );
        navigate({ to: "/dashboard" });
      },
    })
  );
  const leave = useCallback(() => {
    mutate({ jamId });
  }, [jamId, mutate]);
  const handleOpenChange = useCallback(
    (next: boolean) => {
      // A confirmation cannot be dismissed while its request runs.
      if (isPending) {
        return;
      }
      if (next) {
        reset();
      }
      setOpen(next);
    },
    [isPending, reset]
  );

  const label = (
    <>
      {isPending ? (
        <Spinner aria-hidden="true" data-icon="inline-start" />
      ) : (
        <LogOutIcon aria-hidden="true" data-icon="inline-start" />
      )}
      <span className="truncate">Quitter le jam</span>
    </>
  );

  if (!isHost) {
    return (
      <Button
        className="max-w-full"
        disabled={isPending}
        onClick={leave}
        size="sm"
        type="button"
        variant="outline"
      >
        {label}
      </Button>
    );
  }

  return (
    <AlertDialog onOpenChange={handleOpenChange} open={open}>
      <AlertDialogTrigger
        render={<Button className="max-w-full" size="sm" variant="outline" />}
      >
        <LogOutIcon aria-hidden="true" data-icon="inline-start" />
        <span className="truncate">Quitter le jam</span>
      </AlertDialogTrigger>
      <AlertDialogContent className="grid-cols-1 wrap-anywhere">
        <AlertDialogHeader>
          <AlertDialogTitle>Quitter le jam ?</AlertDialogTitle>
          <AlertDialogDescription>
            {handover(members, selfId)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {isError ? (
          <p className={cn("text-destructive text-xs", REVEAL)} role="alert">
            {leaveFailure(error)}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isPending}>
            <span className="truncate">Annuler</span>
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={isPending}
            onClick={leave}
            type="button"
            variant="destructive"
          >
            {label}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
