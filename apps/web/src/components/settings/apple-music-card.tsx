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
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@unisson/ui/components/card";
import { Spinner } from "@unisson/ui/components/spinner";
import { useState } from "react";

import { ProviderLogo } from "@/components/app-shell/provider-logo";
import { ProviderAlert } from "@/components/providers/onboarding-states";
import { useAppleLink } from "@/components/providers/use-apple-link";
import { Badge } from "@/components/reui/badge";

interface AppleMusicCardProps {
  readonly linked: boolean;
  readonly storefront: string | null;
}

const AppleConnection = ({ linked, storefront }: AppleMusicCardProps) => {
  const apple = useAppleLink();
  const [confirming, setConfirming] = useState(false);
  const changeConfirmation = (open: boolean) => {
    if (!apple.busy) {
      setConfirming(open);
    }
  };
  const failure = apple.message ? (
    <ProviderAlert
      failure={{ message: apple.message, retry: false }}
      onRetry={apple.connect}
      title={linked ? "Déconnexion impossible" : "Liaison impossible"}
    />
  ) : null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <span aria-hidden="true">
            <ProviderLogo provider="apple_music" />
          </span>
          <h3 className="tracking-tight">Apple Music</h3>
        </CardTitle>
        <CardAction aria-live="polite">
          <Badge variant={linked ? "success-light" : "secondary"}>
            {linked ? "Connecté" : "Non connecté"}
          </Badge>
        </CardAction>
        <CardDescription className="text-sm">
          {linked && storefront
            ? `Catalogue : ${storefront.toUpperCase()}`
            : "Abonnement Apple Music requis"}
        </CardDescription>
      </CardHeader>
      {failure && !confirming ? <CardContent>{failure}</CardContent> : null}
      <CardFooter className="justify-end">
        {linked && !apple.retry ? (
          <AlertDialog onOpenChange={changeConfirmation} open={confirming}>
            <AlertDialogTrigger
              disabled={apple.busy}
              render={<Button size="sm" type="button" variant="outline" />}
            >
              Déconnecter Apple Music
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Déconnecter Apple Music ?</AlertDialogTitle>
                <AlertDialogDescription>
                  Pour écouter à nouveau avec ce service, tu devras reconnecter
                  ton compte à Unisson.
                </AlertDialogDescription>
              </AlertDialogHeader>
              {failure}
              <AlertDialogFooter>
                <AlertDialogCancel
                  disabled={apple.busy}
                  size="sm"
                  type="button"
                >
                  Annuler
                </AlertDialogCancel>
                <AlertDialogAction
                  disabled={apple.busy}
                  onClick={apple.disconnect}
                  size="sm"
                  type="button"
                  variant="destructive"
                >
                  {apple.busy ? <Spinner aria-hidden="true" /> : null}
                  Déconnecter
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        ) : (
          <Button
            disabled={apple.busy}
            onClick={apple.connect}
            size="sm"
            type="button"
          >
            {apple.busy ? <Spinner aria-hidden="true" /> : null}
            {apple.retry ? "Réessayer" : "Connecter Apple Music"}
          </Button>
        )}
      </CardFooter>
    </Card>
  );
};

// Reset confirmation and mutation state when the persisted link changes.
export const AppleMusicCard = (props: AppleMusicCardProps) => (
  <AppleConnection key={props.linked ? "linked" : "unlinked"} {...props} />
);
