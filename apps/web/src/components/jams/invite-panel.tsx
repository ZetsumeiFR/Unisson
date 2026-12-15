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
import {
  Field,
  FieldDescription,
  FieldLabel,
} from "@unisson/ui/components/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@unisson/ui/components/input-group";
import { Spinner } from "@unisson/ui/components/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@unisson/ui/components/tooltip";
import { cn } from "@unisson/ui/lib/utils";
import { CopyIcon, LinkIcon, RefreshCwIcon } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import type { FocusEvent, ReactNode } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { inviteUrl } from "@/lib/invite-link";
import { REVEAL } from "@/lib/reveal";
import { orpc } from "@/utils/orpc";
import { failureCause, hasCode } from "./request";

/** Side of the QR code in px, quiet zone included: about 4 px per module. */
const QR_SIZE = 160;

const selectAll = (event: FocusEvent<HTMLInputElement>) => {
  event.currentTarget.select();
};

export interface InvitePanelProps {
  /** Actions on the invitation, under the link. */
  readonly children?: ReactNode;
  readonly code: string;
  /** Moves focus to the link when the panel replaces what had it. */
  readonly focusOnMount?: boolean;
}

/** An invitation as a member shares it: the link to copy and its QR code. */
export const InvitePanel = ({
  children,
  code,
  focusOnMount = false,
}: InvitePanelProps) => {
  const linkId = useId();
  const hintId = useId();
  const linkRef = useRef<HTMLInputElement>(null);
  const url = inviteUrl(code);

  useEffect(() => {
    if (focusOnMount) {
      linkRef.current?.focus();
    }
  }, [focusOnMount]);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast.success("Lien copié");
    } catch {
      // The browser refused, or the page is not served over HTTPS.
      linkRef.current?.select();
      toast.error("Copie impossible", {
        description: "Le lien est sélectionné : copie-le à la main.",
      });
    }
  }, [url]);

  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
      {/* A QR code is read dark on light, so its tile ignores the theme. */}
      <div className="flex shrink-0 self-center border bg-white text-black sm:self-start">
        <QRCodeSVG
          bgColor="transparent"
          fgColor="currentColor"
          level="M"
          marginSize={4}
          size={QR_SIZE}
          title="QR code du lien d'invitation"
          value={url}
        />
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <Field>
          <FieldLabel htmlFor={linkId}>Lien d'invitation</FieldLabel>
          <InputGroup>
            <InputGroupAddon align="inline-start">
              <LinkIcon aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              aria-describedby={hintId}
              id={linkId}
              onFocus={selectAll}
              readOnly
              ref={linkRef}
              value={url}
            />
            <InputGroupAddon align="inline-end">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <InputGroupButton
                      aria-label="Copier le lien"
                      onClick={handleCopy}
                      size="icon-xs"
                    />
                  }
                >
                  <CopyIcon aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent>Copier le lien</TooltipContent>
              </Tooltip>
            </InputGroupAddon>
          </InputGroup>
          <FieldDescription className="text-pretty" id={hintId}>
            Toute personne qui a ce lien peut rejoindre le jam.
          </FieldDescription>
        </Field>
        {children}
      </div>
    </div>
  );
};

const regenerateFailure = (error: unknown): string => {
  if (hasCode(error, "FORBIDDEN", "NOT_FOUND")) {
    return "Seul l'hôte d'un jam en cours peut régénérer son lien.";
  }
  return failureCause(error, "Le lien n'a pas pu être régénéré. Réessaie.");
};

export interface RegenerateInviteProps {
  readonly jamId: string;
  readonly onCodeChange: (code: string) => void;
}

/** The host's way to cut off a link that went too far. */
export const RegenerateInvite = ({
  jamId,
  onCodeChange,
}: RegenerateInviteProps) => {
  const [open, setOpen] = useState(false);
  const { error, isError, isPending, mutate, reset } = useMutation(
    orpc.jam.regenerateInvite.mutationOptions({
      onSuccess: ({ inviteCode }) => {
        onCodeChange(inviteCode);
        setOpen(false);
        toast.success("Nouveau lien créé");
      },
    })
  );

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
  const handleConfirm = useCallback(() => {
    mutate({ jamId });
  }, [jamId, mutate]);

  return (
    <AlertDialog onOpenChange={handleOpenChange} open={open}>
      <AlertDialogTrigger
        render={
          <Button
            className="max-w-full self-start"
            size="sm"
            variant="outline"
          />
        }
      >
        <RefreshCwIcon aria-hidden="true" data-icon="inline-start" />
        <span className="truncate">Régénérer le lien</span>
      </AlertDialogTrigger>
      {/* One shrinkable column: a long label truncates instead of widening it. */}
      <AlertDialogContent className="grid-cols-1 wrap-anywhere">
        <AlertDialogHeader>
          <AlertDialogTitle>Régénérer le lien ?</AlertDialogTitle>
          <AlertDialogDescription>
            Le lien et le QR code actuels cesseront de fonctionner. Les
            personnes déjà dans le jam y restent.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {isError ? (
          <p className={cn("text-destructive text-xs", REVEAL)} role="alert">
            {regenerateFailure(error)}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isPending}>
            <span className="truncate">Annuler</span>
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={isPending}
            onClick={handleConfirm}
            type="button"
          >
            {/* The spinner takes the icon's slot, so the button keeps its width. */}
            {isPending ? (
              <Spinner aria-hidden="true" data-icon="inline-start" />
            ) : (
              <RefreshCwIcon aria-hidden="true" data-icon="inline-start" />
            )}
            <span className="truncate">Régénérer</span>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
