import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@unisson/ui/components/button";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { Spinner } from "@unisson/ui/components/spinner";
import { cn } from "@unisson/ui/lib/utils";
import { HeadphonesIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback } from "react";

import { SERVICES } from "@/components/providers/services";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/reui/alert";
import { REVEAL } from "@/lib/reveal";
import { orpc } from "@/utils/orpc";

import { LoadFailure } from "./load-failure";
import {
  failureCause,
  hasCode,
  INLINE_ERROR,
  retryUnlessRefused,
} from "./request";

interface NoticeFrameProps {
  readonly action: ReactNode;
  readonly children?: ReactNode;
  readonly description: string;
  readonly title: ReactNode;
}

const NoticeFrame = ({
  action,
  children,
  description,
  title,
}: NoticeFrameProps) => (
  <Alert role="status" variant="info">
    <HeadphonesIcon aria-hidden="true" />
    <AlertTitle className="line-clamp-none">{title}</AlertTitle>
    <AlertDescription className="text-foreground">
      <p className="text-pretty">{description}</p>
      {children}
    </AlertDescription>
    <AlertAction className="min-w-0">{action}</AlertAction>
  </Alert>
);

const SPECTATOR = "Tu suis ce jam en spectateur, sans l'entendre.";

export interface SpectatorNoticeProps {
  readonly jamId: string;
  /**
   * Called when the server refuses to let the member listen: the service the
   * notice offers is no longer linked, or the member is no longer in the jam.
   */
  readonly onRefused: () => void;
}

export const SpectatorNotice = ({ jamId, onRefused }: SpectatorNoticeProps) => {
  const queryClient = useQueryClient();
  const status = useQuery(
    orpc.providers.status.queryOptions({
      meta: INLINE_ERROR,
      retry: retryUnlessRefused,
    })
  );
  const listen = useMutation(
    orpc.jam.setProvider.mutationOptions({
      onError: (failure) => {
        if (hasCode(failure, "BAD_REQUEST", "FORBIDDEN")) {
          onRefused();
        }
      },
      onSuccess: () => {
        queryClient.invalidateQueries({
          queryKey: orpc.jam.get.queryKey({ input: { jamId } }),
        });
      },
    })
  );

  const linked = status.data
    ? SERVICES.find(
        (service) =>
          status.data[service.id].enabled && status.data[service.id].linked
      )
    : undefined;
  const { mutate } = listen;
  const { refetch: refetchStatus } = status;
  // `logo` is the service's name in the database, which the jam stores.
  const provider = linked?.logo;
  const handleListen = useCallback(() => {
    if (provider) {
      mutate({ jamId, provider });
    }
  }, [jamId, mutate, provider]);
  const handleRetryStatus = useCallback(() => {
    refetchStatus();
  }, [refetchStatus]);

  if (status.isError) {
    return (
      <LoadFailure onRetry={handleRetryStatus} retrying={status.isFetching}>
        Tes services n'ont pas pu être chargés.
      </LoadFailure>
    );
  }
  if (!status.isSuccess) {
    return (
      <NoticeFrame
        action={<Skeleton className="h-6 w-28" />}
        description={SPECTATOR}
        title={<Skeleton className="h-5 w-48 max-w-full" />}
      />
    );
  }
  if (!linked) {
    return (
      <NoticeFrame
        action={
          <Button
            className="max-w-full"
            nativeButton={false}
            render={
              <Link search={{ redirect: `/jams/${jamId}` }} to="/onboarding" />
            }
            size="xs"
          >
            <span className="truncate">Lier un service</span>
          </Button>
        }
        description={SPECTATOR}
        title="Lie un service pour écouter"
      />
    );
  }

  const isSwitching = listen.isPending || listen.isSuccess;

  return (
    <NoticeFrame
      action={
        <Button
          className="max-w-full"
          disabled={isSwitching}
          onClick={handleListen}
          size="xs"
          type="button"
        >
          {isSwitching ? (
            <Spinner
              aria-hidden="true"
              className="size-3"
              data-icon="inline-start"
            />
          ) : (
            <HeadphonesIcon aria-hidden="true" data-icon="inline-start" />
          )}
          <span className="truncate">Écouter avec {linked.name}</span>
        </Button>
      }
      description="Tu suis encore ce jam en spectateur, sans l'entendre."
      title={`${linked.name} est lié à ton compte`}
    >
      {listen.isError ? (
        <p className={cn("text-destructive", REVEAL)} role="alert">
          {failureCause(listen.error, "Le changement a échoué. Réessaie.")}
        </p>
      ) : null}
    </NoticeFrame>
  );
};
