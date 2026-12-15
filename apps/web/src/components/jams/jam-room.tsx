import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@unisson/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@unisson/ui/components/empty";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { Spinner } from "@unisson/ui/components/spinner";
import { cn } from "@unisson/ui/lib/utils";
import type { LucideIcon } from "lucide-react";
import { CircleOffIcon, HeadphonesIcon, SearchXIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback } from "react";

import { SERVICES } from "@/components/providers/services";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/reui/alert";
import { Badge } from "@/components/reui/badge";
import {
  Frame,
  FrameHeader,
  FramePanel,
  FrameTitle,
} from "@/components/reui/frame";
import { REVEAL } from "@/lib/reveal";
import { orpc } from "@/utils/orpc";

import { participants, ROLE_LABELS } from "./format";
import { InvitePanel, RegenerateInvite } from "./invite-panel";
import { LoadFailure } from "./load-failure";
import {
  failureCause,
  hasCode,
  INLINE_ERROR,
  retryUnlessRefused,
} from "./request";

const RoomColumn = ({ children }: { readonly children: ReactNode }) => (
  <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 wrap-anywhere">
    {children}
  </div>
);

/** The room while `jam.get` has not answered, in the room's own layout. */
const JamRoomSkeleton = () => (
  <div aria-busy="true" className="flex flex-col gap-4">
    <p className="sr-only" role="status">
      Chargement du jam…
    </p>
    <div className="flex flex-col gap-0.5">
      <Skeleton className="h-7 w-48 max-w-full" />
      <Skeleton className="h-5 w-28" />
    </div>
    <Frame spacing="default">
      <FrameHeader>
        <Skeleton className="h-5 w-24" />
      </FrameHeader>
      <FramePanel>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
          <Skeleton className="size-40 shrink-0 self-center sm:self-start" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-4 w-64 max-w-full" />
          </div>
        </div>
      </FramePanel>
    </Frame>
  </div>
);

interface JamClosedProps {
  readonly children: string;
  readonly icon: LucideIcon;
  readonly title: string;
}

/** A jam that cannot be opened: the one way on is back to the user's jams. */
const JamClosed = ({ children, icon: Icon, title }: JamClosedProps) => (
  <Frame spacing="default">
    <FramePanel>
      <Empty>
        <EmptyHeader>
          <EmptyMedia>
            <Icon aria-hidden="true" className="text-muted-foreground size-6" />
          </EmptyMedia>
          <EmptyTitle className="text-xl leading-7 font-semibold">
            <h2>{title}</h2>
          </EmptyTitle>
          <EmptyDescription>{children}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button
            className="max-w-full"
            nativeButton={false}
            render={<Link to="/dashboard" />}
          >
            <span className="truncate">Ouvrir mes jams</span>
          </Button>
        </EmptyContent>
      </Empty>
    </FramePanel>
  </Frame>
);

interface NoticeFrameProps {
  readonly action: ReactNode;
  /** A line under the description, e.g. why the last attempt failed. */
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
    {/* Muted text on the tint falls under 4.5:1 in the light theme. */}
    <AlertDescription className="text-foreground">
      <p className="text-pretty">{description}</p>
      {children}
    </AlertDescription>
    {/* `min-w-0` lets the grid track shrink below a long label. */}
    <AlertAction className="min-w-0">{action}</AlertAction>
  </Alert>
);

const SPECTATOR = "Tu suis ce jam en spectateur, sans l'entendre.";

interface SpectatorNoticeProps {
  readonly jamId: string;
}

/**
 * A member who joined without a service follows the jam without hearing it.
 * The notice sends them to link one; once one is linked, it is the way to
 * start listening with it.
 */
const SpectatorNotice = ({ jamId }: SpectatorNoticeProps) => {
  const queryClient = useQueryClient();
  const status = useQuery(
    orpc.providers.status.queryOptions({
      meta: INLINE_ERROR,
      retry: retryUnlessRefused,
    })
  );
  const listen = useMutation(
    orpc.jam.setProvider.mutationOptions({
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
  // Until `providers.status` answers, whether a service is linked is not
  // known, so neither the title nor the action is.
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

  // The switch is in flight, or done and waiting for the jam to be read again.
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
          {/* The spinner takes the icon's slot at the icon's size, so the
              button keeps its width. */}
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

export interface JamRoomProps {
  readonly jamId: string;
}

/**
 * The jam's page, for now its name, its participants and its invitation. The
 * player, the queue and the participant list are built on top of it.
 */
export const JamRoom = ({ jamId }: JamRoomProps) => {
  const queryClient = useQueryClient();
  const jam = useQuery(
    orpc.jam.get.queryOptions({
      input: { jamId },
      meta: INLINE_ERROR,
      retry: retryUnlessRefused,
    })
  );
  const { refetch } = jam;
  const handleRetry = useCallback(() => {
    refetch();
  }, [refetch]);
  const handleCodeChange = useCallback(
    (regenerated: string) => {
      queryClient.setQueryData(
        orpc.jam.get.queryKey({ input: { jamId } }),
        (current) =>
          current ? { ...current, inviteCode: regenerated } : current
      );
    },
    [jamId, queryClient]
  );

  if (jam.isError) {
    return (
      <RoomColumn>
        {/* `jam.get` refuses a jam the user is not in, and one that never existed. */}
        {hasCode(jam.error, "FORBIDDEN", "NOT_FOUND") ? (
          <JamClosed icon={SearchXIcon} title="Jam introuvable">
            Ce jam n'existe pas, ou tu n'en fais pas partie. Demande un lien
            d'invitation à son hôte.
          </JamClosed>
        ) : (
          <LoadFailure onRetry={handleRetry} retrying={jam.isFetching}>
            Le jam n'a pas pu être chargé.
          </LoadFailure>
        )}
      </RoomColumn>
    );
  }
  // Until the read has answered, nothing is known about the jam.
  if (!jam.isSuccess) {
    return (
      <RoomColumn>
        <JamRoomSkeleton />
      </RoomColumn>
    );
  }
  if (jam.data.status === "ended") {
    return (
      <RoomColumn>
        <JamClosed icon={CircleOffIcon} title="Ce jam est terminé">
          Il n'accepte plus de participants et ne figure plus dans tes jams.
        </JamClosed>
      </RoomColumn>
    );
  }

  const { hostMemberId, inviteCode, member, memberCount, name } = jam.data;

  return (
    <RoomColumn>
      <header className="flex flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h2 className="text-xl leading-7 font-semibold tracking-tight text-balance">
            {name}
          </h2>
          <Badge className="max-w-full" variant="outline">
            <span className="truncate">{ROLE_LABELS[member.role]}</span>
          </Badge>
        </div>
        <p className="text-muted-foreground text-sm tabular-nums">
          {participants(memberCount)}
        </p>
      </header>
      {member.provider ? null : <SpectatorNotice jamId={jamId} />}
      <Frame spacing="default">
        <FrameHeader>
          <FrameTitle>
            <h3>Invitation</h3>
          </FrameTitle>
        </FrameHeader>
        <FramePanel>
          <InvitePanel code={inviteCode}>
            {member.id === hostMemberId ? (
              <RegenerateInvite jamId={jamId} onCodeChange={handleCodeChange} />
            ) : null}
          </InvitePanel>
        </FramePanel>
      </Frame>
    </RoomColumn>
  );
};
