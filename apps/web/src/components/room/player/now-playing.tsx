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
import { Disc3Icon } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { useCallback, useLayoutEffect, useRef } from "react";

import {
  ATTRIBUTION_SIZE,
  ProviderLogo,
} from "@/components/app-shell/provider-logo";
import { Badge } from "@/components/reui/badge";
import {
  Frame,
  FrameHeader,
  FramePanel,
  FrameTitle,
} from "@/components/reui/frame";
import type { QueueEntry } from "@/components/room/queue/queue-data";
import { entryArtist, entryTitle } from "@/components/room/queue/queue-data";
import { TrackArtwork } from "@/components/room/queue/track-artwork";
import type { Viewer } from "@/components/room/viewer";
import type { CirclePlayIconHandle } from "@/reui/icons/animated/outline/circle-play";
import { CirclePlayIcon } from "@/reui/icons/animated/outline/circle-play";
import type { Asking } from "@/sync/jam-session";
import type { RoomView } from "@/sync/room-view";

import type { Track } from "./track-progress";
import { SeekTrack, TrackProgress } from "./track-progress";
import { Transport } from "./transport";
import type { Expect } from "./use-transport";
import { useTransport } from "./use-transport";

const PlayerSkeleton = () => (
  <div aria-busy="true" className="flex flex-col gap-4">
    <p className="sr-only" role="status">
      Chargement de la lecture…
    </p>
    <div className="flex items-center gap-3">
      <Skeleton className="size-20 shrink-0" />
      <div className="flex flex-1 flex-col gap-2">
        <Skeleton className="h-5 w-48 max-w-full" />
        <Skeleton className="h-4 w-32 max-w-full" />
      </div>
    </div>
    <Skeleton className="h-1 w-full" />
  </div>
);

const idleLine = (isHost: boolean, hasTracks: boolean): string => {
  if (!isHost) {
    return "L'hôte n'a pas encore lancé la lecture.";
  }
  return hasTracks
    ? "La file est prête : lance-la quand tu veux."
    : "Ajoute un morceau à la file pour lancer la lecture.";
};

interface PlayerIdleProps {
  /** Whether the queue holds a track to start with. */
  readonly hasTracks: boolean;
  readonly onPlay: () => void;
  readonly viewer: Viewer;
}

/** Nothing is playing. Only the host can change that, once a track waits. */
const PlayerIdle = ({ hasTracks, onPlay, viewer }: PlayerIdleProps) => {
  const iconRef = useRef<CirclePlayIconHandle | null>(null);
  const startIcon = useCallback(() => {
    iconRef.current?.startAnimation();
  }, []);

  return (
    <Empty className="gap-3 border-0 p-2 md:p-4">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Disc3Icon aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle>Rien en lecture</EmptyTitle>
        <EmptyDescription>
          {idleLine(viewer.isHost, hasTracks)}
        </EmptyDescription>
      </EmptyHeader>
      {viewer.isHost && hasTracks ? (
        <EmptyContent>
          <Button
            className="max-w-full"
            disabled={!viewer.canControl}
            onClick={onPlay}
            onFocus={startIcon}
            onMouseEnter={startIcon}
            type="button"
          >
            <CirclePlayIcon
              aria-hidden="true"
              data-icon="inline-start"
              ref={iconRef}
            />
            <span className="truncate">Lancer la lecture</span>
          </Button>
        </EmptyContent>
      ) : null}
    </Empty>
  );
};

/** Runs an action after a pause, unless this tab stops holding the player first. */
type Later = (ms: number, action: () => void) => () => void;

interface PlayerTrackProps {
  readonly entry: QueueEntry;
  readonly later: Later;
  readonly onNext: () => void;
  readonly onSeek: (
    positionMs: number,
    expect: Expect,
    onFailure: () => void
  ) => void;
  readonly onToggle: () => void;
  readonly playback: Track;
  readonly serverNow: () => number;
  readonly toggleRef: RefObject<HTMLButtonElement | null>;
  readonly viewer: Viewer;
}

/**
 * The track being played, as the member's own service knows it. A track that
 * service does not have keeps its canonical title, and its place on the
 * timeline everyone shares.
 */
const PlayerTrack = ({
  entry,
  later,
  onNext,
  onSeek,
  onToggle,
  playback,
  serverNow,
  toggleRef,
  viewer,
}: PlayerTrackProps) => {
  const { match } = entry;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <TrackArtwork
          size="player"
          src={match.unavailable ? null : match.artworkUrl}
        />
        <div className="flex min-w-0 flex-1 flex-col items-start gap-1 wrap-anywhere">
          <p className="text-lg leading-6 font-semibold tracking-tight">
            {entryTitle(entry)}
          </p>
          <p className="text-muted-foreground text-sm">{entryArtist(entry)}</p>
          {match.unavailable && viewer.catalogue ? (
            <Badge
              className="h-auto max-w-full py-px whitespace-normal"
              variant="warning-light"
            >
              Indisponible sur ton provider
            </Badge>
          ) : null}
        </div>
        {match.unavailable ? null : (
          <ProviderLogo
            className="self-start"
            provider={match.provider}
            size={ATTRIBUTION_SIZE}
          />
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        {viewer.isHost ? (
          <>
            <Transport
              disabled={!viewer.canControl}
              isPlaying={playback.status === "playing"}
              onNext={onNext}
              onToggle={onToggle}
              toggleRef={toggleRef}
            />
            <SeekTrack
              disabled={!viewer.canControl}
              later={later}
              onSeek={onSeek}
              playback={playback}
              serverNow={serverNow}
            />
          </>
        ) : (
          <TrackProgress playback={playback} serverNow={serverNow} />
        )}
      </div>
    </div>
  );
};

interface LivePlayerProps {
  readonly asking: Asking;
  /** Whether the focus was last seen inside the player. */
  readonly focusWithinRef: RefObject<boolean>;
  readonly jamId: string;
  readonly later: Later;
  readonly serverNow: () => number;
  readonly titleRef: RefObject<HTMLHeadingElement | null>;
  readonly view: RoomView;
  readonly viewer: Viewer;
}

const LivePlayer = ({
  asking,
  focusWithinRef,
  jamId,
  later,
  serverNow,
  titleRef,
  view,
  viewer,
}: LivePlayerProps) => {
  const { playback, queue } = view;
  const { act, seek } = useTransport({
    asking,
    jamId,
    leaseId: view.leaseId,
    playback,
  });
  const isPlaying = playback.status === "playing";
  const toggleRef = useRef<HTMLButtonElement>(null);
  // The first track takes away the button that started it, and the end of
  // the queue takes the transport away. A control taken away while it has the
  // focus does not report losing it, and leaves the focus nowhere: it goes
  // to the button that pauses, or to the player's title.
  const hasTrack = playback.status !== "idle";
  useLayoutEffect(() => {
    if (focusWithinRef.current && document.activeElement === document.body) {
      (hasTrack ? toggleRef : titleRef).current?.focus();
    }
  }, [focusWithinRef, hasTrack, titleRef]);
  const handlePlay = useCallback(() => {
    act("play");
  }, [act]);
  const handleToggle = useCallback(() => {
    act(isPlaying ? "pause" : "play");
  }, [act, isPlaying]);
  const handleNext = useCallback(() => {
    act("next");
  }, [act]);

  if (playback.status === "idle" || !queue.current) {
    return (
      <PlayerIdle
        hasTracks={queue.upcoming.length > 0}
        onPlay={handlePlay}
        viewer={viewer}
      />
    );
  }

  return (
    <PlayerTrack
      entry={queue.current}
      later={later}
      onNext={handleNext}
      onSeek={seek}
      onToggle={handleToggle}
      playback={playback}
      serverNow={serverNow}
      toggleRef={toggleRef}
      viewer={viewer}
    />
  );
};

const STATES = {
  paused: { label: "En pause", variant: "info-light" },
  playing: { label: "En cours", variant: "success-light" },
} as const;

interface PlayerFrameProps {
  readonly children: ReactNode;
  readonly focusWithinRef: RefObject<boolean>;
  readonly status?: RoomView["playback"]["status"];
  readonly titleRef: RefObject<HTMLHeadingElement | null>;
}

const PlayerFrame = ({
  children,
  focusWithinRef,
  status = "idle",
  titleRef,
}: PlayerFrameProps) => {
  const state = status === "idle" ? undefined : STATES[status];
  const handleFocus = useCallback(() => {
    focusWithinRef.current = true;
  }, [focusWithinRef]);
  const handleBlur = useCallback(() => {
    focusWithinRef.current = false;
  }, [focusWithinRef]);

  return (
    <Frame onBlur={handleBlur} onFocus={handleFocus} spacing="sm">
      <FrameHeader>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <FrameTitle>
            <h3 ref={titleRef} tabIndex={-1}>
              Lecture
            </h3>
          </FrameTitle>
          {state ? <Badge variant={state.variant}>{state.label}</Badge> : null}
        </div>
      </FrameHeader>
      <FramePanel>{children}</FramePanel>
    </Frame>
  );
};

export interface NowPlayingProps {
  /**
   * Notes what the room shows as a command leaves. What it returns is for the
   * server refusing that command to this member.
   */
  readonly asking: Asking;
  readonly jamId: string;
  /**
   * Defers a command the host is still shaping (a seek, while the slider
   * moves). The jam's stream cancels it if this tab loses the player.
   */
  readonly later: Later;
  /** The server's time, now, as this device reads it. */
  readonly serverNow: () => number;
  /** What the jam's stream last said; unknown until its first snapshot. */
  readonly view: RoomView | undefined;
  /** Unknown until that snapshot and, for a member who listens, their links. */
  readonly viewer: Viewer | undefined;
}

/**
 * The jam's playback: the track everyone is on, where it stands, and for the
 * host the controls that move it. Members other than the host follow it and
 * have no transport at all.
 */
export const NowPlaying = ({
  asking,
  jamId,
  later,
  serverNow,
  view,
  viewer,
}: NowPlayingProps) => {
  const titleRef = useRef<HTMLHeadingElement>(null);
  const focusWithinRef = useRef<boolean>(false);

  return (
    <PlayerFrame
      focusWithinRef={focusWithinRef}
      status={view?.playback.status}
      titleRef={titleRef}
    >
      {view && viewer ? (
        <LivePlayer
          asking={asking}
          focusWithinRef={focusWithinRef}
          jamId={jamId}
          later={later}
          serverNow={serverNow}
          titleRef={titleRef}
          view={view}
          viewer={viewer}
        />
      ) : (
        <PlayerSkeleton />
      )}
    </PlayerFrame>
  );
};
