import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@unisson/ui/components/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@unisson/ui/components/dialog";
import { Field, FieldError, FieldLabel } from "@unisson/ui/components/field";
import { Input } from "@unisson/ui/components/input";
import { Spinner } from "@unisson/ui/components/spinner";
import { CircleAlertIcon, PlusIcon } from "lucide-react";
import type { ChangeEvent, FormEvent, RefObject } from "react";
import { useCallback, useId, useRef, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/reui/alert";
import { REVEAL } from "@/lib/reveal";
import { orpc } from "@/utils/orpc";

import { InvitePanel, RegenerateInvite } from "./invite-panel";
import { failureCause, hasCode } from "./request";

/** `jam.create` accepts 1 to 60 characters once trimmed. */
const NAME_MAX_LENGTH = 60;

const createFailure = (error: unknown): string => {
  // The field stops typing at the limit; a value set another way can pass it.
  if (hasCode(error, "BAD_REQUEST")) {
    return `Ce nom n'est pas accepté : ${NAME_MAX_LENGTH} caractères au plus.`;
  }
  return failureCause(error, "Le jam n'a pas pu être créé. Réessaie.");
};

interface CreatedJam {
  readonly id: string;
  readonly inviteCode: string;
  readonly name: string;
}

/** The second step: the jam exists, here is how friends get in. */
const InviteStep = ({ jam }: { readonly jam: CreatedJam }) => {
  // The code the jam was created with, until the host regenerates the link.
  const [code, setCode] = useState(jam.inviteCode);

  return (
    <>
      <DialogHeader>
        <DialogTitle>Invite tes amis</DialogTitle>
        <DialogDescription>
          « {jam.name} » est prêt : partage le lien ou fais scanner le QR code.
        </DialogDescription>
      </DialogHeader>
      <InvitePanel code={code} focusOnMount>
        <RegenerateInvite jamId={jam.id} onCodeChange={setCode} />
      </InvitePanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" />}>
          <span className="truncate">Fermer</span>
        </DialogClose>
        <Button
          nativeButton={false}
          render={<Link params={{ jamId: jam.id }} to="/jams/$jamId" />}
        >
          <span className="truncate">Ouvrir le jam</span>
        </Button>
      </DialogFooter>
    </>
  );
};

/**
 * Both steps of the dialog. It is mounted with the popup, so each opening
 * starts from an empty name and a jam created after the dialog closed is
 * never shown as this opening's result.
 */
const CreateJamFlow = () => {
  const queryClient = useQueryClient();
  const nameId = useId();
  const errorId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [isNameMissing, setIsNameMissing] = useState(false);
  const create = useMutation(
    orpc.jam.create.mutationOptions({
      // Runs even when the dialog was closed meanwhile: the list shows the jam.
      // Not returned: the next step does not wait for the list to reload.
      onSuccess: () => {
        queryClient.invalidateQueries({
          queryKey: orpc.jam.listMine.queryKey(),
        });
      },
    })
  );

  const handleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setName(event.target.value);
    setIsNameMissing(false);
  }, []);
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setIsNameMissing(true);
      nameRef.current?.focus();
      return;
    }
    if (create.isPending) {
      return;
    }
    create.mutate({ name: trimmed });
  };

  if (create.isSuccess) {
    return <InviteStep jam={create.data} />;
  }

  return (
    <form className="contents" noValidate onSubmit={handleSubmit}>
      <DialogHeader>
        <DialogTitle>Créer un jam</DialogTitle>
        <DialogDescription>
          Donne-lui un nom : tes amis le verront sur l'invitation.
        </DialogDescription>
      </DialogHeader>

      <Field data-invalid={isNameMissing}>
        <FieldLabel htmlFor={nameId}>Nom du jam</FieldLabel>
        <Input
          aria-describedby={isNameMissing ? errorId : undefined}
          aria-invalid={isNameMissing}
          autoComplete="off"
          id={nameId}
          maxLength={NAME_MAX_LENGTH}
          name="name"
          onChange={handleChange}
          ref={nameRef}
          value={name}
        />
        {isNameMissing ? (
          <FieldError className={REVEAL} id={errorId}>
            Donne un nom à ton jam.
          </FieldError>
        ) : null}
      </Field>

      {create.isError ? (
        <Alert className={REVEAL} variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle className="line-clamp-none">
            Création impossible
          </AlertTitle>
          {/* Muted text on the red tint falls just under 4.5:1 in the light theme. */}
          <AlertDescription className="text-foreground">
            <p className="text-pretty">{createFailure(create.error)}</p>
          </AlertDescription>
        </Alert>
      ) : null}

      <DialogFooter>
        <DialogClose render={<Button variant="outline" />}>
          <span className="truncate">Annuler</span>
        </DialogClose>
        <Button disabled={create.isPending} type="submit">
          {/* The spinner takes the icon's slot, so the button keeps its width. */}
          {create.isPending ? (
            <Spinner aria-hidden="true" data-icon="inline-start" />
          ) : (
            <PlusIcon aria-hidden="true" data-icon="inline-start" />
          )}
          <span className="truncate">Créer le jam</span>
        </Button>
      </DialogFooter>
    </form>
  );
};

export interface CreateJamDialogProps {
  readonly onOpenChange: (open: boolean) => void;
  readonly open: boolean;
  /**
   * Where focus goes when the dialog closes. Its opener can be gone by then:
   * the empty state's button is replaced by the list once a jam exists.
   */
  readonly returnFocusRef: RefObject<HTMLElement | null>;
}

/**
 * Names a jam, creates it, then shows its invitation in the same dialog. Each
 * step closes from its footer, so the popup carries no corner cross.
 */
export const CreateJamDialog = ({
  onOpenChange,
  open,
  returnFocusRef,
}: CreateJamDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    {/* One shrinkable column, so a long name wraps instead of widening the
        popup. The kit draws no backdrop for a dialog opened from a dialog, so
        while the regeneration is being confirmed this popup wears the kit's
        backdrop itself: same tint, same blur. */}
    <DialogContent
      className="grid-cols-1 wrap-anywhere data-nested-dialog-open:after:absolute data-nested-dialog-open:after:inset-0 data-nested-dialog-open:after:bg-black/10 data-nested-dialog-open:after:backdrop-blur-xs sm:max-w-lg"
      finalFocus={returnFocusRef}
      showCloseButton={false}
    >
      <CreateJamFlow />
    </DialogContent>
  </Dialog>
);
