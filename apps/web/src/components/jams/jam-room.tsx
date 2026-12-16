import { useIsMutating, useQueryClient } from "@tanstack/react-query";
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
import { cn } from "@unisson/ui/lib/utils";
import type { LucideIcon } from "lucide-react";
import { CircleOffIcon, SearchXIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback } from "react";

import { Badge } from "@/components/reui/badge";
import {
  Frame,
  FrameHeader,
  FramePanel,
  FrameTitle,
} from "@/components/reui/frame";
import { AppleListening } from "@/components/room/apple-listening";
import { LeaveJam } from "@/components/room/leave-jam";
import { Participants } from "@/components/room/participants/participants";
import { NowPlaying } from "@/components/room/player/now-playing";
import { QueuePanel } from "@/components/room/queue/queue-panel";
import {
  LeaseLost,
  StreamLost,
  TrackAnnouncer,
} from "@/components/room/room-notices";
import { useRoom } from "@/components/room/use-room";
import { ViewerChecksProvider } from "@/components/room/viewer-checks";
import { orpc } from "@/utils/orpc";

import { participants, ROLE_LABELS } from "./format";
import { InvitePanel, RegenerateInvite } from "./invite-panel";
import { LoadFailure } from "./load-failure";
import { hasCode } from "./request";
import { SpectatorNotice } from "./spectator-notice";

interface RoomColumnProps {
  readonly children: ReactNode;
  /** The room has a side column; its closed and failed states do not. */
  readonly wide?: boolean;
}

const RoomColumn = ({ children, wide = false }: RoomColumnProps) => (
  <div
    className={cn(
      "mx-auto flex w-full flex-col gap-4 wrap-anywhere",
      wide ? "max-w-5xl" : "max-w-3xl"
    )}
  >
    {children}
  </div>
);

const RoomHeaderSkeleton = () => (
  <div aria-busy="true" className="flex flex-col gap-0.5">
    <p className="sr-only" role="status">
      Chargement du jam…
    </p>
    <Skeleton className="h-7 w-48 max-w-full" />
    <Skeleton className="h-5 w-28" />
  </div>
);

const InviteSkeleton = () => (
  <div className="flex flex-col gap-4 sm:flex-row sm:items-start lg:flex-col lg:items-stretch">
    <Skeleton className="size-40 shrink-0 self-center sm:self-start lg:self-center" />
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <Skeleton className="h-4 w-32" />
      <Skeleton className="h-8 w-full" />
      <Skeleton className="h-4 w-64 max-w-full" />
    </div>
  </div>
);

interface JamClosedProps {
  readonly children: string;
  readonly icon: LucideIcon;
  readonly title: string;
}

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

export interface JamRoomProps {
  readonly jamId: string;
}

export const JamRoom = ({ jamId }: JamRoomProps) => {
  const queryClient = useQueryClient();
  // Each region holds its own placeholder until the jam's stream has spoken.
  const {
    apple,
    asking,
    isHost,
    jam,
    linked,
    links,
    me,
    room,
    serverNow,
    stream,
    viewer,
  } = useRoom(jamId);
  const { view } = stream;
  // A member who leaves is taken off the stream by the server: that is no
  // lost connection to report.
  const isLeaving =
    useIsMutating({ mutationKey: orpc.jam.leave.mutationKey() }) > 0;
  const { refetch } = jam;
  const { refetch: refetchLinks } = links;
  const handleRetry = useCallback(() => {
    refetch();
  }, [refetch]);
  const handleRetryLinks = useCallback(() => {
    refetchLinks();
  }, [refetchLinks]);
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
  if (jam.data?.status === "ended") {
    return (
      <RoomColumn>
        <JamClosed icon={CircleOffIcon} title="Ce jam est terminé">
          Il n'accepte plus de participants et ne figure plus dans tes jams.
        </JamClosed>
      </RoomColumn>
    );
  }

  // A member who listens is nobody the room can describe without their links.
  const provider = me ? me.provider : room?.member.provider;
  if (provider && links.isError && !linked) {
    return (
      <RoomColumn>
        <LoadFailure onRetry={handleRetryLinks} retrying={links.isFetching}>
          Tes services n'ont pas pu être chargés.
        </LoadFailure>
      </RoomColumn>
    );
  }

  return (
    <RoomColumn wide>
      {room ? (
        <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h2 className="text-xl leading-7 font-semibold tracking-tight text-balance">
                {room.name}
              </h2>
              <Badge className="max-w-full" variant="outline">
                <span className="truncate">
                  {ROLE_LABELS[isHost ? "host" : "member"]}
                </span>
              </Badge>
            </div>
            <p className="text-muted-foreground text-sm tabular-nums">
              {participants(view?.members.length ?? room.memberCount)}
            </p>
          </div>
          <LeaveJam
            isHost={isHost}
            jamId={jamId}
            members={view?.members}
            selfId={room.member.id}
          />
        </header>
      ) : (
        <RoomHeaderSkeleton />
      )}
      {stream.status === "reconnecting" && !isLeaving ? (
        <StreamLost onRetry={stream.resubscribe} stale={view !== undefined} />
      ) : null}
      {stream.leaseNotice ? <LeaseLost onTakeOver={stream.takeOver} /> : null}
      {apple ? <AppleListening {...apple} /> : null}
      {viewer && !viewer.catalogue ? (
        <SpectatorNotice asking={asking} jamId={jamId} />
      ) : null}
      <div className="grid items-start gap-4 lg:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-4 lg:col-span-2">
          <NowPlaying
            asking={asking}
            jamId={jamId}
            later={stream.later}
            serverNow={serverNow}
            view={view}
            viewer={viewer}
          />
          <ViewerChecksProvider asking={asking}>
            <QueuePanel jamId={jamId} queue={view?.queue} viewer={viewer} />
          </ViewerChecksProvider>
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <Participants jamId={jamId} selfId={room?.member.id} view={view} />
          <Frame className="min-w-0" spacing="sm">
            <FrameHeader>
              <FrameTitle>
                <h3>Invitation</h3>
              </FrameTitle>
            </FrameHeader>
            <FramePanel>
              {room ? (
                <InvitePanel aside code={room.inviteCode}>
                  {viewer?.canInvite ? (
                    <RegenerateInvite
                      asking={asking}
                      jamId={jamId}
                      onCodeChange={handleCodeChange}
                    />
                  ) : null}
                </InvitePanel>
              ) : (
                <InviteSkeleton />
              )}
            </FramePanel>
          </Frame>
        </div>
      </div>
      <TrackAnnouncer listening={Boolean(viewer?.catalogue)} view={view} />
    </RoomColumn>
  );
};
