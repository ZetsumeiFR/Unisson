import { Button } from "@unisson/ui/components/button";
import { Spinner } from "@unisson/ui/components/spinner";
import { CircleAlertIcon, RotateCwIcon } from "lucide-react";

import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/reui/alert";
import { REVEAL } from "@/lib/reveal";

export interface LoadFailureProps {
  readonly children: string;
  readonly onRetry: () => void;
  readonly retrying: boolean;
  readonly title?: string;
}

export const LoadFailure = ({
  children,
  onRetry,
  retrying,
  title = "Chargement impossible",
}: LoadFailureProps) => (
  <Alert className={REVEAL} variant="destructive">
    <CircleAlertIcon aria-hidden="true" />
    <AlertTitle className="line-clamp-none">{title}</AlertTitle>
    <AlertDescription className="text-foreground">
      <p className="text-pretty">{children}</p>
    </AlertDescription>
    <AlertAction className="min-w-0">
      <Button
        className="max-w-full"
        disabled={retrying}
        onClick={onRetry}
        size="xs"
        type="button"
        variant="outline"
      >
        {retrying ? (
          <Spinner
            aria-hidden="true"
            className="size-3"
            data-icon="inline-start"
          />
        ) : (
          <RotateCwIcon aria-hidden="true" data-icon="inline-start" />
        )}
        <span className="truncate">Réessayer</span>
      </Button>
    </AlertAction>
  </Alert>
);
