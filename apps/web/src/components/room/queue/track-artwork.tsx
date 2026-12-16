import { cn } from "@unisson/ui/lib/utils";
import { MusicIcon } from "lucide-react";

/** The tile, its note and the side of the cover in px, per place it is shown. */
const SIZES = {
  player: { icon: "size-7", side: 80, tile: "size-20" },
  row: { icon: "size-4", side: 36, tile: "size-9" },
} as const;

export interface TrackArtworkProps {
  /** `row` in a list, `player` beside the track being played. */
  readonly size?: keyof typeof SIZES;
  /** The cover from the member's own service, when it has one. */
  readonly src: string | null;
}

/**
 * Decorative: the title it illustrates always sits beside it. The cover is
 * laid over the note, which stays visible while it loads and if it fails.
 */
export const TrackArtwork = ({ size = "row", src }: TrackArtworkProps) => {
  const { icon, side, tile } = SIZES[size];

  return (
    <span
      className={cn(
        "bg-muted relative flex shrink-0 items-center justify-center overflow-hidden",
        tile
      )}
    >
      <MusicIcon
        aria-hidden="true"
        className={cn("text-muted-foreground", icon)}
      />
      {src ? (
        <img
          alt=""
          className="absolute inset-0 size-full object-cover"
          height={side}
          loading="lazy"
          src={src}
          width={side}
        />
      ) : null}
    </span>
  );
};
