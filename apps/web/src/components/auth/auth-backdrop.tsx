import { useId } from "react";

import backdrop from "@/assets/auth/backdrop.webp";

/**
 * The photo behind the sign-in card, softened by a `bg-background` scrim so
 * the card and the header keep their contrast, with a fine grain on top.
 *
 * Photo: Lauren Mancke, 2016, CC0 1.0, from Wikimedia Commons
 * (File:Lauren_Mancke_2016_(Unsplash).jpg).
 */
export const AuthBackdrop = () => {
  const grainId = useId();

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden"
    >
      <div className="bg-background absolute inset-0" />

      {/* Dark mode dims and desaturates the photo so it recedes. */}
      <img
        alt=""
        className="absolute inset-0 size-full object-cover object-center dark:brightness-[0.65] dark:saturate-[0.4]"
        decoding="async"
        fetchPriority="high"
        height={1244}
        src={backdrop}
        width={1920}
      />

      <div className="bg-background/45 dark:bg-background/60 absolute inset-0" />

      <svg
        aria-hidden="true"
        className="absolute inset-0 size-full opacity-50 select-none dark:opacity-75"
        xmlns="http://www.w3.org/2000/svg"
      >
        <filter id={grainId}>
          <feTurbulence
            baseFrequency={0.5}
            numOctaves={5}
            stitchTiles="stitch"
            type="fractalNoise"
          />
          <feColorMatrix type="saturate" values="0" />
          <feComponentTransfer>
            <feFuncR slope={0.08} type="linear" />
            <feFuncG slope={0.08} type="linear" />
            <feFuncB slope={0.08} type="linear" />
          </feComponentTransfer>
        </filter>
        <rect
          filter={`url(#${grainId})`}
          height="100%"
          opacity={0.28}
          width="100%"
        />
      </svg>
    </div>
  );
};
