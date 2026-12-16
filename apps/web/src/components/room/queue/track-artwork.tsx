import { MusicIcon } from "lucide-react";

/** Side of the cover in px: the `size-9` tile it fills. */
const ARTWORK_SIZE = 36;

export interface TrackArtworkProps {
  /** The cover from the member's own service, when it has one. */
  readonly src: string | null;
}

/**
 * Decorative: the title it illustrates always sits beside it. The cover is
 * laid over the note, which stays visible while it loads and if it fails.
 */
export const TrackArtwork = ({ src }: TrackArtworkProps) => (
  <span className="bg-muted relative flex size-9 shrink-0 items-center justify-center overflow-hidden">
    <MusicIcon aria-hidden="true" className="text-muted-foreground size-4" />
    {src ? (
      <img
        alt=""
        className="absolute inset-0 size-full object-cover"
        height={ARTWORK_SIZE}
        loading="lazy"
        src={src}
        width={ARTWORK_SIZE}
      />
    ) : null}
  </span>
);
