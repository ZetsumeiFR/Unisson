import type { PlaybackState } from "@unisson/sync/playback";
import { Slider } from "@unisson/ui/components/slider";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { formatClock, usePaintedPosition, usePosition } from "./playback-clock";
import type { Expect } from "./use-transport";
import { expectOf } from "./use-transport";

const SECOND_MS = 1000;
/** The thumb follows playback in steps small enough to read as a glide. */
const THUMB_STEP_MS = 250;
/** A seek is sent once the slider has rested this long: one per gesture, not one per key. */
const SEEK_PAUSE_MS = 250;
/** Read to a screen reader as "83 secondes". */
const IN_SECONDS = {
  maximumFractionDigits: 0,
  style: "unit",
  unit: "second",
  unitDisplay: "long",
} as const;

/** A track being played, or held paused. */
export type Track = Exclude<PlaybackState, { status: "idle" }>;

interface TimelineProps {
  readonly playback: Track;
  readonly serverNow: () => number;
}

const ROW = "flex min-w-0 grow basis-64 items-center gap-3";
const TIME = "text-muted-foreground text-xs tabular-nums";

/**
 * Where the track stands, for a member who follows it: a bar whose fill is
 * scaled by a custom property written once per frame, off the jam's anchor.
 * What it says to a screen reader changes once a second.
 */
export const TrackProgress = ({ playback, serverNow }: TimelineProps) => {
  const barRef = useRef<HTMLDivElement>(null);
  usePaintedPosition(barRef, playback, serverNow);
  const elapsedMs = usePosition(playback, serverNow, SECOND_MS);
  const durationMs = playback.canonicalDurationMs;

  return (
    <div className={ROW}>
      <span className={TIME}>{formatClock(elapsedMs)}</span>
      <div
        aria-label="Progression du morceau"
        aria-valuemax={Math.floor(durationMs / SECOND_MS)}
        aria-valuemin={0}
        aria-valuenow={elapsedMs / SECOND_MS}
        aria-valuetext={`${formatClock(elapsedMs)} sur ${formatClock(durationMs)}`}
        className="bg-muted h-1 min-w-0 flex-1 overflow-hidden"
        ref={barRef}
        role="progressbar"
      >
        <div className="bg-primary size-full origin-left scale-x-[var(--position,0)]" />
      </div>
      <span className={TIME}>{formatClock(durationMs)}</span>
    </div>
  );
};

/** Where the host has put the thumb, and the playback they put it on. */
interface Target {
  readonly expect: Expect;
  readonly positionMs: number;
}

interface SeekTrackProps extends TimelineProps {
  /** The slider stays and stops answering while the server confirms the host. */
  readonly disabled: boolean;
  /**
   * Runs an action after a pause, unless this tab stops holding the member's
   * player before then. Returns what cancels it.
   */
  readonly later: (ms: number, action: () => void) => () => void;
  /** Sends the seek; `onFailure` is called if the server does not take it. */
  readonly onSeek: (
    positionMs: number,
    expect: Expect,
    onFailure: () => void
  ) => void;
}

/**
 * Where the track stands, for the host: a slider that follows playback, and
 * seeks when it is dragged or moved from the keyboard.
 */
export const SeekTrack = ({
  disabled,
  later,
  onSeek,
  playback,
  serverNow,
}: SeekTrackProps) => {
  const labelId = useId();
  const followedMs = usePosition(playback, serverNow, THUMB_STEP_MS);
  const durationMs = playback.canonicalDurationMs;
  // The thumb stays where the host put it until the server moves playback:
  // by taking the seek, or for any other reason.
  const [target, setTarget] = useState<Target | null>(null);
  const held =
    target?.expect.playbackRev === playback.playbackRev ? target : null;
  // While the thumb is held, the time beside it reads where it would seek to.
  const positionMs = held?.positionMs ?? followedMs;
  // The seek that waits for the slider to rest.
  const pending = useRef<(() => void) | undefined>(undefined);
  const giveUp = useCallback(() => {
    pending.current?.();
    pending.current = undefined;
  }, []);
  const release = useCallback(() => {
    setTarget(null);
  }, []);
  useEffect(() => giveUp, [giveUp]);
  // A slider that stops answering sends nothing it was about to: the player
  // or the host role went elsewhere, and the thumb goes back to following.
  useEffect(() => {
    if (disabled) {
      giveUp();
      release();
    }
  }, [disabled, giveUp, release]);
  const targetOf = useCallback(
    (value: number | readonly number[]): Target => {
      const seconds = typeof value === "number" ? value : (value[0] ?? 0);

      return {
        // One gesture is decided on one playback, however long it lasts.
        expect: held?.expect ?? expectOf(playback),
        // The server takes a position short of the track's end.
        positionMs: Math.min(seconds * SECOND_MS, durationMs - 1),
      };
    },
    [durationMs, held, playback]
  );
  const handleChange = useCallback(
    (value: number | readonly number[]) => {
      setTarget(targetOf(value));
    },
    [targetOf]
  );
  const handleCommit = useCallback(
    (value: number | readonly number[]) => {
      const seek = targetOf(value);
      setTarget(seek);
      giveUp();
      pending.current = later(SEEK_PAUSE_MS, () => {
        pending.current = undefined;
        onSeek(seek.positionMs, seek.expect, release);
      });
    },
    [giveUp, later, onSeek, release, targetOf]
  );

  return (
    <div className={ROW}>
      <span className={TIME}>{formatClock(positionMs)}</span>
      <span className="sr-only" id={labelId}>
        Position dans le morceau
      </span>
      <Slider
        aria-labelledby={labelId}
        className="min-w-0 flex-1"
        disabled={disabled}
        format={IN_SECONDS}
        locale="fr"
        max={durationMs / SECOND_MS}
        onValueChange={handleChange}
        onValueCommitted={handleCommit}
        step={1}
        value={[positionMs / SECOND_MS]}
      />
      <span className={TIME}>{formatClock(durationMs)}</span>
    </div>
  );
};
