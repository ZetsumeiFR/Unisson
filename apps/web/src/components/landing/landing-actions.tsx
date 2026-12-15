import { Link } from "@tanstack/react-router";
import { Button } from "@unisson/ui/components/button";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { ArrowRightIcon } from "lucide-react";
import { useCallback, useRef } from "react";

import { authClient } from "@/lib/auth-client";
import type { CirclePlayIconHandle } from "@/reui/icons/animated/outline/circle-play";
import { CirclePlayIcon } from "@/reui/icons/animated/outline/circle-play";

import { JoinLinkDialog } from "./join-link-dialog";

const SIGNED_OUT_ACTION = { label: "Créer un jam", to: "/login" } as const;
const SIGNED_IN_ACTION = {
  label: "Ouvrir mes jams",
  to: "/dashboard",
} as const;

export interface LandingActionsProps {
  /** The page's single Motion Icon sits on the hero's primary action. */
  readonly withMotionIcon?: boolean;
}

export const LandingActions = ({
  withMotionIcon = false,
}: LandingActionsProps) => {
  const { data: session, isPending } = authClient.useSession();
  const iconRef = useRef<CirclePlayIconHandle | null>(null);
  const startIcon = useCallback(() => {
    iconRef.current?.startAnimation();
  }, []);
  const stopIcon = useCallback(() => {
    iconRef.current?.stopAnimation();
  }, []);

  if (isPending) {
    return (
      <div aria-busy="true" className="max-w-full">
        <span className="sr-only">Chargement de la session</span>
        <Skeleton className="h-9 w-72 max-w-full" />
      </div>
    );
  }

  const action = session ? SIGNED_IN_ACTION : SIGNED_OUT_ACTION;

  return (
    <div className="flex flex-wrap items-center gap-2">
      {withMotionIcon ? (
        <Button
          nativeButton={false}
          onBlur={stopIcon}
          onFocus={startIcon}
          onMouseEnter={startIcon}
          onMouseLeave={stopIcon}
          render={<Link to={action.to} />}
          size="lg"
        >
          <CirclePlayIcon
            aria-hidden="true"
            className="size-4"
            data-icon="inline-start"
            ref={iconRef}
          />
          {action.label}
        </Button>
      ) : (
        <Button nativeButton={false} render={<Link to={action.to} />} size="lg">
          {action.label}
          <ArrowRightIcon aria-hidden="true" data-icon="inline-end" />
        </Button>
      )}
      <JoinLinkDialog />
    </div>
  );
};
