import { cn } from "@unisson/ui/lib/utils";

import appleMusicLogo from "@/assets/providers/apple-music.svg";
import spotifyLogo from "@/assets/providers/spotify.svg";
import youtubeMusicLogo from "@/assets/providers/youtube-music.svg";

export type ProviderId =
  | "spotify"
  | "apple_music"
  | "apple-music"
  | "youtube_music"
  | "youtube-music";

const PROVIDER_METADATA: Record<
  ProviderId,
  { readonly alt: string; readonly src: string }
> = {
  spotify: {
    alt: "Spotify",
    src: spotifyLogo,
  },
  apple_music: {
    alt: "Apple Music",
    src: appleMusicLogo,
  },
  "apple-music": {
    alt: "Apple Music",
    src: appleMusicLogo,
  },
  youtube_music: {
    alt: "YouTube Music",
    src: youtubeMusicLogo,
  },
  "youtube-music": {
    alt: "YouTube Music",
    src: youtubeMusicLogo,
  },
};

export interface ProviderLogoProps {
  readonly className?: string;
  readonly provider: ProviderId;
  readonly size?: number;
}

export const ProviderLogo = ({
  provider,
  className,
  size = 20,
}: ProviderLogoProps) => {
  const meta = PROVIDER_METADATA[provider];

  return (
    <img
      alt={meta.alt}
      className={cn("inline-block shrink-0 select-none", className)}
      height={size}
      src={meta.src}
      width={size}
    />
  );
};
