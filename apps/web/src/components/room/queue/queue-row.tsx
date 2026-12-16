import { cn } from "@unisson/ui/lib/utils";
import type { ReactNode } from "react";

import {
  ATTRIBUTION_SIZE,
  ProviderLogo,
} from "@/components/app-shell/provider-logo";
import { Badge } from "@/components/reui/badge";
import { FramePanel } from "@/components/reui/frame";

import type { QueueEntry } from "./queue-data";
import { entryArtist, entryTitle } from "./queue-data";
import { TrackArtwork } from "./track-artwork";

export interface QueueRowProps {
  readonly entry: QueueEntry;
  /** The grip, for the host. */
  readonly leading?: ReactNode;
  /**
   * Whether the viewer listens through a service. A spectator has none, so no
   * track can be missing from it.
   */
  readonly listening: boolean;
  readonly playing?: boolean;
  /** The row's own action, for the host. */
  readonly trailing?: ReactNode;
}

/**
 * The panel names its own colours instead of reading the frame's: a row being
 * dragged is drawn outside the frame, where those variables are not set. The
 * inner padding is set here for the same reason.
 *
 * The row being played is filled, and muted text falls under 4.5:1 on that
 * fill: its secondary text takes the foreground colour.
 *
 * Titles and the badge wrap instead of being cut: at 320 px, or with wider
 * letter spacing, a single line cannot hold them.
 */
export const QueueRow = ({
  entry,
  leading,
  listening,
  playing = false,
  trailing,
}: QueueRowProps) => {
  const { match } = entry;

  return (
    <FramePanel
      className={cn(
        "border-border bg-card p-0!",
        playing && "bg-muted dark:bg-muted/50"
      )}
    >
      <div className="flex items-center gap-3 px-3 py-2.5">
        {leading}
        <TrackArtwork src={match.unavailable ? null : match.artworkUrl} />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
          <div className="min-w-0 grow basis-32 wrap-anywhere">
            <p className="text-sm font-medium">{entryTitle(entry)}</p>
            <p className={cn("text-xs", !playing && "text-muted-foreground")}>
              {entryArtist(entry)}
            </p>
          </div>
          {match.unavailable && listening ? (
            <Badge
              className="h-auto max-w-full py-px whitespace-normal"
              variant="warning-light"
            >
              Indisponible sur ton provider
            </Badge>
          ) : null}
          {playing ? <span className="text-xs">En cours</span> : null}
        </div>
        {match.unavailable ? null : (
          <ProviderLogo provider={match.provider} size={ATTRIBUTION_SIZE} />
        )}
        {trailing}
      </div>
    </FramePanel>
  );
};
