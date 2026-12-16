import { Button } from "@unisson/ui/components/button";
import { ButtonGroup } from "@unisson/ui/components/button-group";
import { PauseIcon, SkipBackIcon, SkipForwardIcon } from "lucide-react";
import type { RefObject } from "react";
import { useCallback, useRef } from "react";

import type { CirclePlayIconHandle } from "@/reui/icons/animated/outline/circle-play";
import { CirclePlayIcon } from "@/reui/icons/animated/outline/circle-play";

export interface TransportProps {
  /** The controls stay and stop answering while the server confirms the host. */
  readonly disabled: boolean;
  readonly isPlaying: boolean;
  readonly onNext: () => void;
  readonly onToggle: () => void;
  /** The play and pause button, which takes the focus when playback starts. */
  readonly toggleRef: RefObject<HTMLButtonElement | null>;
}

/**
 * The host's transport. Play and pause are one button, so the focus stays on
 * it when one turns into the other. The jam has no way back to a track that
 * has played: the previous button is there, and never enabled.
 */
export const Transport = ({
  disabled,
  isPlaying,
  onNext,
  onToggle,
  toggleRef,
}: TransportProps) => {
  const iconRef = useRef<CirclePlayIconHandle | null>(null);
  const startIcon = useCallback(() => {
    iconRef.current?.startAnimation();
  }, []);

  return (
    <ButtonGroup aria-label="Contrôles de lecture">
      <Button
        aria-label="Morceau précédent"
        disabled
        size="icon"
        type="button"
        variant="outline"
      >
        <SkipBackIcon aria-hidden="true" />
      </Button>
      <Button
        aria-label={isPlaying ? "Mettre en pause" : "Lire"}
        disabled={disabled}
        onClick={onToggle}
        onFocus={startIcon}
        onMouseEnter={startIcon}
        ref={toggleRef}
        size="icon"
        type="button"
      >
        {isPlaying ? (
          <PauseIcon aria-hidden="true" />
        ) : (
          <CirclePlayIcon aria-hidden="true" ref={iconRef} />
        )}
      </Button>
      <Button
        aria-label="Morceau suivant"
        disabled={disabled}
        onClick={onNext}
        size="icon"
        type="button"
        variant="outline"
      >
        <SkipForwardIcon aria-hidden="true" />
      </Button>
    </ButtonGroup>
  );
};
