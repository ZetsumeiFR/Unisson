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
  /** What could not be loaded, as one sentence. */
  readonly children: string;
  readonly onRetry: () => void;
  /** The retry is running. */
  readonly retrying: boolean;
}

/** A read that failed, shown in the region that was waiting for it. */
export const LoadFailure = ({
  children,
  onRetry,
  retrying,
}: LoadFailureProps) => (
  <Alert className={REVEAL} variant="destructive">
    <CircleAlertIcon aria-hidden="true" />
    <AlertTitle className="line-clamp-none">Chargement impossible</AlertTitle>
    {/* Muted text on the red tint falls just under 4.5:1 in the light theme. */}
    <AlertDescription className="text-foreground">
      <p className="text-pretty">{children}</p>
    </AlertDescription>
    {/* `min-w-0` lets the grid track shrink below a long label. */}
    <AlertAction className="min-w-0">
      <Button
        className="max-w-full"
        disabled={retrying}
        onClick={onRetry}
        size="xs"
        type="button"
        variant="outline"
      >
        {/* The spinner takes the icon's slot at the icon's size, so the
            button keeps its width. */}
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
