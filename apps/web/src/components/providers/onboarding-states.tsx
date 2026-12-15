import { Button } from "@unisson/ui/components/button";
import {
  CardContent,
  CardFooter,
  CardHeader,
} from "@unisson/ui/components/card";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { Spinner } from "@unisson/ui/components/spinner";
import { CircleAlertIcon, InfoIcon } from "lucide-react";
import type { ReactNode } from "react";

import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/reui/alert";
import { REVEAL } from "@/lib/reveal";

import { STEP_TITLES, stepPanelProps } from "./onboarding-progress";
import { StepHeading } from "./onboarding-steps";
import type { ProviderFailure } from "./provider-failure";
import { SERVICES } from "./services";

export interface ProviderAlertProps {
  readonly failure: ProviderFailure;
  readonly onRetry: () => void;
}

/** Why the last attempt to link Spotify did not go through. */
export const ProviderAlert = ({ failure, onRetry }: ProviderAlertProps) => (
  <Alert className={REVEAL} variant="destructive">
    <CircleAlertIcon aria-hidden="true" />
    {/* The stock title clamps to one line, which cuts it on a narrow card. */}
    <AlertTitle className="line-clamp-none">
      Liaison Spotify impossible
    </AlertTitle>
    {/* Muted text on the red tint falls just under 4.5:1 in the light theme. */}
    <AlertDescription className="text-foreground">
      <p className="text-pretty">{failure.message}</p>
    </AlertDescription>
    {failure.retry ? (
      <AlertAction>
        <Button onClick={onRetry} size="xs" type="button" variant="outline">
          <span className="truncate">Réessayer</span>
        </Button>
      </AlertAction>
    ) : null}
  </Alert>
);

/** The first step while `config.get` and `providers.status` have not answered. */
export const StepSkeleton = () => (
  <>
    <CardHeader className="gap-3">
      <div className="flex min-h-7 items-center">
        <Skeleton className="h-3 w-24" />
      </div>
      <Skeleton className="h-1 w-full" />
    </CardHeader>
    <CardContent aria-busy="true" className="flex flex-col gap-6">
      <p className="sr-only" role="status">
        Chargement de tes services…
      </p>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-7 w-48" />
        <Skeleton className="h-5 w-64 max-w-full" />
      </div>
      <div className="flex flex-col gap-2">
        {SERVICES.map((service) => (
          <Skeleton className="h-14.25 w-full" key={service.id} />
        ))}
      </div>
    </CardContent>
    <CardFooter className="flex-col gap-2">
      <Skeleton className="h-8 w-full" />
      <Skeleton className="h-8 w-full" />
    </CardFooter>
  </>
);

export interface LoadFailureProps {
  readonly onRetry: () => void;
  /** The retry is running. */
  readonly retrying: boolean;
}

export const LoadFailure = ({ onRetry, retrying }: LoadFailureProps) => (
  <CardContent>
    <Alert variant="destructive">
      <CircleAlertIcon aria-hidden="true" />
      <AlertTitle className="line-clamp-none">Chargement impossible</AlertTitle>
      <AlertDescription className="text-foreground">
        <p className="text-pretty">Tes services n'ont pas pu être chargés.</p>
      </AlertDescription>
      <AlertAction>
        <Button
          disabled={retrying}
          onClick={onRetry}
          size="xs"
          type="button"
          variant="outline"
        >
          {retrying ? (
            <Spinner aria-hidden="true" data-icon="inline-start" />
          ) : null}
          <span className="truncate">Réessayer</span>
        </Button>
      </AlertAction>
    </Alert>
  </CardContent>
);

export interface NoServiceStepProps {
  readonly notice: ReactNode;
  readonly onSkip: () => void;
}

/** `config.get` enables no service: only the operator can change that. */
export const NoServiceStep = ({ notice, onSkip }: NoServiceStepProps) => (
  <>
    <CardContent className="flex flex-col gap-6" {...stepPanelProps(1)}>
      <StepHeading
        description="Unisson lancera la lecture sur ton propre compte."
        title={STEP_TITLES[0]}
      />
      {notice}
      <Alert>
        <InfoIcon aria-hidden="true" />
        <AlertTitle className="line-clamp-none">
          Aucun service activé
        </AlertTitle>
        <AlertDescription>
          <p className="text-pretty">
            L'administrateur de cette instance doit activer Spotify, Apple Music
            ou YouTube Music.
          </p>
        </AlertDescription>
      </Alert>
    </CardContent>
    <CardFooter>
      <Button className="w-full" onClick={onSkip} type="button">
        <span className="truncate">Continuer sans service</span>
      </Button>
    </CardFooter>
  </>
);
